use crate::chat_updates::{output_tail, Cursor, Op, OUTPUT_LIMIT};
use crate::{
    provider::{
        is_native_default_effort, is_native_default_model, valid_effort, valid_model, ProviderKind,
    },
    store,
};
use anyhow::{ensure, Context, Result};
use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap, HashSet},
    fs::{File, OpenOptions, TryLockError},
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::Duration,
};

pub const CHANGED_FOLDER: &str =
    "The session folder changed in another window. Refresh the folder before sending.";

pub const UNIFIED_DB_NAME: &str = "workspace.sqlite";

const DEFAULT_THEME: &str = "manuscript";

fn valid_theme(theme: &str) -> bool {
    matches!(
        theme,
        DEFAULT_THEME | "espresso" | "editorial" | "obsidian" | "swiss" | "nordic" | "botanical"
    )
}

fn valid_doc_font(value: &str) -> bool {
    matches!(value, "theme" | "serif" | "sans")
}

fn valid_ui_density(value: &str) -> bool {
    matches!(value, "comfortable" | "compact")
}

fn validate_workspace_pref(key: &str, value: &str) -> Result<()> {
    match key {
        "activeSession" | "sidebarCollapsed" => {}
        "defaultHarness" => ensure!(ProviderKind::try_from(value).is_ok(), "Unknown harness."),
        "autoThreadTitles" => ensure!(
            matches!(value, "true" | "false"),
            "Invalid automatic title preference."
        ),
        "lastModel:codex" | "lastModel:claude" => ensure!(
            valid_model(value) || is_native_default_model(value),
            "Invalid model."
        ),
        "lastEffort:codex" | "lastEffort:claude" => ensure!(
            valid_effort(value) || is_native_default_effort(value),
            "Invalid reasoning effort."
        ),
        "theme" => ensure!(valid_theme(value), "Unknown workspace theme"),
        "docFont" => ensure!(valid_doc_font(value), "Unknown document heading font"),
        "uiDensity" => ensure!(valid_ui_density(value), "Unknown interface density"),
        "busySubmitBehavior" => ensure!(
            matches!(value, "queue" | "steer"),
            "Unknown follow-up behavior"
        ),
        _ => anyhow::bail!("Unsupported workspace preference"),
    }
    Ok(())
}

fn read_workspace_pref(db: &Connection, key: &str, default: &str) -> Result<String> {
    let value = db
        .query_row(
            "SELECT value FROM workspace_prefs WHERE key = ?",
            [key],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .filter(|value| validate_workspace_pref(key, value).is_ok());
    Ok(value.unwrap_or_else(|| default.to_owned()))
}

pub fn workspace_uses_dark_theme(db: &Connection) -> Result<bool> {
    Ok(matches!(
        read_workspace_pref(db, "theme", DEFAULT_THEME)?.as_str(),
        "espresso" | "obsidian"
    ))
}

pub fn db_path(root: &Path) -> PathBuf {
    root.join(UNIFIED_DB_NAME)
}

pub fn new_id(db: &Connection) -> Result<String> {
    let bytes: Vec<u8> = db.query_row("SELECT randomblob(16)", [], |r| r.get(0))?;
    let mut b = [0u8; 16];
    b.copy_from_slice(&bytes);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    ))
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub struct FolderBinding {
    pub folder: String,
    pub identity: String,
}

pub fn require_binding(db: &Connection, session: &str, binding: &FolderBinding) -> Result<()> {
    let matches = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM bindings b JOIN folder_identities f USING(session)
                        WHERE b.session=? AND b.folder=? AND f.identity=?)",
        params![session, binding.folder, binding.identity],
        |row| row.get::<_, bool>(0),
    )?;
    ensure!(matches, "{CHANGED_FOLDER}");
    Ok(())
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Submission {
    pub run_id: String,
    pub harness: String,
    pub resume: Option<String>,
    #[serde(default)]
    pub external: bool,
    pub prompt: String,
    pub user_item: Value,
    #[serde(default = "empty_list")]
    pub commands: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<crate::provider::SkillInput>,
    #[serde(default = "empty_object")]
    pub settings: Value,
    pub expected_revision: i64,
    pub binding: FolderBinding,
}

fn empty_list() -> Value {
    json!([])
}

fn empty_object() -> Value {
    json!({})
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Intent<'a> {
    pub submission: &'a Submission,
    pub folder: &'a Path,
    pub folder_identity: &'a str,
    pub artifact_db: &'a Path,
    pub resume: Option<&'a str>,
    pub external: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Starting,
    Running,
    AwaitingInput,
    Completed,
    Failed,
    Interrupted,
    Uncertain,
}

