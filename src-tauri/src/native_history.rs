use crate::{
    output_images::{self, Budget, Content, Part, Source},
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
        // A Markdown reference to the native saved artifact can reuse its
        // preview without reading either file merely to enumerate the page.
        if let ("markdownImages", Source::Workspace { path, .. }) = (field, source) {
            let requested =
                Path::new(self.session["folder"].as_str().unwrap_or_default()).join(path);
            for part in &entry.parts {
                if let Content::Image {
                    source:
                        generated @ Source::Generated {
                            base64: None,
                            artifact: Some(artifact),
                            ..
                        },
                    ..
                } = &part.content
                {
                    if artifact.path == requested {
                        return self.image_key(entry, "parts", part.slot, generated);
                    }
                }
            }
        }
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
    pages: impl IntoIterator<Item = Result<Vec<Entry>>>,
) -> Result<usize> {
    let prefix = format!("native:{}:", kind.as_str());
    let mut known = existing
        .iter()
        .filter_map(|item| item["id"].as_str().map(str::to_owned))
        .collect::<HashSet<_>>();
    let mut budgets = HashMap::<String, Budget>::new();
    let before = existing.len();
    for page in pages {
        for entry in page? {
            let id = format!("{prefix}{}", entry.id());
            if known.contains(&format!("external:{}", entry.id())) || !known.insert(id.clone()) {
                continue;
            }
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
            if item["kind"] == "assistant" {
                output_images::capture_item_markdown(db, session, folder, budget, &mut item)?;
            }
            if item["parts"].is_array() || item["markdownImages"].is_array() {
                item["outputRunId"] = json!(run);
            }
            existing.push(item);
        }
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
        pages.first().is_some_and(|page| page.cursor.is_none()),
        "Select the session history to attach."
    );
    let mut cursors = HashSet::new();
    ensure!(
        pages.iter().skip(1).all(|page| page
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursors.insert(cursor))),
        "The provider repeated a history page. Reopen the session picker."
    );

    // The shared image store writes to session_images. Stage those writes in a
    // connection-local SQLite temp table while provider pages are being read.
    // Other sessions can write to main throughout. Only the final transaction
    // publishes the imported blobs together with the binding and chat.
    db.execute_batch(
        "PRAGMA temp_store=FILE;
        CREATE TEMP TABLE session_images AS SELECT * FROM main.session_images LIMIT 0;
        CREATE UNIQUE INDEX temp.stage_image_id ON session_images(session,id);",
    )?;
    let id = session_store::new_id(&db)?;
    let mut items = Vec::new();
    let mut title = None;
    let history = pages.iter().enumerate().rev().map(|(index, reference)| {
        let page = kind.read_session(folder, upstream, reference.cursor.as_deref(), binary)?;
        ensure!(
            page.session["active"] != true,
            "Close this session in {} before continuing.",
            kind.label()
        );
        ensure!(
            page.id() == reference.page_id
                && pages
                    .get(index + 1)
                    .is_none_or(|older| page.next == older.cursor),
            "The session history changed. Reopen the session picker to refresh it."
        );
        if index == 0 {
            title = page.session["title"].as_str().map(str::to_owned);
        }
        Ok(page.entries)
    });
    stored_items(
        &db,
        &id,
        kind,
        upstream,
        (folder, &binding.identity),
        &mut items,
        history,
    )?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    check(&tx)?;
    if let Some(id) = attached(&tx, kind, upstream, binding)? {
        return session_store::upsert_session(&tx, &id, &json!({}));
    }
    tx.execute(
        "INSERT INTO main.session_images(session,id,name,mime,bytes,draft,added_at)
        SELECT session,id,name,mime,bytes,draft,added_at FROM temp.session_images",
        [],
    )?;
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
