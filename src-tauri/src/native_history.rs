use crate::{
    output_images::{self, Budget, Content, Part, Source, Unavailable},
    provider::ProviderKind,
    session_store::{self, FolderBinding},
    workspace::{binary, require_folder},
};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

const MAX_PAGES: usize = 10;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRef {
    cursor: Option<String>,
    page_id: String,
}

pub struct Page {
    pub session: Value,
    pub entries: Vec<Entry>,
    pub next: Option<String>,
}

pub struct Entry {
    pub item: Value,
    pub parts: Vec<Part>,
    pub turn: String,
}

impl Entry {
    pub fn new(item: Value, turn: &str, parts: Vec<Part>) -> Self {
        Self {
            item,
            turn: turn.into(),
            parts,
        }
    }

    pub fn id(&self) -> &str {
        self.item["id"].as_str().expect("normalized native item ID")
    }

    fn markdown(&self) -> Vec<(String, Part)> {
        if self.item["kind"] != "assistant" {
            return Vec::new();
        }
        output_images::native_markdown(self.item["text"].as_str().unwrap_or_default())
    }
}

impl Page {
    fn id(&self) -> String {
        let mut digest = Sha256::new();
        digest.update(hash(&json!([
            self.session["id"],
            self.session["folder"],
            self.session["harness"]
        ])));
        for entry in &self.entries {
            digest.update(hash(&entry.item));
            for part in &entry.parts {
                match &part.content {
                    Content::Image { source, .. } => {
                        digest.update(self.image_key(entry, "parts", part.slot, source))
                    }
                    Content::Text(text) => digest.update(hash(&json!([part.slot, text]))),
                }
            }
        }
        format!("{:x}", digest.finalize())
    }

    fn image_key(&self, entry: &Entry, field: &str, slot: u32, source: &Source) -> String {
        let version = match source {
            Source::Inline { mime, base64 } => json!(["inline", mime, hash_bytes(base64)]),
            Source::Workspace { path, sha256 } => json!(["workspace", path, sha256]),
            Source::Generated {
                base64,
                artifact,
                missing,
            } => json!([
                "generated",
                base64.as_ref().map(hash_bytes),
                artifact
                    .as_ref()
                    .map(|artifact| (&artifact.root, &artifact.path)),
                missing.message()
            ]),
            Source::Unavailable(reason) => json!(["unavailable", reason.message()]),
        };
        hash(&json!([
            self.session["id"],
            self.session["folder"],
            self.session["harness"],
            entry.turn,
            entry.id(),
            field,
            slot,
            version
        ]))
    }

    pub fn preview(&self) -> Value {
        let messages = self
            .entries
            .iter()
            .map(|entry| {
                let mut item = entry.item.clone();
                redact_inline_markdown(&mut item);
                let markdown = entry.markdown();
                for (field, parts) in [
                    (
                        "parts",
                        entry
                            .parts
                            .iter()
                            .map(|part| (None, part))
                            .collect::<Vec<_>>(),
                    ),
                    (
                        "markdownImages",
                        markdown
                            .iter()
                            .map(|(destination, part)| (Some(destination), part))
                            .collect(),
                    ),
                ] {
                    if parts.is_empty() {
                        continue;
                    }
                    item[field] = json!(parts
                        .into_iter()
                        .map(|(destination, part)| {
                            let mut value = match &part.content {
                                Content::Text(text) => {
                                    json!({"type":"text","slot":part.slot,"text":text})
                                }
                                Content::Image { source, caption } => {
                                    let mut value =
                                        json!({"type":"image","slot":part.slot,"caption":caption});
                                    match source {
                                        Source::Unavailable(reason)
                                        | Source::Generated {
                                            base64: None,
                                            artifact: None,
                                            missing: reason,
                                        } => {
                                            value["reason"] = json!(reason.message());
                                        }
                                        _ => {
                                            value["imageId"] = json!(
                                                self.image_key(entry, field, part.slot, source)
                                            )
                                        }
                                    }
                                    value
                                }
                            };
                            if let Some(destination) = destination {
                                value["destination"] = json!(destination);
                            }
                            value
                        })
                        .collect::<Vec<_>>());
                }
                item
            })
            .collect::<Vec<_>>();
        json!({"session":self.session,"messages":messages,"nextCursor":self.next,"pageId":self.id()})
    }