impl Status {
    pub fn active(self) -> bool {
        matches!(self, Self::Starting | Self::Running | Self::AwaitingInput)
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub run_id: String,
    pub state: Status,
    pub accepted: bool,
    #[serde(default)]
    pub uncertain_acknowledged: bool,
    pub requests: Vec<Value>,
    pub user_item: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steered_items: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_steer: Option<PendingSteer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_steer_error: Option<SteerRejection>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub steered_stop: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub requested_settings: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_retry: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provisional_identity: Option<ProvisionalIdentity>,
}

impl Turn {
    fn user_items(&self) -> impl Iterator<Item = (&str, &Value)> {
        std::iter::once((self.run_id.as_str(), &self.user_item)).chain(
            self.steered_items
                .iter()
                .filter_map(|item| Some((item["id"].as_str()?, item))),
        )
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingSteer {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub comment_followups: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_version: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SteerRejection {
    pub id: String,
    pub reason: String,
    pub retry_as_next_turn: bool,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct ProvisionalIdentity {
    id: String,
    harness: String,
    external: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    id: i64,
    run_id: String,
}

#[derive(Clone, Serialize, PartialEq)]
pub struct Snapshot {
    pub revision: i64,
    pub chat: Value,
    pub turn: Option<Turn>,
    #[serde(rename = "unreadCompletion", skip_serializing_if = "Option::is_none")]
    pub unread_completion: Option<Completion>,
    #[serde(rename = "streamCursor", skip_serializing_if = "Option::is_none")]
    pub stream_cursor: Option<Cursor>,
    #[serde(rename = "pendingSteer", skip_serializing_if = "Option::is_none")]
    pub pending_steer: Option<PendingSteer>,
    #[serde(rename = "nativeHandoff", skip_serializing_if = "std::ops::Not::not")]
    pub native_handoff: bool,
    #[serde(skip)]
    pub delivery: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<T> {
    #[serde(flatten)]
    turn: T,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stream_cursor: Option<Cursor>,
}

impl Snapshot {
    pub fn active(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.state.active())
    }

    pub fn turn_mut(&mut self) -> &mut Turn {
        self.turn.as_mut().expect("claimed turn")
    }

    pub fn steer_pending(&mut self, pending: PendingSteer) {
        self.pending_steer = Some(pending.clone());
        let turn = self.turn_mut();
        turn.pending_steer = Some(pending);
        turn.last_steer_error = None;
    }

    fn steer_clear_pending(&mut self) {
        self.pending_steer = None;
        self.turn_mut().pending_steer = None;
    }

    pub fn steer_accept(&mut self, id: &str, mut item: Value) -> Op {
        self.steer_clear_pending();
        let turn = self.turn_mut();
        item["id"] = json!(id);
        item["steered"] = json!(true);
        item["turnRunId"] = json!(turn.run_id);
        turn.steered_items.push(item.clone());
        self.chat["items"]
            .as_array_mut()
            .expect("chat items")
            .push(item.clone());
        Op::upsert(item)
    }

    pub fn steer_reject(&mut self, id: String, reason: String, retry_as_next_turn: bool) {
        self.steer_clear_pending();
        self.turn_mut().last_steer_error = Some(SteerRejection {
            id,
            reason,
            retry_as_next_turn,
        });
    }

    // The harness can allocate an ID before it accepts a prompt. Journal it
    // with the turn until acceptance or recovery from uncertain delivery.
    pub fn identify(&mut self, id: String, harness: &str, external: bool) {
        if self.chat["remote"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
        {
            return;
        }
        self.turn_mut()
            .provisional_identity
            .get_or_insert_with(|| ProvisionalIdentity {
                id,
                harness: harness.into(),
                external,
            });
    }

    fn promote_identity(&mut self) {
        if let Some(identity) = self.turn_mut().provisional_identity.take() {
            self.chat["remote"] = json!(identity.id);
            self.chat["harness"] = json!(identity.harness);
            self.chat["external"] = json!(identity.external);
        }
    }

    pub fn publish(&mut self, mut item: Value, append: bool) -> Option<Op> {
        let id = item["id"].as_str()?.to_owned();
        let items = self.chat["items"].as_array_mut().expect("chat items");
        let output = append && item["output"].is_string();
        let Some(previous) = items.iter_mut().find(|entry| entry["id"] == id) else {
            if output {
                if item["kind"] != "progress" {
                    return None;
                }
                let text = item["output"].as_str()?;
                let tail = output_tail(text, OUTPUT_LIMIT);
                let truncated = item["outputTruncated"] == true || tail.len() < text.len();
                let tail = tail.to_owned();
                set_output(&mut item, tail, truncated);
            }
            items.push(item.clone());
            return Some(Op::upsert(item));
        };
        if output {
            if previous["kind"] != item["kind"] || !activity_running(previous) {
                return None;
            }
            let delta = item["output"].as_str()?;
            let text = output_tail(delta, OUTPUT_LIMIT);
            let delta_truncated = item["outputTruncated"] == true || text.len() < delta.len();
            let old = previous["output"].as_str().unwrap_or_default();
            let retained = if delta_truncated {
                ""
            } else {
                output_tail(old, OUTPUT_LIMIT - text.encode_utf16().count())
            };
            let keep = retained.encode_utf16().count();
            let truncated = previous["outputTruncated"] == true
                || retained.len() < old.len()
                || delta_truncated;
            set_output(previous, [retained, text].concat(), truncated);
            return Some(Op::AppendOutput {
                item_id: id,
                text: text.into(),
                keep,
                truncated,
            });
        }
        let previous = previous.as_object_mut()?;
        let item = item.as_object_mut()?;
        let mut appended = None;
        if append {
            let text = item.remove("text");
            let text = text.as_ref().and_then(Value::as_str).unwrap_or_default();
            if let Some(Value::String(full)) = previous.get_mut("text") {
                full.push_str(text);
                appended = Some(text.to_owned());
            } else {
                item.insert("text".into(), Value::String(text.to_owned()));
            }
        }
        let changed = item
            .iter()
            .any(|(key, value)| previous.get(key) != Some(value));
        previous.extend(std::mem::take(item));
        if changed || appended.is_none() {
            Some(Op::upsert(Value::Object(previous.clone())))
        } else {
            Some(Op::AppendText {
                item_id: id,
                text: appended?,
            })
        }
    }

    pub fn accept(&mut self, harness: &str, external: bool) -> Option<Op> {
        if self.turn_mut().accepted {
            return None;
        }
        self.promote_identity();
        let turn = self.turn_mut();
        turn.accepted = true;
        turn.state = if turn.requests.is_empty() {
            Status::Running
        } else {
            Status::AwaitingInput
        };
        let item = turn.user_item.clone();
        if self.chat["documentOnly"] == true {
            self.chat["documentOnly"] = Value::Bool(false);
        }
        if self.chat["title"].as_str().is_none_or(str::is_empty) {
            let title = item["title"]
                .as_str()
                .filter(|text| !text.trim().is_empty())
                .or_else(|| {
                    item["displayText"]
                        .as_str()
                        .filter(|text| !text.trim().is_empty())
                })
                .or_else(|| item["references"][0]["label"].as_str())
                .or_else(|| item["text"].as_str())
                .unwrap_or_default();
            self.chat["title"] = json!(title
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(70)
                .collect::<String>());
        }
        self.chat["harness"] = json!(harness);
        self.chat["external"] = json!(external);
        // Some protocols report activity just before the turn acceptance message.
        // Keep the user's item first among the entries for the current turn.
        let prefix = format!("{}:", self.turn_mut().run_id);
        let items = self.chat["items"].as_array_mut().expect("chat items");
        let index = items
            .iter()
            .position(|entry| {
                entry["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(&prefix))
            })
            .unwrap_or(items.len());
        let before_id = items
            .get(index)
            .and_then(|item| item["id"].as_str())
            .map(str::to_owned);
        items.insert(index, item.clone());
        Some(Op::UpsertItem { item, before_id })
    }

    pub fn lost(&mut self, error: String) -> Vec<Op> {
        let state = if self.delivery && !self.turn_mut().accepted {
            Status::Uncertain
        } else {
            Status::Interrupted
        };
        self.finish(state, Some(error))
    }

    pub fn finish(&mut self, status: Status, error: Option<String>) -> Vec<Op> {
        if let Some(pending) = &self.pending_steer {
            self.steer_reject(
                pending.id.clone(),
                "The turn ended before the agent confirmed the steer.".into(),
                status == Status::Completed,
            );
        }
        if status == Status::Uncertain {
            self.promote_identity();
        } else {
            self.turn_mut().provisional_identity = None;
        }
        let turn = self.turn_mut();
        turn.state = status;
        let steered_stop = turn.steered_stop && status == Status::Interrupted;
        turn.error = if steered_stop { None } else { error.clone() };
        turn.requests.clear();
        let prefix = format!("{}:", turn.run_id);
        let notice = (!steered_stop)
            .then_some(error)
            .flatten()
            .filter(|_| turn.accepted)
            .map(|text| json!({"id":format!("{prefix}error"),"kind":"notice","text":text}));
        let mut ops = Vec::new();
        for item in self.chat["items"].as_array_mut().expect("chat items") {
            if item["id"]
                .as_str()
                .is_some_and(|id| id.starts_with(&prefix))
                && close_activity(
                    item,
                    if status == Status::Completed {
                        "Ended"
                    } else {
                        "Interrupted"
                    },
                )
            {
                ops.push(Op::upsert(item.clone()));
            }
        }
        if let Some(op) = notice.and_then(|item| self.publish(item, false)) {
            ops.push(op);
        }
        ops
    }
}

fn set_output(item: &mut Value, output: String, truncated: bool) {
    item["output"] = Value::String(output);
    item["outputTruncated"] = Value::Bool(truncated);
}

fn activity_running(item: &Value) -> bool {
    matches!(
        item["state"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "working" | "running" | "in_progress" | "pending" | "started" | "queued"
    )
}

fn close_activity(item: &mut Value, state: &str) -> bool {
    if item["kind"] == "subagent"
        && matches!(
            item["state"].as_str(),
            Some("Running" | "Needs input" | "Paused")
        )
    {
        item["state"] = json!("Tracking ended");
        return true;
    }
    if !matches!(item["kind"].as_str(), Some("activity" | "progress")) || !activity_running(item) {
        return false;
    }
    item["state"] = json!(state);
    true
}

const LEGACY_SCHEMA_VERSION: i64 = 9;
const SCHEMA_VERSION: i64 = 10;
const LEGACY_MIGRATION: &str = "legacy:workspace-files-v1";

pub fn ensure_schema(db: &Connection) -> Result<()> {
    let version = check_schema_version(db)?;
    store::ensure_schema(db)?;
    if version == SCHEMA_VERSION && has_generated_title(db)? && has_review_position(db)? {
        return crate::chat_visuals::ensure_schema(db);
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let version = check_schema_version(&tx)?;
    if version < LEGACY_SCHEMA_VERSION {
        store::ensure_comment_reply_schema(&tx)?;
        if version < 3 {
            initialize_schema(&tx)?;
            backfill_chat_comment_replies(&tx)?;
        }
        let has_skills: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_drafts') WHERE name='skills_json')",
            [],
            |row| row.get(0),
        )?;
        if !has_skills {
            tx.execute_batch(
                "ALTER TABLE session_drafts ADD COLUMN skills_json TEXT NOT NULL DEFAULT '[]'",
            )?;
        }
        ensure_followup_schema(&tx)?;
        let has_steer_target: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_followups') WHERE name='steer_for_run')",
            [],
            |row| row.get(0),
        )?;
        if !has_steer_target {
            tx.execute_batch("ALTER TABLE session_followups ADD COLUMN steer_for_run TEXT")?;
        }
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS preview_receipts(
                session TEXT NOT NULL,
                run TEXT NOT NULL REFERENCES turn_runs(run) ON DELETE CASCADE,
                receipt TEXT NOT NULL,
                call_id TEXT,
                owner TEXT,
                report TEXT NOT NULL,
                png BLOB NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                PRIMARY KEY(run,receipt),
                UNIQUE(run,call_id)
             );
             CREATE TABLE IF NOT EXISTS unread_completions(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session TEXT NOT NULL UNIQUE,
                run TEXT NOT NULL
             );",
        )?;
    }
    if version < SCHEMA_VERSION {
        migrate_transcript_schema(&tx)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    }
    // This additive migration also works when downgrading and reopening
    // the transcript schema. Older versions can ignore the extra column.
    if !has_generated_title(&tx)? {
        tx.execute_batch("ALTER TABLE session_catalog ADD COLUMN generated_title TEXT")?;
    }
    if !has_review_position(&tx)? {
        tx.execute_batch("ALTER TABLE doc_review_state ADD COLUMN position_json TEXT")?;
    }
    crate::chat_visuals::ensure_schema(&tx)?;
    tx.commit()?;
    Ok(())
}

fn has_review_position(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('doc_review_state') WHERE name='position_json')",
        [],
        |row| row.get(0),
    )?)
}

fn has_generated_title(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_catalog') WHERE name='generated_title')",
        [],
        |row| row.get(0),
    )?)
}

fn check_schema_version(db: &Connection) -> Result<i64> {
    let version = store::schema_version(db)?;
    ensure!(
        version <= SCHEMA_VERSION,
        "This workspace was saved by a newer version of Repo Workspace."
    );
    Ok(version)
}

fn migrate_transcript_schema(tx: &Transaction<'_>) -> Result<()> {
    // The prior app checks migrated_sources on open even with a higher
    // user_version. Renaming it fails that check before it can serve commands.
    // Renaming chats also blocks its full-blob reads and upserts directly.
    tx.execute_batch(
        "ALTER TABLE migrated_sources RENAME TO workspace_migrations;
         ALTER TABLE chats RENAME TO chat_records;
         CREATE TABLE chat_item_layouts(
            session TEXT PRIMARY KEY REFERENCES chat_records(session) ON DELETE CASCADE
         ) WITHOUT ROWID;
         CREATE TABLE chat_items(
            session TEXT NOT NULL REFERENCES chat_item_layouts(session) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            data TEXT NOT NULL,
            PRIMARY KEY(session, position)
         ) WITHOUT ROWID;",
    )?;
    Ok(())
}

pub fn downgrade(root: &Path) -> Result<bool> {
    let path = db_path(root);
    ensure!(
        path.is_file(),
        "No workspace database at {}",
        path.display()
    );
    let mut db = store::connect(&path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if check_schema_version(&tx)? < SCHEMA_VERSION {
        return Ok(false);
    }
    // Rebuild each transcript inside the same transaction as the schema
    // change. Legacy records that never converted are already in this format.
    {
        let mut select = tx.prepare("SELECT session FROM chat_item_layouts")?;
        let mut metadata = tx.prepare("SELECT data FROM chat_records WHERE session=?")?;
        let mut update = tx.prepare("UPDATE chat_records SET data=? WHERE session=?")?;
        let mut rows = select.query([])?;
        while let Some(row) = rows.next()? {
            let session = row.get_ref(0)?.as_str()?;
            let data: String = metadata.query_row([session], |row| row.get(0))?;
            let chat = load_chat(&tx, session, &data, true)?;
            update.execute(params![serde_json::to_string(&chat)?, session])?;
        }
    }
    tx.execute_batch(
        "DROP TABLE chat_items;
         DROP TABLE chat_item_layouts;
         ALTER TABLE chat_records RENAME TO chats;
         ALTER TABLE workspace_migrations RENAME TO migrated_sources;",
    )?;
    tx.pragma_update(None, "user_version", LEGACY_SCHEMA_VERSION)?;
    tx.commit()?;
    Ok(true)
}

fn initialize_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS chats(session TEXT PRIMARY KEY, data TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS bindings(session TEXT PRIMARY KEY, folder TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS transcripts(session TEXT PRIMARY KEY, screen TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS artifact_paths(session TEXT, folder TEXT, db TEXT NOT NULL, PRIMARY KEY(session, folder));
         CREATE TABLE IF NOT EXISTS folder_identities(session TEXT PRIMARY KEY, identity TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS repo_markdown_roots(folder TEXT, identity TEXT, roots TEXT NOT NULL, PRIMARY KEY(folder,identity));
         CREATE TABLE IF NOT EXISTS chat_heads(session TEXT PRIMARY KEY, revision INTEGER NOT NULL, run TEXT);
         CREATE TABLE IF NOT EXISTS turn_runs(
            run TEXT PRIMARY KEY, session TEXT NOT NULL, intent TEXT NOT NULL,
            progress TEXT NOT NULL, delivery INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS native_handoffs(
            harness TEXT NOT NULL, remote TEXT NOT NULL, session TEXT NOT NULL UNIQUE,
            token TEXT NOT NULL, anchor TEXT, PRIMARY KEY(harness, remote)
         );
         CREATE TABLE IF NOT EXISTS session_catalog(
            session TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT 'New session',
            folder TEXT,
            harness TEXT NOT NULL DEFAULT 'codex',
            upstream_id TEXT,
            external INTEGER NOT NULL DEFAULT 0,
            started INTEGER NOT NULL DEFAULT 0,
            native_chat INTEGER NOT NULL DEFAULT 0,
            repo_document INTEGER NOT NULL DEFAULT 0,
            active_doc_id TEXT,
            created_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS session_management(
            session TEXT PRIMARY KEY,
            title TEXT,
            archived_at INTEGER,
            deleted_at INTEGER
         );
         CREATE TABLE IF NOT EXISTS session_documents(
            session_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            attached_at INTEGER NOT NULL DEFAULT 0,
            last_opened_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(session_id, doc_id)
         );
         CREATE INDEX IF NOT EXISTS idx_session_documents_doc ON session_documents(doc_id);
         CREATE TABLE IF NOT EXISTS session_drafts(
            session_id TEXT PRIMARY KEY,
            text TEXT NOT NULL DEFAULT '',
            text_id TEXT NOT NULL DEFAULT 'initial',
            references_json TEXT NOT NULL DEFAULT '[]',
            version TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS session_images(
            session TEXT NOT NULL,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            mime TEXT NOT NULL,
            bytes BLOB NOT NULL,
            draft INTEGER NOT NULL,
            added_at INTEGER NOT NULL,
            PRIMARY KEY(session,id)
         );
         CREATE TABLE IF NOT EXISTS pending_submissions(
            run_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            text TEXT NOT NULL DEFAULT '',
            text_id TEXT NOT NULL DEFAULT '',
            references_json TEXT NOT NULL DEFAULT '[]'
         );
         CREATE INDEX IF NOT EXISTS idx_pending_submissions_session ON pending_submissions(session_id);
         CREATE TABLE IF NOT EXISTS doc_review_state(
            session_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            review_format INTEGER NOT NULL DEFAULT 2,
            review_head INTEGER,
            review_accepted_json TEXT NOT NULL DEFAULT '[]',
            previewed_proposal INTEGER,
            feedback_previews_json TEXT NOT NULL DEFAULT '[]',
            field_drafts_json TEXT NOT NULL DEFAULT '{}',
            panel_state TEXT,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(session_id, doc_id)
         );
         CREATE TABLE IF NOT EXISTS workspace_prefs(
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS session_agent_settings(
            session TEXT NOT NULL,
            folder TEXT NOT NULL,
            identity TEXT NOT NULL,
            harness TEXT NOT NULL,
            field TEXT NOT NULL,
            value TEXT,
            PRIMARY KEY(session, folder, identity, harness, field)
         );
         CREATE TABLE IF NOT EXISTS migrated_sources(
            source TEXT PRIMARY KEY,
            migrated_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS legacy_artifact_migrations(
            source TEXT PRIMARY KEY,
            artifact_json TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS legacy_session_artifacts(
            session_id TEXT PRIMARY KEY,
            source TEXT NOT NULL REFERENCES legacy_artifact_migrations(source)
         );
         CREATE TABLE IF NOT EXISTS diagram_preview_widths(
            session TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            width INTEGER NOT NULL,
            source TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(session, doc_id)
         );
         CREATE TRIGGER IF NOT EXISTS invalidate_artifact_session_document
         AFTER UPDATE OF active_doc_id, title, harness ON session_catalog
         WHEN old.active_doc_id IS NOT new.active_doc_id
           OR ((old.title IS NOT new.title OR old.harness IS NOT new.harness)
               AND EXISTS(SELECT 1 FROM session_documents WHERE session_id=new.session))
         BEGIN
            UPDATE artifact_revision SET revision=revision+1 WHERE id=1;
         END;
         CREATE TRIGGER IF NOT EXISTS invalidate_artifact_new_session_document
         AFTER INSERT ON session_catalog WHEN new.active_doc_id IS NOT NULL
         BEGIN
            UPDATE artifact_revision SET revision=revision+1 WHERE id=1;
         END;",
    )?;
    store::track_artifact_tables(db, &["session_documents", "session_management"])?;
    for (table, key) in [
        ("session_catalog", "session"),
        ("bindings", "session"),
        ("chats", "session"),
        ("session_drafts", "session_id"),
        ("pending_submissions", "session_id"),
        ("doc_review_state", "session_id"),
        ("session_documents", "session_id"),
    ] {
        db.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS reject_deleted_{table} BEFORE INSERT ON {table}
             WHEN EXISTS(SELECT 1 FROM session_management WHERE session=new.{key} AND deleted_at IS NOT NULL)
             BEGIN SELECT RAISE(ABORT,'This session was deleted.'); END;"
        ))?;
    }
    Ok(())
}

fn ensure_followup_schema(db: &Connection) -> Result<()> {
    const QUEUE_SCHEMA: &str = "
        CREATE TABLE IF NOT EXISTS session_followups(
            session TEXT NOT NULL,
            run_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            after_run TEXT NOT NULL,
            submission TEXT NOT NULL,
            draft TEXT NOT NULL,
            attempt_run TEXT,
            blocked TEXT,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(session, run_id)
        );
        CREATE TABLE IF NOT EXISTS session_queue_state(
            session TEXT PRIMARY KEY,
            paused_reason TEXT NOT NULL
        );";
    let ordered: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_followups') WHERE name='position')",
        [],
        |row| row.get(0),
    )?;
    if ordered {
        return Ok(());
    }
    let legacy = legacy_table_exists(db, "session_followups")?;
    if legacy {
        db.execute_batch("ALTER TABLE session_followups RENAME TO legacy_session_followups;")?;
    }
    db.execute_batch(QUEUE_SCHEMA)?;
    if legacy {
        db.execute_batch(
            "INSERT INTO session_followups
             SELECT session,run_id,1,after_run,submission,draft,attempt_run,blocked,0
             FROM legacy_session_followups;
             INSERT INTO session_queue_state SELECT session,blocked FROM legacy_session_followups
             WHERE blocked IS NOT NULL;
             DROP TABLE legacy_session_followups;",
        )?;
    }
    db.execute_batch(
        "CREATE INDEX session_followups_order ON session_followups(session,position);
         CREATE TRIGGER reset_empty_session_queue AFTER DELETE ON session_followups
         WHEN NOT EXISTS(SELECT 1 FROM session_followups WHERE session=old.session)
         BEGIN
             DELETE FROM session_queue_state WHERE session=old.session;
         END;",
    )?;
    Ok(())
}

pub fn open(root: &Path) -> Result<Connection> {
    if !root.is_dir() {
        std::fs::create_dir_all(root)?;
    }
    let mut db = store::connect(&db_path(root))?;
    ensure_schema(&db)?;
    if !source_migrated(&db, LEGACY_MIGRATION)? {
        migrate_legacy_files(root, &mut db)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        mark_migrated(&tx, LEGACY_MIGRATION)?;
        tx.commit()?;
    }
    // Legacy clients sometimes stored native aliases as literal overrides.
    // Retain a NULL row so an explicit clearing still masks an unbound value.
    const CLEAN_NATIVE_SETTINGS: &str = "settings:native-aliases-v1";
    if !source_migrated(&db, CLEAN_NATIVE_SETTINGS)? {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE session_agent_settings SET value=NULL
             WHERE field IN ('model', 'effort')
               AND lower(trim(value, char(9,10,11,12,13,32))) IN ('', 'auto', 'default')",
            [],
        )?;
        mark_migrated(&tx, CLEAN_NATIVE_SETTINGS)?;
        tx.commit()?;
    }
    Ok(db)
}

fn source_migrated(db: &Connection, source: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workspace_migrations WHERE source = ?)",
        [source],
        |row| row.get(0),
    )?)
}

fn mark_migrated(tx: &Transaction, source: &str) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO workspace_migrations(source, migrated_at) VALUES (?, ?)",
        params![source, store::now_ms()],
    )?;
    Ok(())
}

fn legacy_table_exists(db: &Connection, table: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
        [table],
        |row| row.get(0),
    )?)
}

fn legacy_version_count(path: &Path) -> i64 {
    let Ok(db) = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return 0;
    };
    db.query_row("SELECT coalesce(max(id), 0) FROM versions", [], |r| {
        r.get(0)
    })
    .unwrap_or(0)
}

