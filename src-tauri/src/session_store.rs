use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions, TryLockError},
    path::{Path, PathBuf},
    time::Duration,
};

pub const CHANGED_FOLDER: &str =
    "The session folder changed in another window. Refresh the folder before sending.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provisional_identity: Option<ProvisionalIdentity>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct ProvisionalIdentity {
    id: String,
    harness: String,
    external: bool,
}

#[derive(Clone, Serialize, PartialEq)]
pub struct Snapshot {
    pub revision: i64,
    pub chat: Value,
    pub turn: Option<Turn>,
    #[serde(rename = "nativeHandoff", skip_serializing_if = "std::ops::Not::not")]
    pub native_handoff: bool,
    #[serde(skip)]
    pub delivery: bool,
}

impl Snapshot {
    pub fn active(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.state.active())
    }

    pub fn turn_mut(&mut self) -> &mut Turn {
        self.turn.as_mut().expect("claimed turn")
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

    pub fn publish(&mut self, item: Value, append: bool) {
        let Some(id) = item["id"].as_str() else {
            return;
        };
        let items = self.chat["items"].as_array_mut().expect("chat items");
        if let Some(previous) = items.iter_mut().find(|entry| entry["id"] == id) {
            if let (Some(previous), Some(item)) = (previous.as_object_mut(), item.as_object()) {
                let text = append.then(|| {
                    let mut full = previous
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    full.push_str(item.get("text").and_then(Value::as_str).unwrap_or_default());
                    Value::String(full)
                });
                previous.extend(item.clone());
                if let Some(text) = text {
                    previous.insert("text".into(), text);
                }
            }
        } else {
            items.push(item);
        }
    }

    pub fn accept(&mut self, harness: &str, external: bool) {
        if self.turn_mut().accepted {
            return;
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
        items.insert(index, item);
    }

    pub fn lost(&mut self, error: String) {
        let state = if self.delivery && !self.turn_mut().accepted {
            Status::Uncertain
        } else {
            Status::Interrupted
        };
        self.finish(state, Some(error));
    }

    pub fn finish(&mut self, status: Status, error: Option<String>) {
        if status == Status::Uncertain {
            self.promote_identity();
        } else {
            self.turn_mut().provisional_identity = None;
        }
        let turn = self.turn_mut();
        turn.state = status;
        turn.error = error.clone();
        turn.requests.clear();
        let prefix = format!("{}:", turn.run_id);
        let notice = error
            .filter(|_| turn.accepted)
            .map(|text| json!({"id":format!("{prefix}error"),"kind":"notice","text":text}));
        for item in self.chat["items"].as_array_mut().expect("chat items") {
            if item["id"]
                .as_str()
                .is_some_and(|id| id.starts_with(&prefix))
            {
                close_activity(
                    item,
                    if status == Status::Completed {
                        "Ended"
                    } else {
                        "Interrupted"
                    },
                );
            }
        }
        if let Some(item) = notice {
            self.publish(item, false);
        }
    }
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
    if item["kind"] != "activity"
        || !matches!(
            item["state"]
                .as_str()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str(),
            "working" | "running" | "in_progress" | "pending" | "started" | "queued"
        )
    {
        return false;
    }
    item["state"] = json!(state);
    true
}

pub fn open(root: &Path) -> Result<Connection> {
    std::fs::create_dir_all(root)?;
    let db = Connection::open(root.join("session-folders.sqlite"))?;
    db.busy_timeout(Duration::from_secs(3))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS chats(session TEXT PRIMARY KEY, data TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS bindings(session TEXT PRIMARY KEY, folder TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS transcripts(session TEXT PRIMARY KEY, screen TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS artifact_paths(session TEXT,folder TEXT,db TEXT NOT NULL,PRIMARY KEY(session,folder));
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
         );"
    )?;
    Ok(db)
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

pub fn read(db: &Connection, session: &str) -> Result<Snapshot> {
    type Row = (i64, Option<String>, Option<String>, bool, bool);
    let (revision, data, progress, delivery, native_handoff): Row = db.query_row(
        "SELECT coalesce(h.revision, CASE WHEN c.data IS NULL THEN 0 ELSE 1 END),
                c.data, r.progress, coalesce(r.delivery, 0), n.session IS NOT NULL
         FROM (SELECT ? AS session) s
         LEFT JOIN chats c USING (session)
         LEFT JOIN chat_heads h USING (session)
         LEFT JOIN native_handoffs n USING (session)
         LEFT JOIN turn_runs r ON r.run = h.run",
        [session],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )?;
    let mut chat: Value = data
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?
        .unwrap_or_else(|| json!({"remote":null,"commands":[],"items":[]}));
    ensure!(chat.is_object(), "The saved chat is invalid.");
    if !chat["items"].is_array() {
        chat["items"] = empty_list();
    }
    Ok(Snapshot {
        revision,
        chat,
        turn: progress.as_deref().map(serde_json::from_str).transpose()?,
        native_handoff,
        delivery,
    })
}

pub fn snapshot(
    db: &mut Connection,
    root: &Path,
    session: &str,
    since: Option<i64>,
) -> Result<Option<Snapshot>> {
    if let Some(since) = since {
        // Check the head without loading the transcript while a client waits for updates.
        let (revision, state): (i64, Option<String>) = db.query_row(
            "SELECT coalesce(h.revision, CASE WHEN c.session IS NULL THEN 0 ELSE 1 END),
                    json_extract(r.progress, '$.state')
             FROM (SELECT ? AS session) s
             LEFT JOIN chats c USING (session)
             LEFT JOIN chat_heads h USING (session)
             LEFT JOIN turn_runs r ON r.run = h.run",
            [session],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if revision == since {
            if !matches!(
                state.as_deref(),
                Some("starting" | "running" | "awaiting_input")
            ) {
                return Ok(None);
            }
            let Some(_claim) = lock(root, session)? else {
                return Ok(None);
            };
            let recovered = recover_locked(db, root, session)?;
            return Ok((recovered.revision != since).then_some(recovered));
        }
    }
    let snapshot = recover(db, root, session)?;
    Ok((since != Some(snapshot.revision)).then_some(snapshot))
}

pub fn recover(db: &mut Connection, root: &Path, session: &str) -> Result<Snapshot> {
    let snapshot = read(db, session)?;
    if !snapshot.active() {
        return Ok(snapshot);
    }
    let Some(_claim) = lock(root, session)? else {
        return Ok(snapshot);
    };
    recover_locked(db, root, session)
}

pub fn recover_locked(db: &mut Connection, root: &Path, session: &str) -> Result<Snapshot> {
    let mut snapshot = read(db, session)?;
    if snapshot.active() {
        if let Some(turn) = &snapshot.turn {
            let _ = std::fs::remove_file(ToolLease::path(root, &turn.run_id));
        }
        let previous = snapshot.clone();
        snapshot.lost("The workspace closed before the agent finished.".into());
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
    tx.execute("INSERT INTO chats VALUES (?,?)", (session, data))?;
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
    ensure!(current.revision == expected_revision, "The chat changed. Refresh before choosing an agent.");
    ensure!(!current.active() && current.chat["documentOnly"] == true && current.chat["remote"].is_null(),
        "This document already has an agent conversation.");
    tx.execute(
        "UPDATE chats SET data=json_remove(json_set(data, '$.harness', ?), '$.settings') WHERE session=?",
        (harness, session),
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

pub fn claim(db: &mut Connection, session: &str, intent: &Intent<'_>) -> Result<Snapshot> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut current = read(&tx, session)?;
    ensure!(!current.active(), "Another turn is active in this chat.");
    ensure!(
        current.turn.as_ref().is_none_or(|turn| {
            turn.state != Status::Uncertain || turn.uncertain_acknowledged
        }),
        "Review the uncertain delivery before sending another message."
    );
    ensure!(
        current.revision == intent.submission.expected_revision,
        "The chat changed. Refresh it before sending."
    );
    let registered: Option<(String, Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT b.folder, f.identity, a.db FROM bindings b
         LEFT JOIN folder_identities f USING (session)
         LEFT JOIN artifact_paths a ON a.session = b.session AND a.folder = b.folder
         WHERE b.session = ?",
            [session],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    ensure!(
        registered.is_some_and(|(path, identity, db)| {
            path == intent.submission.binding.folder
                && Path::new(&path) == intent.folder
                && identity.as_deref() == Some(intent.submission.binding.identity.as_str())
                && identity.as_deref() == Some(intent.folder_identity)
                && db.map(PathBuf::from).as_deref() == intent.artifact_db.file_name().map(Path::new)
        }),
        "{CHANGED_FOLDER}"
    );
    if current.turn.is_none() {
        // Earlier app versions could save live activity without a durable turn to recover.
        let mut changed = false;
        for item in current.chat["items"].as_array_mut().expect("chat items") {
            changed |= close_activity(item, "Interrupted");
        }
        if changed {
            tx.execute(
                "UPDATE chats SET data=? WHERE session=?",
                params![serde_json::to_string(&current.chat)?, session],
            )?;
        }
    }
    let run = &intent.submission.run_id;
    let turn = Turn {
        run_id: run.clone(),
        state: Status::Starting,
        accepted: false,
        uncertain_acknowledged: false,
        requests: Vec::new(),
        user_item: intent.submission.user_item.clone(),
        error: None,
        settings: None,
        provisional_identity: None,
    };
    tx.execute(
        "INSERT INTO turn_runs VALUES (?,?,?,?,0)",
        params![
            run,
            session,
            serde_json::to_string(intent)?,
            serde_json::to_string(&turn)?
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
    current.delivery = false;
    Ok(current)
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
    let turn = snapshot.turn.as_ref().context("No agent turn to update.")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure!(
        tx.execute(
            "UPDATE chat_heads SET revision=revision+1 WHERE session=? AND revision=? AND run=?",
            params![session, previous.revision, turn.run_id],
        )? == 1,
        "The agent turn no longer owns this chat."
    );
    ensure!(
        tx.execute(
            "UPDATE turn_runs SET progress=?, delivery=? WHERE run=? AND session=?",
            params![
                serde_json::to_string(turn)?,
                snapshot.delivery,
                turn.run_id,
                session
            ],
        )? == 1,
        "The agent turn is unavailable."
    );
    if previous.chat != snapshot.chat {
        tx.execute(
            "INSERT INTO chats VALUES (?,?) ON CONFLICT(session) DO UPDATE SET data=excluded.data",
            params![session, serde_json::to_string(&snapshot.chat)?],
        )?;
    }
    tx.commit()?;
    snapshot.revision = previous.revision + 1;
    Ok(())
}