    pub fn image(&self, id: &str, folder: (&Path, &str)) -> Result<Value> {
        for entry in &self.entries {
            let markdown = entry.markdown();
            for (field, parts) in [
                ("parts", entry.parts.iter().collect::<Vec<_>>()),
                (
                    "markdownImages",
                    markdown.iter().map(|(_, part)| part).collect(),
                ),
            ] {
                if let Some(source) = parts.into_iter().find_map(|part| match &part.content {
                    Content::Image { source, .. }
                        if self.image_key(entry, field, part.slot, source) == id =>
                    {
                        Some(source)
                    }
                    _ => None,
                }) {
                    return Ok(match output_images::load(source, Some(folder)) {
                        Ok(image) => {
                            json!({"url":format!("data:{};base64,{}", image.mime, STANDARD.encode(image.bytes))})
                        }
                        Err(reason) => json!({"reason":reason.message()}),
                    });
                }
            }
        }
        anyhow::bail!("This image is unavailable in the selected history page.")
    }
}

fn hash(scope: &Value) -> String {
    hash_bytes(scope.to_string())
}

fn hash_bytes(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn redact_inline_markdown(item: &mut Value) {
    if let Some(text) = item["text"].as_str() {
        if let Some(text) = output_images::redact_inline_markdown(text) {
            item["text"] = json!(text);
        }
    }
}

pub fn stored_items(
    db: &Connection,
    session: &str,
    kind: ProviderKind,
    upstream: &str,
    folder: (&Path, &str),
    existing: &mut Vec<Value>,
    entries: Vec<Entry>,
) -> Result<usize> {
    let prefix = format!("native:{}:", kind.as_str());
    let mut known = existing
        .iter()
        .filter_map(|item| item["id"].as_str().map(str::to_owned))
        .collect::<HashSet<_>>();
    let mut budgets = HashMap::<String, Budget>::new();
    let before = existing.len();
    for entry in entries {
        let id = format!("{prefix}{}", entry.id());
        if known.contains(&format!("external:{}", entry.id())) || !known.insert(id.clone()) {
            continue;
        }
        let markdown = entry.markdown();
        let mut item = entry.item;
        item["id"] = json!(id);
        for key in ["childId", "parentId"] {
            if let Some(owner) = item[key].as_str() {
                let legacy = format!("external:{owner}");
                item[key] = json!(if known.contains(&legacy) {
                    legacy
                } else {
                    format!("{prefix}{owner}")
                });
            }
        }
        redact_inline_markdown(&mut item);
        let run = format!(
            "native:{}",
            hash(&json!([kind.as_str(), upstream, entry.turn]))
        );
        let budget = budgets
            .entry(run.clone())
            .or_insert_with(|| Budget::for_items(existing, &run, &["parts", "markdownImages"]));
        budget.save_parts(db, session, Some(folder), &mut item, &entry.parts)?;
        let mut bindings = Vec::new();
        for (destination, part) in markdown {
            let Content::Image { source, .. } = part.content else {
                continue;
            };
            let image = if budget.count < output_images::MAX_IMAGES {
                output_images::load(&source, Some(folder))
            } else {
                Err(Unavailable::TurnLimit)
            };
            let mut binding = budget.image_part(db, session, part.slot, None, image)?;
            binding["destination"] = json!(destination);
            bindings.push(binding);
        }
        if !bindings.is_empty() {
            item["markdownImages"] = json!(bindings);
        }
        if item["parts"].is_array() || item["markdownImages"].is_array() {
            item["outputRunId"] = json!(run);
        }
        existing.push(item);
    }
    Ok(existing.len() - before)
}

fn attached(
    db: &Connection,
    kind: ProviderKind,
    upstream: &str,
    binding: &FolderBinding,
) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT sc.session FROM session_catalog sc JOIN chats c USING(session)
         JOIN bindings b USING(session) LEFT JOIN folder_identities f USING(session)
         LEFT JOIN session_management m USING(session)
         WHERE sc.started AND m.deleted_at IS NULL AND b.folder=?1 AND (f.identity=?2 OR f.identity IS NULL)
           AND COALESCE(json_extract(c.data,'$.harness'),sc.harness)=?3
           AND json_extract(c.data,'$.remote')=?4
         ORDER BY sc.sort_order LIMIT 1",
            params![binding.folder, binding.identity, kind.as_str(), upstream],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn attach(
    root: &Path,
    source: &str,
    binding: &FolderBinding,
    kind: ProviderKind,
    upstream: &str,
    pages: Vec<PageRef>,
) -> Result<Value> {
    kind.validate_resume(upstream).map_err(anyhow::Error::msg)?;
    let mut db = session_store::open(root)?;
    let folder = Path::new(&binding.folder);
    let check = |db: &Connection| {
        session_store::require_binding(db, source, binding)?;
        require_folder(folder, &binding.identity)
    };
    check(&db)?;
    if let Some(id) = attached(&db, kind, upstream, binding)? {
        return session_store::upsert_session(&db, &id, &json!({}));
    }
    ensure!(
        !pages.is_empty() && pages.len() <= MAX_PAGES,
        "Select up to {MAX_PAGES} pages of session history to attach."
    );
    let mut expected_cursor = None;
    let mut history = Vec::new();
    let mut title = None;
    for reference in pages {
        ensure!(
            reference.cursor == expected_cursor,
            "The history pages changed. Reopen the session picker."
        );
        let page = kind.read_session(folder, upstream, reference.cursor.as_deref(), binary)?;
        ensure!(
            page.session["active"] != true,
            "Close this session in {} before continuing.",
            kind.label()
        );
        ensure!(
            page.id() == reference.page_id,
            "The session history changed. Reopen the session picker to refresh it."
        );
        title = title.or_else(|| page.session["title"].as_str().map(str::to_owned));
        ensure!(
            page.next.is_none() || page.next != reference.cursor,
            "The provider repeated a history page."
        );
        expected_cursor = page.next;
        history.push(page.entries);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    check(&tx)?;
    if let Some(id) = attached(&tx, kind, upstream, binding)? {
        return session_store::upsert_session(&tx, &id, &json!({}));
    }
    let id = session_store::new_id(&tx)?;
    tx.execute("INSERT INTO bindings VALUES (?,?)", (&id, &binding.folder))?;
    tx.execute(
        "INSERT INTO folder_identities VALUES (?,?)",
        (&id, &binding.identity),
    )?;
    tx.execute(
        "INSERT INTO artifact_paths VALUES (?,?,?)",
        (&id, &binding.folder, session_store::UNIFIED_DB_NAME),
    )?;
    let title = title.context("The provider did not return a session title.")?;
    let mut items = Vec::new();
    stored_items(
        &tx,
        &id,
        kind,
        upstream,
        (folder, &binding.identity),
        &mut items,
        history.into_iter().rev().flatten().collect(),
    )?;
    let chat = json!({"remote":upstream,"commands":[],"items":items,"title":title,"harness":kind.as_str(),"external":true});
    tx.execute("INSERT INTO chats VALUES (?,?)", (&id, chat.to_string()))?;
    let record = session_store::upsert_session(
        &tx,
        &id,
        &json!({
            "title":title,"folder":binding.folder,"harness":kind.as_str(),"external":true,
            "upstreamId":upstream,"started":true,"nativeChat":true
        }),
    )?;
    check(&tx)?;
    tx.commit()?;
    Ok(record)
}