fn migrate_legacy_files(root: &Path, db: &mut Connection) -> Result<()> {
    let legacy_sessions = root.join("session-folders.sqlite");
    let need_sessions =
        legacy_sessions.is_file() && !source_migrated(db, "legacy:session-folders.sqlite")?;
    if need_sessions {
        let legacy = Connection::open_with_flags(
            &legacy_sessions,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        legacy.busy_timeout(Duration::from_secs(3))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !source_migrated(&tx, "legacy:session-folders.sqlite")? {
            if legacy_table_exists(&legacy, "chats")? {
                let mut stmt = legacy.prepare("SELECT session, data FROM chats")?;
                for row in
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                {
                    let (session, data) = row?;
                    tx.execute(
                        "INSERT OR IGNORE INTO chat_records(session, data) VALUES (?, ?)",
                        params![session, data],
                    )?;
                }
            }
            if legacy_table_exists(&legacy, "bindings")? {
                let mut stmt = legacy.prepare("SELECT session, folder FROM bindings")?;
                for row in
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                {
                    let (session, folder) = row?;
                    tx.execute(
                        "INSERT OR IGNORE INTO bindings(session, folder) VALUES (?, ?)",
                        params![session, folder],
                    )?;
                }
            }
            if legacy_table_exists(&legacy, "repo_markdown_roots")? {
                let mut stmt =
                    legacy.prepare("SELECT folder, identity, roots FROM repo_markdown_roots")?;
                let records = stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?;
                for record in records {
                    tx.execute(
                        "INSERT OR IGNORE INTO repo_markdown_roots VALUES (?,?,?)",
                        record?,
                    )?;
                }
            }

            if legacy_table_exists(&legacy, "transcripts")? {
                let mut stmt = legacy.prepare("SELECT session, screen FROM transcripts")?;
                for row in
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                {
                    let (session, screen) = row?;
                    tx.execute(
                        "INSERT OR IGNORE INTO transcripts(session, screen) VALUES (?, ?)",
                        params![session, screen],
                    )?;
                }
            }
            if legacy_table_exists(&legacy, "artifact_paths")? {
                let mut stmt = legacy.prepare("SELECT session, folder, db FROM artifact_paths")?;
                for row in stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })? {
                    let (session, folder, file) = row?;
                    tx.execute(
                        "INSERT OR IGNORE INTO artifact_paths(session, folder, db) VALUES (?, ?, ?)",
                        params![session, folder, file],
                    )?;
                }
            }
            if legacy_table_exists(&legacy, "folder_identities")? {
                let mut stmt = legacy.prepare("SELECT session, identity FROM folder_identities")?;
                for row in
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                {
                    let (session, identity) = row?;
                    tx.execute(
                        "INSERT OR IGNORE INTO folder_identities(session, identity) VALUES (?, ?)",
                        params![session, identity],
                    )?;
                }
            }
            if legacy_table_exists(&legacy, "chat_heads")? {
                let mut stmt = legacy.prepare("SELECT session, revision, run FROM chat_heads")?;
                for row in stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })? {
                    let (session, revision, run) = row?;
                    tx.execute(
                        "INSERT OR IGNORE INTO chat_heads(session, revision, run) VALUES (?, ?, ?)",
                        params![session, revision, run],
                    )?;
                }
            }
            if legacy_table_exists(&legacy, "turn_runs")? {
                let mut stmt = legacy
                    .prepare("SELECT run, session, intent, progress, delivery FROM turn_runs")?;
                for row in stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                })? {
                    let (run, session, intent, progress, delivery) = row?;
                    tx.execute(
                        "INSERT OR IGNORE INTO turn_runs(run, session, intent, progress, delivery) VALUES (?, ?, ?, ?, ?)",
                        params![run, session, intent, progress, delivery],
                    )?;
                }
            }
            mark_migrated(&tx, "legacy:session-folders.sqlite")?;
        }
        tx.commit()?;
    }

    // Collect any unmigrated legacy per-session or per-repo artifact SQLite files.
    let mut candidates: Vec<(String, String, String)> = Vec::new();
    {
        let mut stmt =
            db.prepare("SELECT session, folder, db FROM artifact_paths WHERE db <> ?")?;
        for row in stmt.query_map([UNIFIED_DB_NAME], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })? {
            let (session, folder, file) = row?;
            let key = format!("legacy-session-db:{session}:{file}");
            if !source_migrated(db, &key)? && root.join(&file).is_file() {
                candidates.push((session, folder, file));
            }
        }
    }
    // Also detect oldest per-repo <sha256(folder)>.sqlite referenced only by bindings.
    {
        let mut stmt = db.prepare(
            "SELECT b.session, b.folder FROM bindings b
             WHERE NOT EXISTS (SELECT 1 FROM artifact_paths a WHERE a.session = b.session AND a.folder = b.folder)",
        )?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (session, folder) = row?;
            let legacy_name = format!("{:x}.sqlite", Sha256::digest(folder.as_bytes()));
            let key = format!("legacy-session-db:{session}:{legacy_name}");
            if !source_migrated(db, &key)? && root.join(&legacy_name).is_file() {
                candidates.push((session, folder, legacy_name));
            }
        }
    }

    if !candidates.is_empty() {
        // Prefer the history with the highest revision, breaking ties by source filename.
        candidates.sort_by_cached_key(|(session, folder, file)| {
            (
                Reverse(legacy_version_count(&root.join(file))),
                file.clone(),
                session.clone(),
                folder.clone(),
            )
        });
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (session, folder, file) in candidates {
            let session_key = format!("legacy-session-db:{session}:{file}");
            if source_migrated(&tx, &session_key)? {
                continue;
            }
            let file_key = format!("legacy-artifact:{file}");
            let artifact = if !source_migrated(&tx, &file_key)? {
                let fallback_id = format!(
                    "legacy-{:x}",
                    Sha256::digest(format!("{folder}:{file}").as_bytes())
                );
                let migrated = store::migrate_legacy_artifact_db(
                    &tx,
                    &root.join(&file),
                    &folder,
                    &fallback_id,
                )?;
                if let Some(artifact) = &migrated {
                    tx.execute(
                        "INSERT INTO legacy_artifact_migrations(source, artifact_json) VALUES (?, ?)",
                        params![file, serde_json::to_string(artifact)?],
                    )?;
                }
                mark_migrated(&tx, &file_key)?;
                migrated
            } else {
                tx.query_row(
                    "SELECT artifact_json FROM legacy_artifact_migrations WHERE source = ?",
                    [&file],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .map(|raw| serde_json::from_str(&raw))
                .transpose()?
            };
            if let Some(artifact) = artifact {
                set_active_doc_if_unset(&tx, &session, &artifact.doc_id)?;
                if session_folder(&tx, &session)?.is_none_or(|bound| bound == folder) {
                    let linked = tx.execute(
                        "INSERT OR IGNORE INTO legacy_session_artifacts(session_id, source) VALUES (?, ?)",
                        params![session, file],
                    )?;
                    if linked == 1 {
                        migrate_legacy_chat_references(&tx, &session, &artifact)?;
                    }
                }
            }
            mark_migrated(&tx, &session_key)?;
        }
        tx.commit()?;
    }

    Ok(())
}

fn migrate_legacy_chat_references(
    tx: &Transaction,
    session: &str,
    artifact: &store::LegacyArtifact,
) -> Result<()> {
    let Some(previous) =
        read_chat_data(tx, session)?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    else {
        return Ok(());
    };
    let mut chat = previous.clone();
    if let Some(items) = chat.get_mut("items").and_then(Value::as_array_mut) {
        for item in items {
            if let Some(references) = item.get_mut("references") {
                remap_legacy_references(references, artifact);
            }
        }
    }
    if chat != previous {
        save_chat(tx, session, &previous, &chat)?;
    }
    sync_chat_comments(tx, session, &chat)?;
    Ok(())
}

fn legacy_session_artifact(
    db: &Connection,
    session: &str,
) -> Result<Option<store::LegacyArtifact>> {
    let raw: Option<String> = db.query_row(
        "SELECT artifact_json FROM legacy_session_artifacts JOIN legacy_artifact_migrations USING(source)
         WHERE session_id = ?",
        [session],
        |row| row.get(0),
    ).optional()?;
    Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?)
}

fn remap_legacy_references(references: &mut Value, artifact: &store::LegacyArtifact) {
    let Some(references) = references.as_array_mut() else {
        return;
    };
    for reference in references {
        if !reference.is_object()
            || reference["docId"].as_str().is_some_and(|id| !id.is_empty())
            || reference["codeEvidenceId"].is_string()
        {
            continue;
        }
        if reference["version"].is_number()
            || reference["anchor"].is_object()
            || reference["comment"].is_string()
            || reference["suggestion"].is_object()
            || reference["baseProposalId"].is_number()
        {
            reference["docId"] = json!(artifact.doc_id);
        }
        if let Some(id) = reference["baseProposalId"]
            .as_i64()
            .and_then(|id| artifact.proposal_ids.get(&id))
        {
            reference["baseProposalId"] = json!(id);
        }
        if let Some(old_id) = reference["suggestion"]["id"].as_i64() {
            if let Some(id) = artifact.proposal_ids.get(&old_id) {
                reference["suggestion"]["id"] = json!(id);
                let prefix = format!("Suggestion {old_id} · ");
                if let Some(detail) = reference["suggestion"]["label"]
                    .as_str()
                    .and_then(|label| label.strip_prefix(&prefix))
                {
                    reference["suggestion"]["label"] = json!(format!("Suggestion {id} · {detail}"));
                }
                if let Some(label) = reference["label"].as_str() {
                    reference["label"] = json!(label.replacen(
                        &format!("suggestion {old_id}, base version "),
                        &format!("suggestion {id}, base version "),
                        1,
                    ));
                }
            }
        }
    }
}

fn legacy_client_references(db: &Connection, session: &str, refs: Option<&Value>) -> Result<Value> {
    let mut refs = refs
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]));
    if let Some(artifact) = legacy_session_artifact(db, session)? {
        remap_legacy_references(&mut refs, &artifact);
    }
    Ok(refs)
}

fn remap_legacy_review_proposals(review: &mut Value, ids: &HashMap<i64, i64>) {
    review["previewedProposal"] = json!(review["previewedProposal"]
        .as_i64()
        .and_then(|id| ids.get(&id)));
    let feedback: Vec<_> = review["feedbackPreviews"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| ids.get(&id.as_i64()?))
        .collect();
    review["feedbackPreviews"] = json!(feedback);
    let accepted: Vec<_> = review["reviewAccepted"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|key| {
            let (proposal, index) = key.as_str()?.split_once(':')?;
            let id = ids.get(&proposal.parse::<i64>().ok()?)?;
            Some(format!("{id}:{}", index.parse::<usize>().ok()?))
        })
        .collect();
    review["reviewAccepted"] = json!(accepted);
}

pub fn active_doc_id(db: &Connection, session: &str) -> Result<Option<String>> {
    let active: Option<String> = db
        .query_row(
            "SELECT active_doc_id FROM session_catalog WHERE session = ?",
            [session],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    if active.is_some() {
        return Ok(active);
    }
    Ok(db
        .query_row(
            "SELECT doc_id FROM session_documents WHERE session_id = ? ORDER BY last_opened_at DESC, rowid DESC LIMIT 1",
            [session],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn turn_doc_id(db: &Connection, session: &str, run: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT json_extract(intent, '$.documentId') FROM turn_runs WHERE session=? AND run=?",
            [session, run],
            |row| row.get(0),
        )
        .optional()?
        .flatten())
}

pub fn set_turn_doc(
    tx: &Transaction,
    session: &str,
    run: &str,
    previous: Option<&str>,
    doc_id: &str,
) -> Result<()> {
    ensure!(
        tx.execute(
            "UPDATE turn_runs SET intent=json_set(intent, '$.documentId', ?)
             WHERE session=? AND run=? AND json_extract(intent, '$.documentId') IS ?",
            params![doc_id, session, run, previous],
        )? == 1,
        "The turn's document changed. Read the artifact and try again."
    );
    if active_doc_id(tx, session)?.as_deref() == previous {
        set_active_doc(tx, session, doc_id)?;
    } else {
        set_active_doc_if_unset(tx, session, doc_id)?;
    }
    Ok(())
}

pub fn session_doc_ids(db: &Connection, session: &str) -> Result<Vec<String>> {
    let active = active_doc_id(db, session)?;
    let mut stmt = db.prepare(
        "SELECT doc_id FROM session_documents WHERE session_id = ? ORDER BY last_opened_at DESC, rowid DESC",
    )?;
    let mut ids: Vec<String> = stmt
        .query_map([session], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if let Some(active) = active {
        if let Some(pos) = ids.iter().position(|id| id == &active) {
            if pos > 0 {
                let id = ids.remove(pos);
                ids.insert(0, id);
            }
        } else {
            ids.insert(0, active);
        }
    }
    Ok(ids)
}

pub fn session_folder(db: &Connection, session: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT folder FROM bindings WHERE session = ?",
            [session],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn set_active_doc(db: &Connection, session: &str, doc_id: &str) -> Result<()> {
    let now = store::now_ms();
    db.execute(
        "INSERT INTO session_documents(session_id, doc_id, attached_at, last_opened_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, doc_id) DO UPDATE SET last_opened_at = excluded.last_opened_at",
        params![session, doc_id, now, now],
    )?;
    let updated = db.execute(
        "UPDATE session_catalog SET active_doc_id = ?, updated_at = ? WHERE session = ?",
        params![doc_id, now, session],
    )?;
    if updated == 0 {
        let folder = session_folder(db, session)?;
        let sort_order: i64 = db.query_row(
            "SELECT coalesce(min(sort_order), 0) - 1 FROM session_catalog",
            [],
            |r| r.get(0),
        )?;
        db.execute(
            "INSERT OR IGNORE INTO session_catalog(session, folder, active_doc_id, created_at, updated_at, sort_order)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![session, folder, doc_id, now, now, sort_order],
        )?;
    }
    Ok(())
}

fn set_active_doc_if_unset(db: &Connection, session: &str, doc_id: &str) -> Result<()> {
    let now = store::now_ms();
    db.execute(
        "INSERT OR IGNORE INTO session_documents(session_id, doc_id, attached_at, last_opened_at)
         VALUES (?, ?, ?, ?)",
        params![session, doc_id, now, now],
    )?;
    db.execute(
        "UPDATE session_catalog SET active_doc_id = coalesce(active_doc_id, ?), updated_at = ? WHERE session = ?",
        params![doc_id, now, session],
    )?;
    Ok(())
}

pub fn attached_sessions(db: &Connection, doc_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT sd.session_id,
                coalesce(sm.title, nullif(sc.generated_title, ''), nullif(sc.title, ''), nullif(json_extract(c.data, '$.title'), ''), 'New session'),
                coalesce(nullif(sc.harness, ''), nullif(json_extract(c.data, '$.harness'), ''), 'codex'),
                coalesce(sc.started, CASE WHEN json_extract(c.data, '$.documentOnly') = 1 THEN 0 WHEN c.data IS NOT NULL THEN 1 ELSE 0 END)
         FROM session_documents sd
         LEFT JOIN session_catalog sc ON sc.session = sd.session_id
         LEFT JOIN session_management sm ON sm.session = sd.session_id
         LEFT JOIN chat_records c ON c.session = sd.session_id
         WHERE sd.doc_id = ?
         ORDER BY sd.last_opened_at DESC, sd.rowid DESC",
    )?;
    let rows = stmt.query_map([doc_id], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "title": row.get::<_, String>(1)?,
            "harness": row.get::<_, String>(2)?,
            "started": row.get::<_, i64>(3)? != 0,
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn has_document_in_other_folder(db: &Connection, session: &str, folder: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM session_documents sd
            JOIN documents d ON d.id = sd.doc_id
            WHERE sd.session_id = ? AND d.repo_path <> '' AND d.repo_path <> ? AND d.file_path IS NOT NULL
         )",
        params![session, folder],
        |row| row.get(0),
    )?)
}

pub fn sync_chat_comments(db: &Connection, session: &str, chat: &Value) -> Result<()> {
    let Some(items) = chat["items"].as_array() else {
        return Ok(());
    };
    let mut assistant_replies: HashMap<&str, &str> = HashMap::new();
    for item in items {
        if item["kind"] == "assistant" {
            if let (Some(id), Some(text)) = (item["id"].as_str(), item["text"].as_str()) {
                let run = id.split(':').next().unwrap_or(id);
                assistant_replies.insert(run, text);
            }
        }
    }
    for item in items {
        let Some(turn_id) = item["id"].as_str().filter(|_| item["kind"] == "user") else {
            continue;
        };
        sync_comment_item(db, session, turn_id, item, || {
            assistant_replies.get(turn_id).copied()
        })?;
    }
    Ok(())
}

fn sync_turn_comments(db: &Connection, session: &str, turn: &Turn, chat: &Value) -> Result<()> {
    if !turn.accepted {
        return Ok(());
    }
    for (id, item) in turn.user_items() {
        sync_comment_item(db, session, id, item, || {
            latest_segment_reply(chat, &turn.run_id, id)
        })?;
    }
    Ok(())
}

fn latest_segment_reply<'a>(chat: &'a Value, run: &str, user_item_id: &str) -> Option<&'a str> {
    let items = chat["items"].as_array()?;
    let start = items.iter().position(|item| item["id"] == user_item_id)?;
    let prefix = format!("{run}:");
    items[start + 1..]
        .iter()
        .take_while(|item| item["kind"] != "user")
        .filter(|item| {
            item["kind"] == "assistant"
                && item["childId"].is_null()
                && item["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(&prefix))
        })
        .filter_map(|item| item["text"].as_str())
        .filter(|text| !text.trim().is_empty())
        .last()
}

fn sync_comment_item<'a>(
    db: &Connection,
    session: &str,
    turn_id: &str,
    item: &Value,
    assistant_reply: impl FnOnce() -> Option<&'a str>,
) -> Result<()> {
    let Some(references) = item["references"].as_array() else {
        return Ok(());
    };
    let comment_refs: Vec<&Value> = references
        .iter()
        .filter(|r| r["comment"].as_str().is_some_and(|c| !c.trim().is_empty()))
        .collect();
    if comment_refs.is_empty() {
        return Ok(());
    }
    let has_comment_ids = item["hasCommentIds"].as_bool().unwrap_or(false);
    let fallback = if comment_refs.len() == 1 && !has_comment_ids {
        assistant_reply()
    } else {
        None
    };
    let pinned = turn_doc_id(db, session, item["turnRunId"].as_str().unwrap_or(turn_id))?;
    let active = active_doc_id(db, session)?;
    for reference in comment_refs {
        let Some(comment_id) = reference["id"].as_str() else {
            continue;
        };
        if reference.get("replyToCommentId").is_some() {
            if let Some(doc_id) = reference["docId"].as_str() {
                store::record_comment(db, doc_id, comment_id, session, turn_id, reference, None)?;
            }
            continue;
        }
        let existing: Option<String> = db
            .query_row(
                "SELECT doc_id FROM doc_comments WHERE session_id=? AND turn_id=? AND comment_id=?",
                [session, turn_id, comment_id],
                |row| row.get(0),
            )
            .optional()?;
        let doc_id = existing
            .as_deref()
            .or(reference["docId"].as_str().filter(|s| !s.is_empty()))
            .or(pinned.as_deref())
            .or(active.as_deref());
        if let Some(doc_id) = doc_id {
            store::record_comment(
                db, doc_id, comment_id, session, turn_id, reference, fallback,
            )?;
        }
    }
    Ok(())
}

fn backfill_chat_comment_replies(db: &Connection) -> Result<()> {
    // Only load transcripts with an unlinked comment from a completed turn.
    let mut query = db.prepare(
        "SELECT t.session, t.run, json_extract(t.progress, '$.userItem'), c.data
         FROM turn_runs t JOIN chats c ON c.session=t.session
         WHERE EXISTS (SELECT 1 FROM doc_comments d WHERE d.session_id=t.session
                       AND d.turn_id=t.run AND d.fallback_reply IS NULL)
           AND json_extract(t.progress, '$.state')='completed'
           AND json_array_length(t.progress, '$.userItem.references')=1",
    )?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let user_item = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
        let chat = serde_json::from_str(row.get_ref(3)?.as_str()?)?;
        link_chat_comment_reply(
            db,
            row.get_ref(0)?.as_str()?,
            row.get_ref(1)?.as_str()?,
            &user_item,
            &chat,
        )?;
    }
    Ok(())
}

fn link_chat_comment_reply(
    db: &Connection,
    session: &str,
    run: &str,
    user_item: &Value,
    chat: &Value,
) -> Result<()> {
    let Some(references) = user_item["references"].as_array() else {
        return Ok(());
    };
    // General assistant text can be attributed only when one comment was the
    // turn's entire reference context. A staged document reply takes precedence.
    let [reference] = references.as_slice() else {
        return Ok(());
    };
    if reference.get("replyToCommentId").is_some() {
        return Ok(());
    }
    let (Some(comment_id), Some(_)) = (
        reference["id"].as_str(),
        reference["comment"]
            .as_str()
            .filter(|text| !text.trim().is_empty()),
    ) else {
        return Ok(());
    };
    let reply = latest_segment_reply(chat, run, user_item["id"].as_str().unwrap_or(run));
    let Some(reply) = reply else {
        return Ok(());
    };
    let doc_id = reference["docId"]
        .as_str()
        .map(str::to_owned)
        .or(turn_doc_id(db, session, run)?);
    if let Some(doc_id) = doc_id {
        store::record_chat_fallback(db, &doc_id, comment_id, reply)?;
    }
    Ok(())
}

fn recorded_harness(root: &Path, id: &str) -> Option<String> {
    if !(id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')) {
        return None;
    }
    let path = root.join("session-events").join(format!("{id}.jsonl"));
    let trace = BufReader::new(File::open(path).ok()?);
    trace.lines().map_while(Result::ok).find_map(|line| {
        let entry: Value = serde_json::from_str(&line).ok()?;
        if matches!(
            entry["event"].as_str(),
            Some("harness.start" | "chat.submit")
        ) {
            return entry["detail"]["harness"].as_str().map(str::to_owned);
        }
        None
    })
}

fn backfill_catalog_from_chats(db: &Connection, root: &Path) -> Result<()> {
    let mut query = db.prepare(
        "SELECT c.session, b.folder, json_extract(c.data, '$.harness'),
                json_extract(c.data, '$.remote'), json_extract(c.data, '$.external'),
                coalesce(nullif(json_extract(c.data, '$.title'), ''),
                    (SELECT coalesce(json_extract(item.value, '$.displayText'), json_extract(item.value, '$.text'))
                     FROM json_each(c.data, '$.items') AS item
                     WHERE json_extract(item.value, '$.kind') = 'user' ORDER BY item.key LIMIT 1),
                    (SELECT coalesce(json_extract(item.data, '$.displayText'), json_extract(item.data, '$.text'))
                     FROM chat_items AS item WHERE item.session=c.session
                     AND json_extract(item.data, '$.kind') = 'user' ORDER BY item.position LIMIT 1)),
                json_extract(c.data, '$.documentOnly'), json_extract(c.data, '$.repositoryDocument'),
                (SELECT sd.doc_id FROM session_documents sd WHERE sd.session_id = c.session ORDER BY sd.last_opened_at DESC, sd.rowid DESC LIMIT 1)
         FROM chat_records AS c
         JOIN bindings AS b ON c.session = b.session
         WHERE json_valid(c.data)
           AND NOT EXISTS (SELECT 1 FROM session_catalog sc WHERE sc.session = c.session)
         ORDER BY c.rowid DESC",
    )?;
    let mut rows = query.query([])?;
    let mut missing = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let title: Option<String> = row.get(5)?;
        let Some(title) = title.filter(|t| !t.trim().is_empty()) else {
            continue;
        };
        let harness: Option<String> = row.get(2)?;
        let harness = harness.or_else(|| recorded_harness(root, &id));
        let Some(harness) = harness.filter(|name| ProviderKind::try_from(name.as_str()).is_ok())
        else {
            continue;
        };
        let folder: String = row.get(1)?;
        let upstream: Option<String> = row.get(3)?;
        let external: Option<bool> = row.get(4)?;
        let document_only: Option<bool> = row.get(6)?;
        let repo_document: Option<bool> = row.get(7)?;
        let active_doc: Option<String> = row.get(8)?;
        let title: String = title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(70)
            .collect();
        missing.push((
            id,
            title,
            folder,
            harness,
            upstream,
            external.unwrap_or(false),
            !document_only.unwrap_or(false),
            repo_document.unwrap_or(false),
            active_doc,
        ));
    }
    drop(rows);
    drop(query);
    if !missing.is_empty() {
        let now = store::now_ms();
        let first_order: i64 = db.query_row(
            "SELECT coalesce(max(sort_order), 0) + 1 FROM session_catalog",
            [],
            |r| r.get(0),
        )?;
        for (
            next_order,
            (id, title, folder, harness, upstream, external, started, repo_doc, active_doc),
        ) in (first_order..).zip(missing)
        {
            db.execute(
                "INSERT OR IGNORE INTO session_catalog(
                    session, title, folder, harness, upstream_id, external, started, native_chat, repo_document, active_doc_id, created_at, updated_at, sort_order
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)",
                params![
                    id,
                    title,
                    folder,
                    harness,
                    upstream,
                    i64::from(external),
                    i64::from(started),
                    i64::from(repo_doc),
                    active_doc,
                    now,
                    now,
                    next_order,
                ],
            )?;
        }
    }
    Ok(())
}

// Read only catalog metadata here. Opening every snapshot would deserialize the
// full design, proposals and comments on every background sidebar refresh.
fn design_associations(db: &Connection) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT d.id, d.repo_path, d.file_path, d.title, v.version, sd.session_id,
                (SELECT count(*) FROM doc_proposals p
                 WHERE p.doc_id = d.id AND p.committed IS NULL
                 AND p.id NOT IN (SELECT proposal_id FROM doc_dismissed)) AS pending,
                (v.is_repo_revision OR EXISTS(SELECT 1 FROM doc_proposals p
                 WHERE p.doc_id = d.id AND p.committed = v.version)) AS committed
         FROM session_documents sd
         JOIN session_catalog sc ON sc.session = sd.session_id
         LEFT JOIN bindings b ON b.session = sc.session
         JOIN documents d ON d.id = sd.doc_id AND d.repo_path = coalesce(b.folder, sc.folder)
         JOIN doc_versions v ON v.doc_id = d.id AND v.version =
            (SELECT max(version) FROM doc_versions WHERE doc_id = d.id)
         LEFT JOIN doc_review_state rs ON rs.session_id = sd.session_id AND rs.doc_id = d.id
         LEFT JOIN session_management sm ON sm.session = sd.session_id
         WHERE sm.deleted_at IS NULL AND d.repo_path <> ''
           AND (committed OR pending > 0)
         ORDER BY max(sd.last_opened_at, coalesce(rs.updated_at, 0)) DESC, sd.rowid DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "folder": row.get::<_, String>(1)?,
            "path": row.get::<_, Option<String>>(2)?,
            "title": row.get::<_, String>(3)?,
            "version": row.get::<_, i64>(4)?,
            "sessionId": row.get::<_, String>(5)?,
            "pendingCount": row.get::<_, i64>(6)?,
            "committed": row.get::<_, bool>(7)?,
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[cfg(test)]
#[test]
fn sidebar_excludes_empty_baselines_and_drafts_from_another_folder() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut db = open(dir.path())?;
    upsert_session(&db, "review", &json!({"folder":"/east"}))?;
    set_active_doc(&db, "review", "design")?;
    store::ensure_document(&db, "design", "/east", "")?;
    let receipt = store::create_legacy_document_draft(
        &mut db,
        "design",
        "codex",
        "create",
        "Worker",
        "Draft body",
    )?;
    let entries = design_associations(&db)?;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["title"], "Worker");
    assert_eq!(entries[0]["committed"], false);
    assert_eq!(entries[0]["pendingCount"], 1);

    upsert_session(&db, "review", &json!({"folder":"/west"}))?;
    assert!(design_associations(&db)?.is_empty());
    upsert_session(&db, "review", &json!({"folder":"/east"}))?;
    store::dismiss_in(&db, "design", receipt["proposal_id"].as_i64().unwrap())?;
    assert!(design_associations(&db)?.is_empty());
    Ok(())
}

pub fn list_sessions(db: &Connection, root: &Path) -> Result<Value> {
    backfill_catalog_from_chats(db, root)?;
    let mut stmt = db.prepare(
        "SELECT sc.session, coalesce(sm.title, nullif(sc.generated_title, ''), sc.title), coalesce(b.folder, sc.folder), sc.harness, sc.upstream_id,
                sc.external, sc.started, sc.native_chat, sc.repo_document,
                coalesce(sc.active_doc_id, (SELECT sd.doc_id FROM session_documents sd WHERE sd.session_id = sc.session ORDER BY sd.last_opened_at DESC, sd.rowid DESC LIMIT 1)),
                coalesce(sd.text, ''), sm.title IS NOT NULL, sm.archived_at,
                json_extract(tr.progress, '$.state'), uc.id, coalesce(ch.revision, 0),
                sm.title IS NULL AND nullif(sc.generated_title, '') IS NOT NULL
         FROM session_catalog sc
         LEFT JOIN bindings b ON b.session = sc.session
         LEFT JOIN session_drafts sd ON sd.session_id = sc.session
         LEFT JOIN session_management sm ON sm.session = sc.session
         LEFT JOIN chat_heads ch ON ch.session = sc.session
         LEFT JOIN turn_runs tr ON tr.run = ch.run
         LEFT JOIN unread_completions uc ON uc.session = sc.session
         WHERE sm.deleted_at IS NULL
         ORDER BY sc.sort_order ASC, sc.created_at DESC, sc.rowid DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "title": row.get::<_, String>(1)?,
            "folder": row.get::<_, Option<String>>(2)?,
            "harness": row.get::<_, String>(3)?,
            "upstreamId": row.get::<_, Option<String>>(4)?,
            "external": row.get::<_, i64>(5)? != 0,
            "started": row.get::<_, i64>(6)? != 0,
            "nativeChat": row.get::<_, i64>(7)? != 0,
            "repoDocument": row.get::<_, i64>(8)? != 0,
            "activeDocId": row.get::<_, Option<String>>(9)?,
            "draft": row.get::<_, String>(10)?,
            "customTitle": row.get::<_, bool>(11)?,
            "archivedAt": row.get::<_, Option<i64>>(12)?,
            "turnState": row.get::<_, Option<String>>(13)?,
            "unreadCompletion": row.get::<_, Option<i64>>(14)?,
            "turnRevision": row.get::<_, i64>(15)?,
            "generatedTitle": row.get::<_, bool>(16)?,
        }))
    })?;
    let mut sessions: Vec<Value> = rows.collect::<rusqlite::Result<_>>()?;
    for record in &mut sessions {
        if matches!(
            record["turnState"].as_str(),
            Some("starting" | "running" | "awaiting_input")
        ) {
            let session = record["id"].as_str().expect("session ID");
            // A stale active row can outlive a crashed process. Opening the chat recovers
            // its turn, but an unmounted chat should never show phantom activity.
            if crate::workspace::ensure_id(session).is_ok() && lock(root, session)?.is_some() {
                record["turnState"] = Value::Null;
            }
        }
    }
    let active_session: Option<String> = db
        .query_row(
            "SELECT value FROM workspace_prefs WHERE key = 'activeSession'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let sidebar_collapsed: bool = db
        .query_row(
            "SELECT value FROM workspace_prefs WHERE key = 'sidebarCollapsed'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .is_some_and(|v| v == "true");
    Ok(json!({
        "sessions": sessions,
        "designs": design_associations(db)?,
        "agentDefaults": agent_defaults(db)?,
        "activeSession": active_session,
        "sidebarCollapsed": sidebar_collapsed,
        "theme": read_workspace_pref(db, "theme", DEFAULT_THEME)?,
        "docFont": read_workspace_pref(db, "docFont", "theme")?,
        "uiDensity": read_workspace_pref(db, "uiDensity", "comfortable")?,
        "busySubmitBehavior": read_workspace_pref(db, "busySubmitBehavior", "queue")?,
    }))
}

pub fn upsert_session(db: &Connection, session_id: &str, fields: &Value) -> Result<Value> {
    let now = store::now_ms();
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_catalog WHERE session = ?)",
        [session_id],
        |r| r.get(0),
    )?;
    if !exists {
        let sort_order: i64 = db.query_row(
            "SELECT coalesce(min(sort_order), 0) - 1 FROM session_catalog",
            [],
            |r| r.get(0),
        )?;
        let title = fields["title"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("New session");
        let folder = fields["folder"].as_str();
        let harness = fields["harness"].as_str().filter(|s| !s.is_empty());
        let default_harness = read_workspace_pref(db, "defaultHarness", "codex")?;
        let harness = harness.unwrap_or(&default_harness);
        let upstream = fields["upstreamId"].as_str();
        let external = fields["external"].as_bool().unwrap_or(false);
        let started = fields["started"].as_bool().unwrap_or(false);
        let native_chat = fields["nativeChat"].as_bool().unwrap_or(false);
        let repo_doc = fields["repoDocument"].as_bool().unwrap_or(false);
        let active_doc = fields["activeDocId"].as_str();
        db.execute(
            "INSERT INTO session_catalog(
                session, title, folder, harness, upstream_id, external, started, native_chat, repo_document, active_doc_id, created_at, updated_at, sort_order
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                session_id,
                title,
                folder,
                harness,
                upstream,
                i64::from(external),
                i64::from(started),
                i64::from(native_chat),
                i64::from(repo_doc),
                active_doc,
                now,
                now,
                sort_order,
            ],
        )?;
    } else {
        if let Some(title) = fields.get("title").and_then(Value::as_str) {
            db.execute(
                "UPDATE session_catalog SET title = ?, updated_at = ? WHERE session = ?",
                params![title, now, session_id],
            )?;
        }
        if let Some(folder) = fields.get("folder") {
            db.execute(
                "UPDATE session_catalog SET folder = ?, updated_at = ? WHERE session = ?",
                params![folder.as_str(), now, session_id],
            )?;
        }
        if let Some(harness) = fields.get("harness").and_then(Value::as_str) {
            update_catalog_harness(db, session_id, harness, now)?;
        }
        if let Some(upstream) = fields.get("upstreamId") {
            db.execute(
                "UPDATE session_catalog SET upstream_id = ?, updated_at = ? WHERE session = ?",
                params![upstream.as_str(), now, session_id],
            )?;
        }
        if let Some(external) = fields.get("external").and_then(Value::as_bool) {
            db.execute(
                "UPDATE session_catalog SET external = ?, updated_at = ? WHERE session = ?",
                params![i64::from(external), now, session_id],
            )?;
        }
        if let Some(started) = fields.get("started").and_then(Value::as_bool) {
            db.execute(
                "UPDATE session_catalog SET started = ?, updated_at = ? WHERE session = ?",
                params![i64::from(started), now, session_id],
            )?;
        }
        if let Some(native_chat) = fields.get("nativeChat").and_then(Value::as_bool) {
            db.execute(
                "UPDATE session_catalog SET native_chat = ?, updated_at = ? WHERE session = ?",
                params![i64::from(native_chat), now, session_id],
            )?;
        }
        if let Some(repo_doc) = fields.get("repoDocument").and_then(Value::as_bool) {
            db.execute(
                "UPDATE session_catalog SET repo_document = ?, updated_at = ? WHERE session = ?",
                params![i64::from(repo_doc), now, session_id],
            )?;
        }
        if let Some(active_doc) = fields.get("activeDocId") {
            db.execute(
                "UPDATE session_catalog SET active_doc_id = ?, updated_at = ? WHERE session = ?",
                params![active_doc.as_str(), now, session_id],
            )?;
        }
    }
    db.query_row(
        "SELECT sc.session, coalesce(sm.title, nullif(sc.generated_title, ''), sc.title), coalesce(b.folder, sc.folder), sc.harness, sc.upstream_id,
                sc.external, sc.started, sc.native_chat, sc.repo_document, sc.active_doc_id,
                coalesce(sd.text, ''), sm.title IS NOT NULL,
                sm.title IS NULL AND nullif(sc.generated_title, '') IS NOT NULL
         FROM session_catalog sc
         LEFT JOIN bindings b ON b.session = sc.session
         LEFT JOIN session_drafts sd ON sd.session_id = sc.session
         LEFT JOIN session_management sm ON sm.session = sc.session
         WHERE sc.session = ?",
        [session_id],
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "folder": row.get::<_, Option<String>>(2)?,
                "harness": row.get::<_, String>(3)?,
                "upstreamId": row.get::<_, Option<String>>(4)?,
                "external": row.get::<_, i64>(5)? != 0,
                "started": row.get::<_, i64>(6)? != 0,
                "nativeChat": row.get::<_, i64>(7)? != 0,
                "repoDocument": row.get::<_, i64>(8)? != 0,
                "activeDocId": row.get::<_, Option<String>>(9)?,
                "draft": row.get::<_, String>(10)?,
                "customTitle": row.get::<_, bool>(11)?,
                "generatedTitle": row.get::<_, bool>(12)?,
            }))
        },
    )
    .map_err(Into::into)
}

fn update_catalog_harness(db: &Connection, session: &str, harness: &str, now: i64) -> Result<()> {
    // The durable chat also feeds turn snapshots. Update both sources before
    // publishing the new catalog entry.
    let changed = db.execute(
        "UPDATE chat_records
         SET data=json_remove(json_set(data, '$.harness', ?), '$.settings')
         WHERE session=? AND json_extract(data, '$.remote') IS NULL
           AND json_extract(data, '$.harness') IS NOT NULL
           AND json_extract(data, '$.harness') != ?
           AND EXISTS(SELECT 1 FROM session_catalog
                      WHERE session=? AND started=0 AND upstream_id IS NULL AND harness != ?)
           AND NOT EXISTS(SELECT 1 FROM chat_heads h JOIN turn_runs r ON r.run=h.run
                          WHERE h.session=? AND json_extract(r.progress, '$.state')
                              IN ('starting', 'running', 'awaiting_input'))",
        (harness, session, harness, session, harness, session),
    )?;
    if changed > 0 {
        db.execute(
            "INSERT INTO chat_heads(session, revision) VALUES (?, 2)
             ON CONFLICT(session) DO UPDATE SET revision=revision+1",
            [session],
        )?;
    }
    db.execute(
        "UPDATE session_catalog SET harness=?, updated_at=? WHERE session=?",
        (harness, now, session),
    )?;
    Ok(())
}

fn agent_defaults(db: &Connection) -> Result<Value> {
    let mut models = serde_json::Map::new();
    let mut efforts = serde_json::Map::new();
    for harness in ["codex", "claude"] {
        let model = read_workspace_pref(db, &format!("lastModel:{harness}"), "")?;
        let effort = read_workspace_pref(db, &format!("lastEffort:{harness}"), "")?;
        models.insert(
            harness.into(),
            json!((!is_native_default_model(&model)).then_some(model)),
        );
        efforts.insert(
            harness.into(),
            json!((!is_native_default_effort(&effort)).then_some(effort)),
        );
    }
    Ok(json!({
        "harness": read_workspace_pref(db, "defaultHarness", "codex")?,
        "models": models,
        "efforts": efforts,
        "autoThreadTitles": auto_thread_titles(db)?,
    }))
}

pub fn auto_thread_titles(db: &Connection) -> Result<bool> {
    Ok(read_workspace_pref(db, "autoThreadTitles", "true")? == "true")
}

pub fn can_generate_title(db: &Connection, session: &str) -> Result<bool> {
    Ok(auto_thread_titles(db)?
        && db.query_row(
            "SELECT EXISTS(
            SELECT 1 FROM session_catalog sc LEFT JOIN session_management sm USING(session)
            WHERE sc.session=? AND sc.external=0 AND sc.repo_document=0 AND sc.active_doc_id IS NULL
              AND sm.deleted_at IS NULL AND sm.title IS NULL AND sc.generated_title IS NULL
              AND NOT EXISTS(SELECT 1 FROM session_documents WHERE session_id=sc.session)
        )",
            [session],
            |row| row.get(0),
        )?)
}

pub fn set_generated_title(db: &Connection, session: &str, title: &str) -> Result<bool> {
    if title.trim().is_empty() {
        return Ok(false);
    }
    Ok(db.execute(
        "UPDATE session_catalog SET generated_title=?
         WHERE session=? AND generated_title IS NULL
           AND NOT EXISTS(SELECT 1 FROM session_management
                          WHERE session=? AND (deleted_at IS NOT NULL OR title IS NOT NULL))",
        (title, session, session),
    )? == 1)
}

pub fn set_workspace_pref(db: &Connection, key: &str, value: &str) -> Result<()> {
    validate_workspace_pref(key, value)?;
    db.execute(
        "INSERT INTO workspace_prefs(key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

#[cfg(test)]
#[test]
fn busy_submit_behavior_defaults_validates_and_survives_reopening() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let key = "busySubmitBehavior";
    let db = open(dir.path())?;
    assert_eq!(list_sessions(&db, dir.path())?[key], "queue");
    set_workspace_pref(&db, key, "steer")?;
    assert!(set_workspace_pref(&db, key, "send").is_err());
    drop(db);

    let db = open(dir.path())?;
    assert_eq!(list_sessions(&db, dir.path())?[key], "steer");
    set_workspace_pref(&db, key, "queue")?;
    assert_eq!(list_sessions(&db, dir.path())?[key], "queue");
    db.execute(
        "UPDATE workspace_prefs SET value = 'invalid' WHERE key = ?",
        [key],
    )?;
    assert_eq!(list_sessions(&db, dir.path())?[key], "queue");
    Ok(())
}

pub fn read_session_draft(
    db: &Connection,
    session_id: &str,
    since_version: Option<&str>,
) -> Result<Value> {
    let stored: Option<(String, String, String, String, String)> = db
        .query_row(
            "SELECT text, text_id, references_json, version, skills_json FROM session_drafts WHERE session_id = ?",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    let Some((text, text_id, refs_raw, version, skill_raw)) = stored else {
        if since_version.is_some_and(|v| v.is_empty()) {
            return Ok(Value::Null);
        }
        return Ok(json!({
            "text": "",
            "textId": "initial",
            "references": [],
            "images": [],
            "version": ""
        }));
    };
    if since_version.is_some_and(|v| v == version) {
        return Ok(Value::Null);
    }
    let references: Value = serde_json::from_str(&refs_raw).unwrap_or_else(|_| json!([]));
    let skills: Vec<Value> = serde_json::from_str(&skill_raw).unwrap_or_default();
    let mut draft = json!({
        "text": text,
        "textId": text_id,
        "references": references,
        "images": crate::session_images::draft_images(db, session_id)?,
        "version": version
    });
    if !skills.is_empty() {
        draft["skills"] = json!(skills);
    }
    Ok(draft)
}

pub fn save_session_draft(
    db: &Connection,
    session_id: &str,
    text: &str,
    text_id: &str,
    references: &Value,
    version: &str,
    skills: &[Value],
) -> Result<()> {
    let now = store::now_ms();
    db.execute(
        "INSERT INTO session_drafts(session_id, text, text_id, references_json, version, updated_at, skills_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
            text = excluded.text,
            text_id = excluded.text_id,
            references_json = excluded.references_json,
            version = excluded.version,
            updated_at = excluded.updated_at,
            skills_json = excluded.skills_json",
        params![
            session_id,
            text,
            text_id,
            serde_json::to_string(references)?,
            version,
            now,
            serde_json::to_string(skills)?,
        ],
    )?;
    Ok(())
}

pub fn save_pending_submission(
    db: &Connection,
    session_id: &str,
    run_id: &str,
    text: &str,
    text_id: &str,
    references: &Value,
) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO pending_submissions(run_id, session_id, text, text_id, references_json)
         VALUES (?, ?, ?, ?, ?)",
        params![
            run_id,
            session_id,
            text,
            text_id,
            serde_json::to_string(references)?,
        ],
    )?;
    Ok(())
}

pub fn consume_pending_submission(
    db: &mut Connection,
    session_id: &str,
    run_id: &str,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = pending_submission(&tx, session_id, run_id)?;
    delete_pending_submission(&tx, session_id, run_id)?;
    tx.commit()?;
    Ok(result)
}

pub fn pending_submission(db: &Connection, session_id: &str, run_id: &str) -> Result<Value> {
    let row: Option<(String, String, String)> = db
        .query_row(
            "SELECT text, text_id, references_json FROM pending_submissions WHERE run_id = ? AND session_id = ?",
            params![run_id, session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let result = match row {
        Some((text, text_id, refs_raw)) => {
            let references: Value = serde_json::from_str(&refs_raw).unwrap_or_else(|_| json!([]));
            json!({
                "text": text,
                "textId": text_id,
                "references": references,
            })
        }
        None => Value::Null,
    };
    Ok(result)
}

pub fn delete_pending_submission(db: &Connection, session_id: &str, run_id: &str) -> Result<()> {
    db.execute(
        "DELETE FROM pending_submissions WHERE run_id = ? AND session_id = ?",
        params![run_id, session_id],
    )?;
    Ok(())
}

pub fn read_doc_review_state(db: &Connection, session_id: &str, doc_id: &str) -> Result<Value> {
    type Row = (
        i64,
        Option<i64>,
        String,
        Option<i64>,
        String,
        String,
        Option<String>,
        Option<String>,
    );
    let stored: Option<Row> = db
        .query_row(
            "SELECT review_format, review_head, review_accepted_json, previewed_proposal,
                    feedback_previews_json, field_drafts_json, panel_state, position_json
             FROM doc_review_state WHERE session_id = ? AND doc_id = ?",
            params![session_id, doc_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ))
            },
        )
        .optional()?;
    let Some((format, head, accepted_raw, previewed, feedback_raw, drafts_raw, panel, position)) =
        stored
    else {
        return Ok(json!({
            "docId": doc_id,
            "reviewFormat": 2,
            "reviewHead": null,
            "reviewAccepted": [],
            "previewedProposal": null,
            "feedbackPreviews": [],
            "fieldDrafts": {},
            "panelState": null,
        }));
    };
    Ok(json!({
        "docId": doc_id,
        "reviewFormat": format,
        "reviewHead": head,
        "reviewAccepted": serde_json::from_str::<Value>(&accepted_raw).unwrap_or_else(|_| json!([])),
        "previewedProposal": previewed,
        "feedbackPreviews": serde_json::from_str::<Value>(&feedback_raw).unwrap_or_else(|_| json!([])),
        "fieldDrafts": serde_json::from_str::<Value>(&drafts_raw).unwrap_or_else(|_| json!({})),
        "panelState": panel,
        "position": position.and_then(|value| serde_json::from_str::<Value>(&value).ok()),
    }))
}

pub fn save_doc_review_state(
    db: &mut Connection,
    session_id: &str,
    doc_id: &str,
    patch: &Value,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut current = read_doc_review_state(&tx, session_id, doc_id)?;
    if let Some(obj) = patch.as_object() {
        for (key, value) in obj {
            match key.as_str() {
                "reviewFormat" | "reviewHead" | "reviewAccepted" | "previewedProposal"
                | "feedbackPreviews" | "fieldDrafts" | "panelState" | "position" => {
                    current[key] = value.clone();
                }
                _ => {}
            }
        }
    }
    let now = store::now_ms();
    tx.execute(
        "INSERT INTO doc_review_state(
            session_id, doc_id, review_format, review_head, review_accepted_json,
            previewed_proposal, feedback_previews_json, field_drafts_json, panel_state, position_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, doc_id) DO UPDATE SET
            review_format = excluded.review_format,
            review_head = excluded.review_head,
            review_accepted_json = excluded.review_accepted_json,
            previewed_proposal = excluded.previewed_proposal,
            feedback_previews_json = excluded.feedback_previews_json,
            field_drafts_json = excluded.field_drafts_json,
            panel_state = excluded.panel_state,
            position_json = excluded.position_json,
            updated_at = excluded.updated_at",
        params![
            session_id,
            doc_id,
            current["reviewFormat"].as_i64().unwrap_or(2),
            current["reviewHead"].as_i64(),
            serde_json::to_string(&current["reviewAccepted"])?,
            current["previewedProposal"].as_i64(),
            serde_json::to_string(&current["feedbackPreviews"])?,
            serde_json::to_string(&current["fieldDrafts"])?,
            current["panelState"].as_str(),
            current["position"].as_object().map(serde_json::to_string).transpose()?,
            now,
        ],
    )?;
    tx.commit()?;
    Ok(current)
}

const AGENT_SETTING_FIELDS: [&str; 3] = ["model", "effort", "permissionMode"];

fn normalized_setting<'a>(field: &str, value: Option<&'a str>) -> Option<&'a str> {
    value.filter(|value| match field {
        "model" => !is_native_default_model(value),
        "effort" => !is_native_default_effort(value),
        _ => true,
    })
}

fn settings_scope<'a>(
    db: &Connection,
    session: &str,
    binding: Option<&'a FolderBinding>,
) -> Result<(&'a str, &'a str)> {
    match binding {
        Some(binding) => {
            require_binding(db, session, binding)?;
            Ok((&binding.folder, &binding.identity))
        }
        None => Ok(("", "")),
    }
}

pub fn read_agent_settings<'a>(
    db: &Connection,
    session: &str,
    binding: impl Into<Option<&'a FolderBinding>>,
    harness: &str,
) -> Result<Value> {
    read_agent_setting_overrides(db, session, binding.into(), harness).map(|mut settings| {
        if let Some(fields) = settings.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
        }
        settings
    })
}

/// Keep explicit clears distinct from fields that have never been selected.
pub fn read_agent_setting_overrides(
    db: &Connection,
    session: &str,
    binding: Option<&FolderBinding>,
    harness: &str,
) -> Result<Value> {
    let (folder, identity) = settings_scope(db, session, binding)?;
    let mut stmt = db.prepare(
        "SELECT field, value FROM session_agent_settings
         WHERE session=?1 AND harness=?2
           AND ((folder='' AND identity='') OR (folder=?3 AND identity=?4))
         ORDER BY folder <> ''",
    )?;
    let rows = stmt.query_map(params![session, harness, folder, identity], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    let mut settings = serde_json::Map::new();
    for row in rows {
        let (field, value) = row?;
        let value = normalized_setting(&field, value.as_deref());
        settings.insert(field, json!(value));
    }
    Ok(Value::Object(settings))
}

pub fn set_agent_setting(
    db: &mut Connection,
    session: &str,
    binding: Option<&FolderBinding>,
    harness: &str,
    field: &str,
    value: Option<&str>,
) -> Result<()> {
    ensure!(
        AGENT_SETTING_FIELDS.contains(&field),
        "Invalid agent setting."
    );
    let kind = ProviderKind::try_from(harness).map_err(anyhow::Error::msg)?;
    let value = normalized_setting(field, value);
    crate::provider::Provider::new(kind, PathBuf::new(), None, json!({(field):value}))
        .map_err(anyhow::Error::msg)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (folder, identity) = settings_scope(&tx, session, binding)?;
    tx.execute(
        "INSERT INTO session_agent_settings(session, folder, identity, harness, field, value)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session, folder, identity, harness, field)
         DO UPDATE SET value=excluded.value",
        params![session, folder, identity, harness, field, value],
    )?;
    if matches!(kind, ProviderKind::Codex | ProviderKind::Claude) {
        let key = match field {
            "model" => Some(format!("lastModel:{harness}")),
            "effort" => Some(format!("lastEffort:{harness}")),
            _ => None,
        };
        if let Some(key) = key {
            set_workspace_pref(&tx, &key, value.unwrap_or_default())?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn migrate_client_state(db: &mut Connection, payload: &Value) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = store::now_ms();
    let mut imported_sessions = 0usize;
    let mut imported_drafts = 0usize;

    if let Some(sessions) = payload["sessions"].as_array() {
        let mut order: i64 = tx.query_row(
            "SELECT coalesce(min(sort_order), 0) - ? FROM session_catalog",
            [sessions.len() as i64 + 1],
            |r| r.get(0),
        )?;
        for entry in sessions {
            let Some(id) = entry["id"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let title = entry["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("New session");
            let folder = entry["folder"].as_str();
            let harness = entry["harness"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("codex");
            let upstream = entry["upstreamId"].as_str();
            let external = entry["external"].as_bool().unwrap_or(false);
            let started = entry["started"].as_bool().unwrap_or(false);
            let native_chat = entry["nativeChat"].as_bool().unwrap_or(false);
            let repo_doc = entry["repoDocument"].as_bool().unwrap_or(false);
            let active_doc = active_doc_id(&tx, id)?;
            let changed = tx.execute(
                "INSERT OR IGNORE INTO session_catalog(
                    session, title, folder, harness, upstream_id, external, started, native_chat, repo_document, active_doc_id, created_at, updated_at, sort_order
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    title,
                    folder,
                    harness,
                    upstream,
                    i64::from(external),
                    i64::from(started),
                    i64::from(native_chat),
                    i64::from(repo_doc),
                    active_doc,
                    now,
                    now,
                    order,
                ],
            )?;
            if changed == 1 {
                imported_sessions += 1;
            }
            order += 1;
            // The dedicated draft includes the latest text and queued references.
            if payload["drafts"].get(id).is_some_and(Value::is_object) {
                continue;
            }
            if let Some(text) = entry["draft"].as_str().filter(|t| !t.is_empty()) {
                let refs = legacy_client_references(&tx, id, entry.get("references"))?;
                let changed = tx.execute(
                    "INSERT OR IGNORE INTO session_drafts(session_id, text, text_id, references_json, version, updated_at)
                     VALUES (?, ?, 'legacy', ?, 'migrated-catalog', ?)",
                    params![id, text, serde_json::to_string(&refs)?, now],
                )?;
                if changed == 1 {
                    imported_drafts += 1;
                }
            }
        }
    }

    if let Some(settings) = payload["agentSettings"].as_array() {
        for entry in settings {
            let (Some(session), Some(folder), Some(identity), Some(harness)) = (
                entry["sessionId"].as_str(),
                entry["folder"].as_str(),
                entry["identity"].as_str(),
                entry["harness"].as_str(),
            ) else {
                continue;
            };
            if crate::workspace::ensure_id(session).is_err() {
                continue;
            }
            for field in AGENT_SETTING_FIELDS {
                if let Some(value) = normalized_setting(field, entry["settings"][field].as_str())
                    .filter(|s| !s.is_empty())
                {
                    tx.execute(
                        "INSERT OR IGNORE INTO session_agent_settings(session, folder, identity, harness, field, value)
                         SELECT ?, ?, ?, ?, ?, ?
                         WHERE NOT EXISTS(SELECT 1 FROM session_management WHERE session=? AND deleted_at IS NOT NULL)",
                        params![session, folder, identity, harness, field, value, session],
                    )?;
                }
            }
        }
    }

    if let Some(drafts) = payload["drafts"].as_object() {
        for (session_id, draft) in drafts {
            let text = draft["text"].as_str().unwrap_or("");
            let text_id = draft["textId"].as_str().unwrap_or("legacy");
            let refs = legacy_client_references(&tx, session_id, draft.get("references"))?;
            let version = draft["version"].as_str().unwrap_or("migrated");
            let changed = tx.execute(
                "INSERT OR IGNORE INTO session_drafts(session_id, text, text_id, references_json, version, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    session_id,
                    text,
                    text_id,
                    serde_json::to_string(&refs)?,
                    version,
                    now,
                ],
            )?;
            if changed == 1 {
                imported_drafts += 1;
            }
        }
    }

    if let Some(submissions) = payload["pendingSubmissions"].as_array() {
        for sub in submissions {
            let (Some(session_id), Some(run_id)) =
                (sub["sessionId"].as_str(), sub["runId"].as_str())
            else {
                continue;
            };
            let text = sub["text"].as_str().unwrap_or("");
            let text_id = sub["textId"].as_str().unwrap_or("");
            let refs = legacy_client_references(&tx, session_id, sub.get("references"))?;
            tx.execute(
                "INSERT OR IGNORE INTO pending_submissions(run_id, session_id, text, text_id, references_json)
                 VALUES (?, ?, ?, ?, ?)",
                params![run_id, session_id, text, text_id, serde_json::to_string(&refs)?],
            )?;
        }
    }

    if let Some(reviews) = payload["docReviewStates"].as_array() {
        for item in reviews {
            let Some(session_id) = item["sessionId"].as_str() else {
                continue;
            };
            let legacy_artifact = legacy_session_artifact(&tx, session_id)?;
            let doc_id = item["docId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    legacy_artifact
                        .as_ref()
                        .map(|artifact| artifact.doc_id.clone())
                })
                .or(active_doc_id(&tx, session_id)?)
                .unwrap_or_else(|| store::DEFAULT_DOC.to_owned());
            let mut current = read_doc_review_state(&tx, session_id, &doc_id)?;
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM doc_review_state WHERE session_id = ? AND doc_id = ?)",
                params![session_id, &doc_id],
                |r| r.get(0),
            )?;
            if exists {
                continue;
            }
            if item["reviewFormat"].as_i64() == Some(2) {
                current["reviewFormat"] = json!(2);
                current["reviewHead"] = item["reviewHead"].clone();
                if item["reviewAccepted"].is_array() {
                    current["reviewAccepted"] = item["reviewAccepted"].clone();
                }
            }
            if item["previewedProposal"].is_i64() {
                current["previewedProposal"] = item["previewedProposal"].clone();
            }
            if item["feedbackPreviews"].is_array() {
                current["feedbackPreviews"] = item["feedbackPreviews"].clone();
            }
            if item["fieldDrafts"].is_object() {
                current["fieldDrafts"] = item["fieldDrafts"].clone();
            }
            if let Some(panel) = item["panelState"].as_str() {
                current["panelState"] = json!(panel);
            }
            if let Some(artifact) = legacy_artifact.filter(|artifact| artifact.doc_id == doc_id) {
                // Version numbers remain local to each recovered document.
                remap_legacy_review_proposals(&mut current, &artifact.proposal_ids);
            }
            tx.execute(
                "INSERT OR IGNORE INTO doc_review_state(
                    session_id, doc_id, review_format, review_head, review_accepted_json,
                    previewed_proposal, feedback_previews_json, field_drafts_json, panel_state, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    session_id,
                    &doc_id,
                    current["reviewFormat"].as_i64().unwrap_or(2),
                    current["reviewHead"].as_i64(),
                    serde_json::to_string(&current["reviewAccepted"])?,
                    current["previewedProposal"].as_i64(),
                    serde_json::to_string(&current["feedbackPreviews"])?,
                    serde_json::to_string(&current["fieldDrafts"])?,
                    current["panelState"].as_str(),
                    now,
                ],
            )?;
        }
    }

    if let Some(prefs) = payload["prefs"].as_object() {
        for (key, value) in prefs {
            let Some(value) = value.as_str() else {
                continue;
            };
            if validate_workspace_pref(key, value).is_ok() {
                tx.execute(
                    "INSERT OR IGNORE INTO workspace_prefs(key, value) VALUES (?, ?)",
                    params![key, value],
                )?;
            }
        }
    }

    tx.commit()?;
    Ok(json!({
        "importedSessions": imported_sessions,
        "importedDrafts": imported_drafts,
    }))
}

pub fn lock(root: &Path, session: &str) -> Result<Option<File>> {
    let folder = root.join("turn-locks");
    std::fs::create_dir_all(&folder)?;
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(folder.join(session))?;
    // Each run holds the lock through process teardown and its final commit.
    // Reopening a chat must observe a live owner's state even in another host.
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

// A tool can outlive its harness or a crashed host. Only the worker for this exact
// run holds this lock. A subsequent turn in the same chat gets a different file.
pub struct ToolLease {
    path: PathBuf,
    _owner: File,
}

impl ToolLease {
    fn path(root: &Path, run: &str) -> PathBuf {
        root.join("turn-locks").join(format!("{run}.tools"))
    }

    pub fn acquire(root: &Path, run: &str) -> Result<Self> {
        let path = Self::path(root, run);
        let owner = File::create_new(&path)?;
        owner.try_lock()?;
        Ok(Self {
            path,
            _owner: owner,
        })
    }

    pub fn check(root: &Path, run: &str) -> Result<()> {
        let closed = "This workspace turn has ended. Its document tools are closed.";
        let file = File::open(Self::path(root, run)).context(closed)?;
        match file.try_lock_shared() {
            Err(TryLockError::WouldBlock) => Ok(()),
            Ok(()) => anyhow::bail!(closed),
            Err(TryLockError::Error(error)) => Err(error.into()),
        }
    }
}

impl Drop for ToolLease {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

pub fn acknowledge_completion(db: &Connection, session: &str, id: i64) -> Result<bool> {
    Ok(db.execute(
        "DELETE FROM unread_completions WHERE session=? AND id=?",
        (session, id),
    )? == 1)
}

pub fn chat_revision(db: &Connection, session: &str) -> Result<i64> {
    Ok(db.query_row(
        "SELECT coalesce(h.revision, CASE WHEN c.session IS NULL THEN 0 ELSE 1 END)
         FROM (SELECT ? AS session) LEFT JOIN chat_records c USING (session)
         LEFT JOIN chat_heads h USING (session)",
        [session],
        |row| row.get(0),
    )?)
}

fn load_chat(db: &Connection, session: &str, data: &str, per_item: bool) -> Result<Value> {
    let mut chat: Value = serde_json::from_str(data)?;
    if per_item {
        ensure!(chat.is_object(), "The saved chat is invalid.");
        let mut stmt =
            db.prepare_cached("SELECT data FROM chat_items WHERE session=? ORDER BY position")?;
        let mut rows = stmt.query([session])?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            items.push(serde_json::from_str(row.get_ref(0)?.as_str()?)?);
        }
        chat["items"] = Value::Array(items);
    }
    Ok(chat)
}

pub fn read_chat_data(db: &Connection, session: &str) -> Result<Option<String>> {
    let mut stmt = db.prepare_cached(
        "SELECT c.data, l.session IS NOT NULL
         FROM chat_records c LEFT JOIN chat_item_layouts l USING (session)
         WHERE c.session=?",
    )?;
    let mut rows = stmt.query([session])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let data = row.get_ref(0)?.as_str()?;
    Ok(Some(if row.get(1)? {
        serde_json::to_string(&load_chat(db, session, data, true)?)?
    } else {
        data.to_owned()
    }))
}

pub fn save_chat(
    tx: &Transaction<'_>,
    session: &str,
    previous: &Value,
    chat: &Value,
) -> Result<()> {
    let per_item: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_item_layouts WHERE session=?)",
        [session],
        |row| row.get(0),
    )?;
    let fields = chat.as_object().context("The chat is invalid.")?;
    let prior_fields = previous.as_object();
    if !per_item
        || prior_fields.is_none_or(|prior_fields| {
            fields.len() != prior_fields.len()
                || fields
                    .iter()
                    .any(|(key, value)| key != "items" && prior_fields.get(key) != Some(value))
        })
    {
        let metadata: BTreeMap<_, _> = fields.iter().filter(|(key, _)| *key != "items").collect();
        tx.execute(
            "INSERT INTO chat_records VALUES (?,?) ON CONFLICT(session) DO UPDATE SET data=excluded.data",
            params![session, serde_json::to_string(&metadata)?],
        )?;
    }
    if !per_item {
        tx.execute("INSERT INTO chat_item_layouts VALUES (?)", [session])?;
    }

    // The existing input is a generic full snapshot. Compare its positions
    // here so imports with duplicate or missing item IDs still round-trip.
    let prior_items = previous["items"]
        .as_array()
        .filter(|_| per_item)
        .map_or(&[][..], Vec::as_slice);
    let items = chat["items"]
        .as_array()
        .context("The chat items are invalid.")?;
    let mut upsert = tx.prepare_cached(
        "INSERT INTO chat_items(session, position, data) VALUES (?,?,?)
         ON CONFLICT(session, position) DO UPDATE SET data=excluded.data",
    )?;
    for (position, item) in items.iter().enumerate() {
        if prior_items.get(position) != Some(item) {
            upsert.execute(params![
                session,
                position as i64,
                serde_json::to_string(item)?
            ])?;
        }
    }
    if items.len() < prior_items.len() {
        tx.execute(
            "DELETE FROM chat_items WHERE session=? AND position>=?",
            params![session, items.len() as i64],
        )?;
    }
    Ok(())
}

pub fn read(db: &Connection, session: &str) -> Result<Snapshot> {
    let mut stmt = db.prepare_cached(
        "SELECT coalesce(h.revision, CASE WHEN c.data IS NULL THEN 0 ELSE 1 END),
                c.data, r.progress, coalesce(r.delivery, 0), n.session IS NOT NULL,
                u.id, u.run, l.session IS NOT NULL
         FROM (SELECT ? AS session) s
         LEFT JOIN chat_records c USING (session)
         LEFT JOIN chat_item_layouts l USING (session)
         LEFT JOIN chat_heads h USING (session)
         LEFT JOIN native_handoffs n USING (session)
         LEFT JOIN unread_completions u USING (session)
         LEFT JOIN turn_runs r ON r.run = h.run",
    )?;
    // Keep the head query active while reading the item rows so both queries
    // see the same SQLite snapshot, including in autocommit mode.
    let mut rows = stmt.query([session])?;
    let row = rows
        .next()?
        .context("The chat head query returned no row.")?;
    let mut chat = match row.get_ref(1)? {
        rusqlite::types::ValueRef::Null => json!({"remote":null,"commands":[],"items":[]}),
        data => load_chat(db, session, data.as_str()?, row.get(7)?)?,
    };
    ensure!(chat.is_object(), "The saved chat is invalid.");
    if !chat["items"].is_array() {
        chat["items"] = empty_list();
    }
    let progress: Option<Progress<Turn>> = match row.get_ref(2)? {
        rusqlite::types::ValueRef::Null => None,
        progress => Some(serde_json::from_str(progress.as_str()?)?),
    };
    let (turn, stream_cursor) = match progress {
        Some(progress) => (Some(progress.turn), progress.stream_cursor),
        None => (None, None),
    };
    let pending_steer = turn.as_ref().and_then(|turn| turn.pending_steer.clone());
    let unread_completion = row
        .get::<_, Option<i64>>(5)?
        .map(|id| -> rusqlite::Result<_> {
            Ok(Completion {
                id,
                run_id: row.get(6)?,
            })
        })
        .transpose()?;
    Ok(Snapshot {
        revision: row.get(0)?,
        chat,
        turn,
        unread_completion,
        stream_cursor,
        pending_steer,
        native_handoff: row.get(4)?,
        delivery: row.get(3)?,
    })
}

pub fn chat_head(db: &Connection, session: &str) -> Result<(i64, Option<String>)> {
    Ok(db.query_row(
        "SELECT coalesce(h.revision, CASE WHEN c.session IS NULL THEN 0 ELSE 1 END),
                    json_extract(r.progress, '$.state')
             FROM (SELECT ? AS session) s
             LEFT JOIN chat_records c USING (session)
             LEFT JOIN chat_heads h USING (session)
             LEFT JOIN turn_runs r ON r.run = h.run",
        [session],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

pub fn snapshot(
    db: &mut Connection,
    root: &Path,
    session: &str,
    since: Option<i64>,
) -> Result<(Option<Snapshot>, bool)> {
    if let Some(since) = since {
        // Check the head without loading the transcript while a client waits for updates.
        let (revision, state) = chat_head(db, session)?;
        if revision == since {
            if !matches!(
                state.as_deref(),
                Some("starting" | "running" | "awaiting_input")
            ) {
                return Ok((None, false));
            }
            let Some(_claim) = lock(root, session)? else {
                return Ok((None, false));
            };
            let recovered = recover_locked(db, root, session)?;
            let changed = recovered.revision != since;
            return Ok((changed.then_some(recovered), changed));
        }
    }
    let (snapshot, recovered) = recover_progress(db, root, session)?;
    Ok((
        (since != Some(snapshot.revision)).then_some(snapshot),
        recovered,
    ))
}

pub fn recover(db: &mut Connection, root: &Path, session: &str) -> Result<Snapshot> {
    Ok(recover_progress(db, root, session)?.0)
}

fn recover_progress(db: &mut Connection, root: &Path, session: &str) -> Result<(Snapshot, bool)> {
    let snapshot = read(db, session)?;
    if !snapshot.active() {
        return Ok((snapshot, false));
    }
    let Some(_claim) = lock(root, session)? else {
        return Ok((snapshot, false));
    };
    let recovered = recover_locked(db, root, session)?;
    let changed = recovered.revision != snapshot.revision;
    Ok((recovered, changed))
}

pub fn recover_locked(db: &mut Connection, root: &Path, session: &str) -> Result<Snapshot> {
    let mut snapshot = read(db, session)?;
    if snapshot.active() {
        if let Some(turn) = &snapshot.turn {
            let _ = std::fs::remove_file(ToolLease::path(root, &turn.run_id));
        }
        let previous = snapshot.clone();
        snapshot.lost("The workspace closed before the agent finished.".into());
        snapshot.stream_cursor = None;
        update(db, session, &previous, &mut snapshot)?;
    }
    Ok(snapshot)
}

pub fn acknowledge_uncertain(db: &mut Connection, session: &str, run: &str) -> Result<Snapshot> {
    let previous = read(db, session)?;
    let mut snapshot = previous.clone();
    let turn = snapshot
        .turn
        .as_mut()
        .filter(|turn| turn.run_id == run && turn.state == Status::Uncertain)
        .context("This uncertain delivery is no longer current. Refresh the chat.")?;
    turn.uncertain_acknowledged = true;
    snapshot.stream_cursor = None;
    update(db, session, &previous, &mut snapshot)?;
    Ok(snapshot)
}

pub fn import(
    db: &mut Connection,
    session: &str,
    data: &str,
    expected_revision: Option<i64>,
) -> Result<Snapshot> {
    let chat: Value = serde_json::from_str(data)?;
    ensure!(
        chat.is_object() && chat["items"].is_array(),
        "Invalid chat import."
    );
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current = read(&tx, session)?;
    if current.revision != 0 {
        ensure!(
            current.chat == chat,
            "This chat already has saved conversation state."
        );
        return Ok(current);
    }
    ensure!(
        expected_revision.is_none_or(|revision| revision == current.revision),
        "The chat changed. Refresh it before importing."
    );
    save_chat(&tx, session, &current.chat, &chat)?;
    sync_chat_comments(&tx, session, &chat)?;
    tx.commit()?;
    read(db, session)
}

/// A repository document can select its provider up to the first native conversation.
pub fn set_document_harness(
    db: &mut Connection,
    session: &str,
    harness: &str,
    expected_revision: i64,
    binding: &FolderBinding,
) -> Result<Snapshot> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    require_binding(&tx, session, binding)?;
    let current = read(&tx, session)?;
    ensure!(
        current.revision == expected_revision,
        "The chat changed. Refresh before choosing an agent."
    );
    ensure!(
        !current.active()
            && current.chat["documentOnly"] == true
            && current.chat["remote"].is_null(),
        "This document already has an agent conversation."
    );
    tx.execute(
        "UPDATE chat_records SET data=json_remove(json_set(data, '$.harness', ?), '$.settings') WHERE session=?",
        (harness, session),
    )?;
    tx.execute(
        "UPDATE session_catalog SET harness = ?, updated_at = ? WHERE session = ?",
        params![harness, store::now_ms(), session],
    )?;
    tx.execute(
        "INSERT INTO chat_heads(session, revision) VALUES (?,?) ON CONFLICT(session) DO UPDATE SET revision=excluded.revision",
        (session, current.revision + 1),
    )?;
    let updated = read(&tx, session)?;
    tx.commit()?;
    Ok(updated)
}

pub fn duplicate(db: &Connection, session: &str, submission: &Submission) -> Result<bool> {
    let existing: Option<(String, String)> = db
        .query_row(
            "SELECT session, intent FROM turn_runs WHERE run=?",
            [&submission.run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((owner, raw)) = existing else {
        return Ok(false);
    };
    let original: Value = serde_json::from_str(&raw)?;
    ensure!(
        owner == session && original["submission"] == serde_json::to_value(submission)?,
        "This turn ID has already been used."
    );
    Ok(true)
}

pub fn claim(
    db: &mut Connection,
    session: &str,
    intent: &Intent<'_>,
    followup: Option<&crate::session_followup::Claim<'_>>,
    stream_cursor: Option<Cursor>,
) -> Result<(Snapshot, Vec<Op>)> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut current = read(&tx, session)?;
    ensure!(!current.active(), "Another turn is active in this chat.");
    ensure!(
        current
            .turn
            .as_ref()
            .is_none_or(|turn| { turn.state != Status::Uncertain || turn.uncertain_acknowledged }),
        "Review the uncertain delivery before sending another message."
    );
    ensure!(
        current.revision == intent.submission.expected_revision,
        "The chat changed. Refresh it before sending."
    );
    let registered: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT b.folder, f.identity FROM bindings b
             LEFT JOIN folder_identities f USING (session)
             WHERE b.session = ?",
            [session],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    ensure!(
        registered.is_some_and(|(path, identity)| {
            path == intent.submission.binding.folder
                && Path::new(&path) == intent.folder
                && identity.as_deref() == Some(intent.submission.binding.identity.as_str())
                && identity.as_deref() == Some(intent.folder_identity)
        }),
        "{CHANGED_FOLDER}"
    );
    let mut ops = Vec::new();
    if current.turn.is_none() {
        // Earlier app versions could save live activity without a durable turn to recover.
        let previous = current.chat.clone();
        for item in current.chat["items"].as_array_mut().expect("chat items") {
            if close_activity(item, "Interrupted") {
                ops.push(Op::upsert(item.clone()));
            }
        }
        if !ops.is_empty() {
            save_chat(&tx, session, &previous, &current.chat)?;
        }
    }
    let pinned = active_doc_id(&tx, session)?;
    let mut user_item = intent.submission.user_item.clone();
    prepare_comment_followups(
        &tx,
        &mut user_item,
        &intent.submission.binding,
        pinned.as_deref(),
    )?;
    crate::session_images::require_available(&tx, session, &user_item)?;
    if let Some(followup) = followup {
        followup.record(&tx, session)?;
    }
    let run = &intent.submission.run_id;
    let turn = Turn {
        run_id: run.clone(),
        state: Status::Starting,
        accepted: false,
        uncertain_acknowledged: false,
        requests: Vec::new(),
        user_item,
        steered_items: Vec::new(),
        pending_steer: None,
        last_steer_error: None,
        steered_stop: false,
        error: None,
        settings: None,
        requested_settings: intent.submission.settings.clone(),
        model_retry: None,
        provisional_identity: None,
    };
    let mut stored_intent = serde_json::to_value(intent)?;
    stored_intent["documentId"] = json!(pinned);
    tx.execute(
        "INSERT INTO turn_runs VALUES (?,?,?,?,0)",
        params![
            run,
            session,
            stored_intent.to_string(),
            serde_json::to_string(&Progress {
                turn: &turn,
                stream_cursor: stream_cursor.clone()
            })?
        ],
    )
    .context("Could not claim this turn ID.")?;
    let revision = current.revision + 1;
    tx.execute(
        "INSERT INTO chat_heads VALUES (?,?,?) ON CONFLICT(session)
         DO UPDATE SET revision=excluded.revision, run=excluded.run",
        params![session, revision, run],
    )?;
    tx.commit()?;
    current.revision = revision;
    current.turn = Some(turn);
    current.stream_cursor = stream_cursor;
    current.pending_steer = None;
    current.delivery = false;
    Ok((current, ops))
}

pub fn prepare_comment_followups(
    db: &Connection,
    user_item: &mut Value,
    binding: &FolderBinding,
    pinned: Option<&str>,
) -> Result<()> {
    let Some(references) = user_item
        .get_mut("references")
        .and_then(Value::as_array_mut)
    else {
        return Ok(());
    };
    let followups = references
        .iter_mut()
        .filter(|reference| reference.get("replyToCommentId").is_some());
    let mut after_reply_id = None;
    for reference in followups {
        let followup = store::CommentFollowup::from_reference(reference).context(
            "Supply a document, original comment ID, and a nonempty follow-up of up to 4000 bytes.",
        )?;
        ensure!(
            store::document_meta(db, followup.doc_id)?.is_some_and(|doc| {
                doc.repo_path == binding.folder
                    || (doc.repo_path.is_empty() && Some(followup.doc_id) == pinned)
            }),
            "The original comment is unavailable in this workspace. Review the draft before sending."
        );
        let version = followup.version(db)?
            .context("The original comment is unavailable in this workspace. Review the draft before sending.")?;
        // Reserve its position relative to visible replies before the provider
        // can post an answer, even if acceptance arrives after the tool call.
        let after = match after_reply_id {
            Some(after) => after,
            None => db.query_row(
                "SELECT coalesce(max(id), 0) FROM doc_comment_replies",
                [],
                |row| row.get::<_, i64>(0),
            )?,
        };
        after_reply_id = Some(after);
        reference["commentFollowup"] = json!({"version":version,"afterReplyId":after});
    }
    Ok(())
}

pub fn update(
    db: &mut Connection,
    session: &str,
    previous: &Snapshot,
    snapshot: &mut Snapshot,
) -> Result<()> {
    if previous == snapshot {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    update_in(&tx, session, previous, snapshot)?;
    tx.commit()?;
    Ok(())
}

pub fn update_in(
    tx: &rusqlite::Transaction<'_>,
    session: &str,
    previous: &Snapshot,
    snapshot: &mut Snapshot,
) -> Result<()> {
    update_turn(tx, session, previous, snapshot, None, &[])
}

pub fn update_with_output(
    db: &mut Connection,
    session: &str,
    previous: &Snapshot,
    snapshot: &mut Snapshot,
    folder: (&Path, &str),
    outputs: &[(String, crate::output_images::Output)],
) -> Result<()> {
    let completed = snapshot
        .turn
        .as_ref()
        .is_some_and(|turn| turn.state == Status::Completed)
        && previous.active();
    if outputs.is_empty() && !completed {
        return update(db, session, previous, snapshot);
    }
    let mut next = snapshot.clone();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    update_turn(&tx, session, previous, &mut next, Some(folder), outputs)?;
    tx.commit()?;
    *snapshot = next;
    Ok(())
}

// Attach a durable result to this turn, even when the provider stops without
// an answer. Keep full provider output in the original activity.
fn capture_result(db: &Connection, session: &str, snapshot: &mut Snapshot) -> Result<()> {
    let turn = snapshot.turn.as_ref().context("Missing turn")?;
    let prefix = format!("{}:", turn.run_id);
    let items = snapshot.chat["items"]
        .as_array_mut()
        .context("Missing chat items")?;
    let mut later_captures = HashSet::new();
    let mut failed = Vec::new();
    for item in items.iter().rev().filter(|item| {
        item["kind"] == "activity"
            && item["id"]
                .as_str()
                .is_some_and(|id| id.starts_with(&prefix))
            && ((item["title"] == "capture_code_evidence"
                && item["detail"] == "workspace_artifacts")
                || item["title"] == "mcp__workspace_artifacts__capture_code_evidence")
    }) {
        let path = item["capturePath"].as_str();
        match item["state"].as_str() {
            Some("Done") => later_captures.extend(path),
            Some("Declined" | "Failed") => {
                let reason = item["parts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .rev()
                    .find_map(|part| part["text"].as_str())
                    .or_else(|| item["output"].as_str())
                    .map(|text| text.trim().chars().take(241).collect::<String>());
                // The same file can be captured later with a different range.
                // Never infer that the original claim has been verified.
                let later = path.is_some_and(|path| later_captures.contains(path));
                failed.push(json!({"path":path,"reason":reason,"later":later}));
            }
            _ => {}
        }
    }
    if failed.is_empty() {
        return Ok(());
    }
    failed.reverse();
    let document = match turn_doc_id(db, session, &turn.run_id)? {
        Some(id) => !store::can_create_artifact_in(db, &id)?,
        None => false,
    };
    let preview: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM preview_receipts WHERE session=? AND run=?)",
        params![session, turn.run_id],
        |row| row.get(0),
    )?;
    items.push(json!({
        "id":format!("{prefix}capture-result:{}", new_id(db)?),"kind":"notice","turnRunId":turn.run_id,
        "captureFailure":{"calls":failed,"document":document,"preview":preview}
    }));
    crate::session_followup::pause(
        db,
        session,
        "A source capture failed. Review your queued messages before resuming.",
    )?;
    Ok(())
}

fn update_turn(
    tx: &rusqlite::Transaction<'_>,
    session: &str,
    previous: &Snapshot,
    snapshot: &mut Snapshot,
    folder: Option<(&Path, &str)>,
    outputs: &[(String, crate::output_images::Output)],
) -> Result<()> {
    let turn = snapshot.turn.as_ref().context("No agent turn to update.")?;
    ensure!(
        tx.execute(
            "UPDATE chat_heads SET revision=revision+1 WHERE session=? AND revision=? AND run=?",
            params![session, previous.revision, turn.run_id],
        )? == 1,
        "The agent turn no longer owns this chat."
    );
    let completed = turn.state == Status::Completed && previous.active();
    if !outputs.is_empty() || (folder.is_some() && completed) {
        let run = turn.run_id.clone();
        crate::output_images::persist(tx, session, &run, folder, snapshot, outputs)?;
        if let Some(folder) = folder.filter(|_| completed) {
            crate::output_images::capture_markdown(tx, session, &run, folder, snapshot)?;
        }
    }
    // Reconcile publications in the same transaction that ends a turn. This
    // also covers a host closing between the MCP write and provider delivery.
    if !snapshot.active() {
        crate::chat_visuals::attach(tx, session, snapshot)?;
        if previous.active() {
            capture_result(tx, session, snapshot)?;
        }
    }
    let turn = snapshot.turn.as_ref().context("No agent turn to update.")?;
    if !turn.state.active() {
        tx.execute(
            "DELETE FROM preview_receipts WHERE session=? AND run=?",
            params![session, turn.run_id],
        )?;
    }
    ensure!(
        tx.execute(
            "UPDATE turn_runs SET progress=?, delivery=? WHERE run=? AND session=?",
            params![
                serde_json::to_string(&Progress {
                    turn,
                    stream_cursor: snapshot.stream_cursor.clone()
                })?,
                snapshot.delivery,
                turn.run_id,
                session
            ],
        )? == 1,
        "The agent turn is unavailable."
    );
    if turn.accepted && !previous.turn.as_ref().is_some_and(|turn| turn.accepted) {
        crate::session_images::set_draft(tx, session, &turn.user_item, false)?;
        tx.execute(
            "DELETE FROM session_followups WHERE session=? AND attempt_run=?",
            params![session, turn.run_id],
        )?;
    }
    let prior = previous.turn.as_ref();
    if prior.is_some_and(|turn| turn.steered_stop) && !turn.steered_stop {
        crate::session_followup::cancel_steer_stop(tx, session, &turn.run_id)?;
    }
    if let Some(reason) = crate::session_followup::failure_reason(turn.state)
        .filter(|_| !turn.steered_stop || turn.state != Status::Interrupted)
    {
        if previous
            .turn
            .as_ref()
            .is_none_or(|prior| prior.state != turn.state)
        {
            crate::session_followup::pause(tx, session, reason)?;
        }
    }
    if previous.chat != snapshot.chat {
        let previous_steer_count = previous
            .turn
            .as_ref()
            .map_or(0, |turn| turn.steered_items.len());
        for item in turn.steered_items.iter().skip(previous_steer_count) {
            if let Some(pending) = previous
                .pending_steer
                .as_ref()
                .filter(|pending| item["id"] == pending.id)
            {
                crate::session_followup::accept_steer(tx, session, pending)?;
            }
            crate::session_images::set_draft(tx, session, item, false)?;
        }
        save_chat(tx, session, &previous.chat, &snapshot.chat)?;
        sync_turn_comments(tx, session, turn, &snapshot.chat)?;
        let title = snapshot.chat["title"].as_str();
        let harness = snapshot.chat["harness"].as_str();
        let remote = snapshot.chat["remote"].as_str();
        let external = snapshot.chat["external"].as_bool();
        let started = turn.accepted
            || snapshot.chat["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|i| i["kind"] == "user"))
            || external.unwrap_or(false);
        let now = store::now_ms();
        let mut fields = json!({ "updated": true });
        if let Some(title) = title.filter(|t| !t.is_empty()) {
            fields["title"] = json!(title);
        }
        if let Some(harness) = harness.filter(|h| !h.is_empty()) {
            fields["harness"] = json!(harness);
        }
        if let Some(remote) = remote.filter(|r| !r.is_empty()) {
            fields["upstreamId"] = json!(remote);
        }
        if let Some(external) = external {
            fields["external"] = json!(external);
        }
        if started {
            fields["started"] = json!(true);
            fields["nativeChat"] = json!(true);
        }
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM session_catalog WHERE session = ?)",
            [session],
            |r| r.get(0),
        )?;
        if exists {
            if let Some(title) = fields.get("title").and_then(Value::as_str) {
                tx.execute(
                    "UPDATE session_catalog SET title = ?, updated_at = ? WHERE session = ?",
                    params![title, now, session],
                )?;
            }
            if let Some(harness) = fields.get("harness").and_then(Value::as_str) {
                tx.execute(
                    "UPDATE session_catalog SET harness = ?, updated_at = ? WHERE session = ?",
                    params![harness, now, session],
                )?;
            }
            if let Some(remote) = fields.get("upstreamId").and_then(Value::as_str) {
                tx.execute(
                    "UPDATE session_catalog SET upstream_id = ?, updated_at = ? WHERE session = ?",
                    params![remote, now, session],
                )?;
            }
            if let Some(external) = fields.get("external").and_then(Value::as_bool) {
                tx.execute(
                    "UPDATE session_catalog SET external = ?, updated_at = ? WHERE session = ?",
                    params![i64::from(external), now, session],
                )?;
            }
            if started {
                tx.execute(
                    "UPDATE session_catalog SET started = 1, native_chat = 1, updated_at = ? WHERE session = ?",
                    params![now, session],
                )?;
            }
        } else if started {
            fields["folder"] = json!(session_folder(tx, session)?);
            upsert_session(tx, session, &fields)?;
        }
    }
    if completed {
        for (_, item) in turn.user_items() {
            link_chat_comment_reply(tx, session, &turn.run_id, item, &snapshot.chat)?;
        }
        // The database assigns the order at commit time, including across workspaces
        // and hosts. Replacing the ID makes a delayed acknowledgement harmless.
        let id = tx.query_row(
            "INSERT INTO unread_completions(session, run) VALUES (?, ?)
             ON CONFLICT(session) DO UPDATE SET id=excluded.id, run=excluded.run
             RETURNING id",
            (session, &turn.run_id),
            |row| row.get(0),
        )?;
        snapshot.unread_completion = Some(Completion {
            id,
            run_id: turn.run_id.clone(),
        });
    }
    snapshot.revision = previous.revision + 1;
    Ok(())
}

/// List all non-empty workspace documents in a repository, along with attached sessions and active status.
pub fn list_workspace_documents(
    db: &Connection,
    session_id: &str,
    repo_path: &str,
) -> Result<Value> {
    let active = active_doc_id(db, session_id)?;
    let attached_set: HashSet<String> = session_doc_ids(db, session_id)?.into_iter().collect();
    let mut stmt = db.prepare(
        "SELECT id, file_path, title, updated_at FROM documents
         WHERE repo_path = ?
         ORDER BY updated_at DESC, rowid DESC",
    )?;
    let rows = stmt.query_map([repo_path], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;
    let mut documents = Vec::new();
    for row in rows {
        let (id, file_path, stored_title, updated_at) = row?;
        let snap = store::snapshot_doc(db, &id, false)?;
        if snap.is_null() {
            continue;
        }
        let title = if !stored_title.trim().is_empty() {
            stored_title
        } else {
            store::display_title_in(db, &id)?
        };
        let version = snap["version"].as_i64().unwrap_or(1);
        let pending_count = snap["pending"].as_array().map_or(0, Vec::len);
        let sessions = attached_sessions(db, &id)?;
        documents.push(json!({
            "id": id,
            "filePath": file_path,
            "title": title,
            "version": version,
            "pendingCount": pending_count,
            "attached": attached_set.contains(&id),
            "active": active.as_deref() == Some(id.as_str()),
            "sessions": sessions,
            "updatedAt": updated_at,
        }));
    }
    Ok(json!({
        "activeDocId": active,
        "documents": documents,
    }))
}
