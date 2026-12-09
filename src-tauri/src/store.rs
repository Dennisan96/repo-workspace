use anyhow::{bail, ensure, Result};
use rusqlite::{
    params, Connection, ErrorCode, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[path = "store/legacy_artifact.rs"]
pub mod legacy_artifact;

pub const DEFAULT_DOC: &str = "default";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

pub fn connect(path: &Path) -> Result<Connection> {
    let db = Connection::open(path)?;
    let timeout = Duration::from_secs(5);
    db.busy_timeout(timeout)?;
    let deadline = Instant::now() + timeout;
    loop {
        let configured = (|| {
            let journal: String = db.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
            if journal != "wal" && journal != "memory" {
                db.pragma_update(None, "journal_mode", "WAL")?;
            }
            db.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;")
        })();
        match configured {
            Ok(()) => break,
            // The first switch to WAL can return BUSY without invoking SQLite's
            // timeout handler when another opener is switching at the same time.
            Err(error)
                if Instant::now() < deadline
                    && matches!(
                        error.sqlite_error_code(),
                        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
                    ) =>
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(db)
}

pub fn connect_read_only(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(5))?;
    Ok(db)
}

const SCHEMA_VERSION: i64 = 1;

pub fn schema_version(db: &Connection) -> Result<i64> {
    Ok(db.pragma_query_value(None, "user_version", |row| row.get(0))?)
}

pub fn ensure_schema(db: &Connection) -> Result<()> {
    if schema_version(db)? >= SCHEMA_VERSION
        && has_comment_state_history(db)?
        && has_comment_followup_order(db)?
    {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if schema_version(&tx)? < SCHEMA_VERSION {
        initialize_schema(&tx)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    }
    // This migration also runs in an artifact-only store. Session migrations
    // continue to advance user_version independently.
    if !has_comment_state_history(&tx)? {
        ensure_comment_reply_schema(&tx)?;
        ensure_durable_comments_schema(&tx)?;
    } else if !has_comment_followup_order(&tx)? {
        ensure_comment_reply_schema(&tx)?;
    }
    tx.commit()?;
    Ok(())
}

fn initialize_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS documents(
            id TEXT PRIMARY KEY,
            repo_path TEXT NOT NULL DEFAULT '',
            file_path TEXT,
            title TEXT NOT NULL DEFAULT '',
            expected_hash TEXT,
            format TEXT,
            created_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_repo_file
            ON documents(repo_path, file_path) WHERE file_path IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_documents_repo ON documents(repo_path);
         CREATE TABLE IF NOT EXISTS doc_versions(
            doc_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            doc TEXT NOT NULL,
            is_repo_revision INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(doc_id, version)
         );
         CREATE TABLE IF NOT EXISTS doc_revision_notes(
            doc_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            note TEXT NOT NULL,
            PRIMARY KEY(doc_id, version),
            FOREIGN KEY(doc_id, version) REFERENCES doc_versions(doc_id, version) ON DELETE CASCADE
         );
         CREATE TABLE IF NOT EXISTS doc_proposals(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            author TEXT,
            op TEXT,
            base INTEGER NOT NULL,
            edits TEXT NOT NULL,
            committed INTEGER,
            UNIQUE(doc_id, author, op)
         );
         CREATE INDEX IF NOT EXISTS idx_doc_proposals_doc ON doc_proposals(doc_id);
         CREATE TABLE IF NOT EXISTS doc_dismissed(proposal_id INTEGER PRIMARY KEY);
         CREATE TABLE IF NOT EXISTS doc_proposal_drafts(proposal_id INTEGER PRIMARY KEY, draft_id INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS doc_proposal_replacements(proposal_id INTEGER PRIMARY KEY, previous_id INTEGER NOT NULL UNIQUE);
         CREATE TABLE IF NOT EXISTS doc_review_commits(
            doc_id TEXT NOT NULL,
            operation TEXT NOT NULL,
            base INTEGER NOT NULL,
            picks TEXT NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(doc_id, operation)
         );
         CREATE TABLE IF NOT EXISTS doc_proposal_replies(
            proposal_id INTEGER NOT NULL,
            comment_id TEXT NOT NULL,
            reply TEXT NOT NULL,
            version INTEGER,
            PRIMARY KEY(proposal_id, comment_id)
         );
         CREATE TABLE IF NOT EXISTS doc_comments(
            doc_id TEXT NOT NULL,
            comment_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            reference_json TEXT NOT NULL,
            fallback_reply TEXT,
            created_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(doc_id, comment_id)
         );
         CREATE INDEX IF NOT EXISTS idx_doc_comments_doc ON doc_comments(doc_id);
         CREATE INDEX IF NOT EXISTS idx_doc_comments_turn ON doc_comments(session_id, turn_id, comment_id);
         CREATE TABLE IF NOT EXISTS doc_resolved_comments(
            doc_id TEXT NOT NULL,
            comment_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(doc_id, comment_id)
         );
         CREATE TABLE IF NOT EXISTS doc_reopened_comments(
            doc_id TEXT NOT NULL,
            comment_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(doc_id, comment_id)
         );
         CREATE TABLE IF NOT EXISTS code_evidence(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS repo_code_evidence(
            repo_path TEXT NOT NULL,
            evidence_id TEXT NOT NULL REFERENCES code_evidence(id),
            PRIMARY KEY(repo_path, evidence_id)
         );
         CREATE TABLE IF NOT EXISTS artifact_revision(
            id INTEGER PRIMARY KEY CHECK(id=1),
            revision INTEGER NOT NULL DEFAULT 0
         );
         INSERT OR IGNORE INTO artifact_revision(id) VALUES(1);",
    )?;
    track_artifact_tables(db, &[
        "documents", "doc_versions", "doc_proposals", "doc_dismissed",
        "doc_proposal_drafts", "doc_proposal_replacements", "doc_proposal_replies",
        "doc_comments", "doc_resolved_comments", "doc_reopened_comments",
    ])
}

pub fn ensure_comment_reply_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS doc_comment_replies(
            id INTEGER PRIMARY KEY,
            doc_id TEXT NOT NULL,
            comment_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            author TEXT NOT NULL,
            operation_id TEXT NOT NULL,
            reply TEXT NOT NULL,
            version INTEGER NOT NULL,
            after_reply_id INTEGER,
            UNIQUE(doc_id, session_id, author, operation_id)
         );
         CREATE INDEX IF NOT EXISTS idx_doc_comment_replies_thread ON doc_comment_replies(doc_id, comment_id);",
    )?;
    let has_author_kind: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('doc_comment_replies') WHERE name='author_kind')",
        [],
        |row| row.get(0),
    )?;
    if !has_author_kind {
        db.execute_batch(
            "ALTER TABLE doc_comment_replies ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'agent'
             CHECK(author_kind IN ('human', 'agent'));",
        )?;
    }
    if !has_comment_followup_order(db)? {
        db.execute_batch("ALTER TABLE doc_comment_replies ADD COLUMN after_reply_id INTEGER;")?;
    }
    track_artifact_tables(db, &["doc_comment_replies"])
}

fn has_comment_followup_order(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('doc_comment_replies') WHERE name='after_reply_id')",
        [],
        |row| row.get(0),
    )?)
}

fn has_comment_state_history(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema
                       WHERE type='table' AND name='doc_comment_state_changes')",
        [],
        |row| row.get(0),
    )?)
}

fn ensure_durable_comments_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "ALTER TABLE doc_comments ADD COLUMN fallback_version INTEGER;
         ALTER TABLE doc_comments ADD COLUMN fallback_after_reply_id INTEGER;
         UPDATE doc_comments
         SET fallback_version = coalesce(
                CASE WHEN json_valid(reference_json) THEN coalesce(
                    CASE WHEN json_type(reference_json, '$.version') = 'integer'
                         THEN json_extract(reference_json, '$.version') END,
                    CASE WHEN instr(json_extract(reference_json, '$.label'), ', version ') > 0
                         THEN nullif(cast(substr(json_extract(reference_json, '$.label'),
                              instr(json_extract(reference_json, '$.label'), ', version ') + 10)
                              AS INTEGER), 0) END
                ) END,
                (SELECT max(version) FROM doc_versions WHERE doc_id = doc_comments.doc_id)
         )
         WHERE fallback_reply IS NOT NULL;",
    )?;
    db.execute_batch(
        "CREATE INDEX idx_doc_comments_fallback ON doc_comments(doc_id)
            WHERE fallback_reply IS NOT NULL;
         CREATE TABLE doc_comment_state_changes(
                id INTEGER PRIMARY KEY,
                doc_id TEXT NOT NULL,
                comment_id TEXT NOT NULL,
                version INTEGER NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('resolved', 'reopened'))
             );
             CREATE INDEX idx_doc_comment_state_changes_version
                ON doc_comment_state_changes(doc_id, version);
             INSERT INTO doc_comment_state_changes(doc_id, comment_id, version, state)
                SELECT doc_id, comment_id, version, 'reopened' FROM doc_reopened_comments;
             INSERT INTO doc_comment_state_changes(doc_id, comment_id, version, state)
                SELECT doc_id, comment_id, version, 'resolved' FROM doc_resolved_comments;
             CREATE TRIGGER record_comment_resolution AFTER INSERT ON doc_resolved_comments
             BEGIN
                INSERT INTO doc_comment_state_changes(doc_id, comment_id, version, state)
                VALUES(NEW.doc_id, NEW.comment_id, NEW.version, 'resolved');
             END;
             CREATE TRIGGER record_comment_reopen AFTER INSERT ON doc_reopened_comments
             BEGIN
                INSERT INTO doc_comment_state_changes(doc_id, comment_id, version, state)
                VALUES(NEW.doc_id, NEW.comment_id, NEW.version, 'reopened');
             END;",
    )?;
    Ok(())
}

pub fn track_artifact_tables(db: &Connection, tables: &[&str]) -> Result<()> {
    let Some(last) = tables.last() else { return Ok(()) };
    let installed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=?)",
        [format!("invalidate_artifact_{last}_DELETE")],
        |row| row.get(0),
    )?;
    if installed {
        return Ok(());
    }
    for table in tables {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            db.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS invalidate_artifact_{table}_{operation}
                 AFTER {operation} ON {table} BEGIN
                   UPDATE artifact_revision SET revision=revision+1 WHERE id=1;
                 END;"
            ))?;
        }
    }
    Ok(())
}

pub fn open(path: &Path) -> Result<Connection> {
    let db = connect(path)?;
    ensure_schema(&db)?;
    Ok(db)
}

#[allow(dead_code)]
#[derive(Clone, Debug)]
pub struct DocumentMeta {
    pub id: String,
    pub repo_path: String,
    pub file_path: Option<String>,
    pub title: String,
    pub expected_hash: Option<String>,
    pub format: Option<String>,
}

pub fn ensure_document(db: &Connection, doc_id: &str, repo_path: &str, title: &str) -> Result<()> {
    let now = now_ms();
    db.execute(
        "INSERT OR IGNORE INTO documents(id, repo_path, title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)",
        params![doc_id, repo_path, title, now, now],
    )?;
    Ok(())
}

pub fn touch_document(db: &Connection, doc_id: &str, title: Option<&str>) -> Result<()> {
    let now = now_ms();
    if let Some(title) = title.filter(|t| !t.trim().is_empty()) {
        db.execute(
            "UPDATE documents SET title = ?, updated_at = ? WHERE id = ?",
            params![title, now, doc_id],
        )?;
    } else {
        db.execute(
            "UPDATE documents SET updated_at = ? WHERE id = ?",
            params![now, doc_id],
        )?;
    }
    Ok(())
}

pub fn document_meta(db: &Connection, doc_id: &str) -> Result<Option<DocumentMeta>> {
    Ok(db
        .query_row(
            "SELECT id, repo_path, file_path, title, expected_hash, format FROM documents WHERE id = ?",
            [doc_id],
            |row| {
                Ok(DocumentMeta {
                    id: row.get(0)?,
                    repo_path: row.get(1)?,
                    file_path: row.get(2)?,
                    title: row.get(3)?,
                    expected_hash: row.get(4)?,
                    format: row.get(5)?,
                })
            },
        )
        .optional()?)
}

pub fn find_document_by_file(
    db: &Connection,
    repo_path: &str,
    file_path: &str,
) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT id FROM documents WHERE repo_path = ? AND file_path = ?",
            params![repo_path, file_path],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn find_proposal_doc(
    db: &Connection,
    author: &str,
    op: &str,
    doc_ids: &[String],
) -> Result<Option<String>> {
    for doc_id in doc_ids {
        let found: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM doc_proposals WHERE doc_id = ? AND author = ? AND op = ?)",
            params![doc_id, author, op],
            |row| row.get(0),
        )?;
        if found {
            return Ok(Some(doc_id.clone()));
        }
    }
    Ok(None)
}

pub struct CommentFollowup<'a> {
    pub doc_id: &'a str,
    pub root_id: &'a str,
    pub after_reply_id: Option<i64>,
    reference_id: &'a str,
    reply: &'a str,
    sent_version: Option<i64>,
}

impl<'a> CommentFollowup<'a> {
    pub fn from_reference(reference: &'a Value) -> Option<Self> {
        Some(Self {
            doc_id: reference["docId"]
                .as_str()
                .filter(|id| !id.trim().is_empty())?,
            root_id: reference["replyToCommentId"]
                .as_str()
                .filter(|id| valid_comment_id(id))?,
            reference_id: reference["id"].as_str().filter(|id| valid_comment_id(id))?,
            reply: reference["comment"]
                .as_str()
                .filter(|reply| !reply.trim().is_empty() && reply.len() <= 4000)?,
            sent_version: reference["commentFollowup"]["version"].as_i64(),
            after_reply_id: reference["commentFollowup"]["afterReplyId"].as_i64(),
        })
    }

    pub fn version(&self, db: &Connection) -> Result<Option<i64>> {
        Ok(db.query_row(
            "SELECT max(version) FROM doc_versions WHERE doc_id = ?1
             AND EXISTS(SELECT 1 FROM doc_comments WHERE doc_id = ?1 AND comment_id = ?2)",
            params![self.doc_id, self.root_id],
            |row| row.get(0),
        )?)
    }

    fn operation_id(&self) -> String {
        format!("followup:{}", self.reference_id)
    }

    fn reply_version(&self, head: i64) -> i64 {
        self.sent_version
            .filter(|version| (1..=head).contains(version))
            .unwrap_or(head)
    }

    pub fn pending_reply(
        &self,
        db: &Connection,
        session: &str,
        turn: &str,
    ) -> Result<Option<Value>> {
        let Some(version) = self.version(db)? else {
            return Ok(None);
        };
        let published: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM doc_comment_replies
             WHERE doc_id=? AND session_id=? AND author='You' AND operation_id=?)",
            params![self.doc_id, session, self.operation_id()],
            |row| row.get(0),
        )?;
        Ok((!published).then(|| json!({
            "comment_id":self.root_id, "reply":self.reply, "version":self.reply_version(version),
            "session_id":session, "turn_id":turn, "author":"You", "author_kind":"human",
            "source":"direct", "pending":true
        })))
    }

    fn record(&self, db: &Connection, session: &str, turn: &str) -> Result<()> {
        let Some(version) = self.version(db)? else {
            return Ok(());
        };
        db.execute(
            "INSERT INTO doc_comment_replies(doc_id, comment_id, session_id, turn_id, author, operation_id, reply, version, author_kind, after_reply_id)
             VALUES (?, ?, ?, ?, 'You', ?, ?, ?, 'human', ?)
             ON CONFLICT(doc_id, session_id, author, operation_id) DO NOTHING",
            params![self.doc_id, self.root_id, session, turn, self.operation_id(), self.reply,
                self.reply_version(version), self.after_reply_id],
        )?;
        Ok(())
    }
}

pub fn record_comment(
    db: &Connection,
    doc_id: &str,
    comment_id: &str,
    session_id: &str,
    turn_id: &str,
    reference: &Value,
    fallback_reply: Option<&str>,
) -> Result<()> {
    if reference.get("replyToCommentId").is_some() {
        if let Some(followup) =
            CommentFollowup::from_reference(reference).filter(|followup| followup.doc_id == doc_id)
        {
            followup.record(db, session_id, turn_id)?;
        }
        return Ok(());
    }
    if !valid_comment_id(comment_id) {
        return Ok(());
    }
    let fallback_reply = fallback_reply.filter(|text| !text.trim().is_empty());
    let inserted = db.execute(
        "INSERT OR IGNORE INTO doc_comments(
            doc_id, comment_id, session_id, turn_id, reference_json, created_at,
            fallback_reply, fallback_version, fallback_after_reply_id
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
            CASE WHEN ?7 IS NOT NULL THEN (SELECT max(version) FROM doc_versions WHERE doc_id = ?1) END,
            CASE WHEN ?7 IS NOT NULL THEN (SELECT max(id) FROM doc_comment_replies) END
         )",
        params![
            doc_id,
            comment_id,
            session_id,
            turn_id,
            serde_json::to_string(reference)?,
            now_ms(),
            fallback_reply,
        ],
    )?;
    if let Some(reply) = fallback_reply.filter(|_| inserted == 0) {
        record_chat_fallback(db, doc_id, comment_id, reply)?;
    }
    Ok(())
}

pub fn record_chat_fallback(
    db: &Connection,
    doc_id: &str,
    comment_id: &str,
    reply: &str,
) -> Result<()> {
    db.execute(
        "UPDATE doc_comments
         SET fallback_reply = ?,
             fallback_version = (SELECT max(version) FROM doc_versions WHERE doc_id = ?),
             fallback_after_reply_id = (SELECT max(id) FROM doc_comment_replies)
         WHERE doc_id = ? AND comment_id = ? AND fallback_reply IS NULL
         AND NOT EXISTS (
             SELECT 1 FROM doc_proposal_replies r JOIN doc_proposals p ON p.id = r.proposal_id
             WHERE p.doc_id = doc_comments.doc_id AND r.comment_id = doc_comments.comment_id
         )
         AND NOT EXISTS (
             SELECT 1 FROM doc_comment_replies r
             WHERE r.doc_id = doc_comments.doc_id AND r.comment_id = doc_comments.comment_id
               AND r.author_kind = 'agent' AND r.session_id = doc_comments.session_id
               AND r.turn_id = doc_comments.turn_id
         )",
        params![reply, doc_id, doc_id, comment_id],
    )?;
    Ok(())
}

pub fn document_comments(db: &Connection, doc_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT comment_id, session_id, turn_id, reference_json, fallback_reply
         FROM doc_comments WHERE doc_id = ? ORDER BY created_at ASC, rowid ASC",
    )?;
    let rows = stmt.query_map([doc_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, Option<String>>(4)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (_id, session_id, turn_id, reference_json, reply) = row?;
        let Ok(reference) = serde_json::from_str::<Value>(&reference_json) else {
            continue;
        };
        out.push(json!({
            "reference": reference,
            "reply": reply,
            "turnId": turn_id,
            "sessionId": session_id,
        }));
    }
    Ok(out)
}

pub fn post_comment_reply(
    tx: &Transaction,
    doc_id: &str,
    (session, run): (&str, &str),
    author: &str,
    operation_id: &str,
    comment_id: &str,
    reply: &str,
) -> Result<Value> {
    append_comment_reply(
        tx,
        doc_id,
        comment_id,
        operation_id,
        reply,
        Some((session, run, author)),
    )
}

pub fn post_human_comment_reply(
    db: &mut Connection,
    doc_id: &str,
    comment_id: &str,
    operation_id: &str,
    reply: &str,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let receipt = append_comment_reply(&tx, doc_id, comment_id, operation_id, reply, None)?;
    tx.commit()?;
    Ok(receipt)
}

fn append_comment_reply(
    tx: &Transaction,
    doc_id: &str,
    comment_id: &str,
    operation_id: &str,
    reply: &str,
    agent: Option<(&str, &str, &str)>,
) -> Result<Value> {
    ensure!(valid_comment_id(comment_id), "Supply an exact comment ID.");
    ensure!(
        !operation_id.trim().is_empty() && operation_id.len() <= 120,
        "Supply an operation ID of up to 120 bytes."
    );
    ensure!(
        !reply.trim().is_empty() && reply.len() <= 4000,
        "Supply a nonempty reply of up to 4000 bytes."
    );
    let (session, run, author) = agent.unwrap_or(("", "", "You"));
    let author_kind = if agent.is_some() { "agent" } else { "human" };
    let (exists, resolved, version): (bool, bool, Option<i64>) = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM doc_comments WHERE doc_id = ?1 AND comment_id = ?2),
                EXISTS(SELECT 1 FROM doc_resolved_comments WHERE doc_id = ?1 AND comment_id = ?2),
                (SELECT max(version) FROM doc_versions WHERE doc_id = ?1)",
        params![doc_id, comment_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    ensure!(exists, "Comment is unavailable on this document. Use its exact ID.");
    let original = tx.query_row(
        "SELECT id, comment_id, turn_id, reply, version FROM doc_comment_replies
         WHERE doc_id = ? AND session_id = ? AND author = ? AND operation_id = ?",
        params![doc_id, session, author, operation_id],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        },
    ).optional()?;
    let (id, turn, version) = if let Some((id, original_comment, original_turn, original_reply, version)) = original {
        ensure!(
            original_comment == comment_id && original_reply == reply,
            "Operation ID already used for a different comment reply."
        );
        (id, original_turn, version)
    } else {
        ensure!(agent.is_some() || !resolved, "Reopen this comment before replying.");
        let version = version.ok_or_else(|| anyhow::anyhow!("This document has no committed version."))?;
        let id = tx.query_row(
            "INSERT INTO doc_comment_replies(doc_id, comment_id, session_id, turn_id, author, operation_id, reply, version, author_kind)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
            params![doc_id, comment_id, session, run, author, operation_id, reply, version, author_kind],
            |row| row.get(0),
        )?;
        (id, run.to_owned(), version)
    };
    Ok(json!({
        "status": "posted", "doc_id": doc_id, "comment_id": comment_id, "reply_id": id,
        "session_id": agent.map(|_| session), "turn_id": agent.map(|_| turn), "author": author,
        "author_kind": author_kind, "source": "direct", "version": version, "reply": reply
    }))
}

pub fn display_title_in(db: &Connection, doc_id: &str) -> Result<String> {
    if let Some(meta) = document_meta(db, doc_id)? {
        if !meta.title.trim().is_empty() {
            return Ok(meta.title);
        }
    }
    let s = snapshot_doc(db, doc_id, false)?;
    if s.is_null() {
        return Ok(String::new());
    }
    let title = s["fields"]["title"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            s["pending"].as_array()?.iter().rev().find_map(|p| {
                p["edits"]
                    .as_array()?
                    .iter()
                    .find(|e| e["target"] == "title")?["value"]
                    .as_str()
                    .filter(|v| !v.trim().is_empty())
            })
        })
        .unwrap_or(legacy_artifact::TITLE);
    Ok(title.to_owned())
}

pub fn version_in(db: &Connection, doc_id: &str, id: i64) -> Result<Value> {
    Ok(serde_json::from_str(&db.query_row(
        "SELECT doc FROM doc_versions WHERE doc_id = ? AND version = ?",
        params![doc_id, id],
        |r| r.get::<_, String>(0),
    )?)?)
}

pub fn next_version_in(db: &Connection, doc_id: &str) -> Result<i64> {
    Ok(db.query_row(
        "SELECT coalesce(max(version), 0) + 1 FROM doc_versions WHERE doc_id = ?",
        [doc_id],
        |r| r.get(0),
    )?)
}

// Opening repository Markdown and applying proposals create visible revisions. Draft creation
// can leave baseline rows with no committed proposal, even in older stores.
pub fn committed_versions_in(db: &Connection, doc_id: &str) -> Result<Vec<i64>> {
    let mut stmt = db.prepare(
        "SELECT version FROM doc_versions WHERE doc_id = ? AND (
            is_repo_revision = 1
            OR version IN (SELECT committed FROM doc_proposals WHERE doc_id = ? AND committed IS NOT NULL)
         ) ORDER BY version DESC",
    )?;
    let rows = stmt.query_map(params![doc_id, doc_id], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[allow(dead_code)]
pub fn committed_versions(db: &Connection) -> Result<Vec<i64>> {
    committed_versions_in(db, DEFAULT_DOC)
}

pub fn version_history_in(db: &Connection, doc_id: &str) -> Result<Value> {
    let mut stmt = db.prepare(
        "SELECT v.version, n.note FROM doc_versions v
         LEFT JOIN doc_revision_notes n ON n.doc_id = v.doc_id AND n.version = v.version
         WHERE v.doc_id = ? AND (
            v.is_repo_revision = 1
            OR v.version IN (SELECT committed FROM doc_proposals WHERE doc_id = ? AND committed IS NOT NULL)
         ) ORDER BY v.version DESC",
    )?;
    let rows = stmt.query_map(params![doc_id, doc_id], |row| {
        let version = row.get::<_, i64>(0)?;
        let note = row.get::<_, Option<String>>(1)?;
        Ok(json!({"version":version,"note":note}))
    })?;
    Ok(json!(rows.collect::<rusqlite::Result<Vec<_>>>()?))
}

pub fn read_committed_revision(
    db: &Connection,
    doc_id: &str,
    version: Option<i64>,
) -> Result<(i64, Value)> {
    let revision: Option<(i64, String)> = db
        .query_row(
            "SELECT version, doc FROM doc_versions v WHERE doc_id = ?1 AND (
                is_repo_revision = 1
                OR EXISTS (SELECT 1 FROM doc_proposals WHERE doc_id = ?1 AND committed = v.version)
             ) AND version <= coalesce(?2, 9223372036854775807)
             ORDER BY version DESC LIMIT 1",
            params![doc_id, version],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (id, fields) = revision
        .filter(|(id, _)| version.is_none_or(|requested| *id == requested))
        .ok_or_else(|| match version {
            Some(id) => anyhow::anyhow!("Version {id} is unavailable"),
            None => anyhow::anyhow!("This document has no committed version."),
        })?;
    Ok((id, serde_json::from_str(&fields)?))
}

pub fn committed_version_in(db: &Connection, doc_id: &str, id: i64) -> Result<Value> {
    let (id, fields) = read_committed_revision(db, doc_id, Some(id))?;
    let artifact = legacy_artifact::artifact_id(&fields);
    Ok(json!({"version":id,"artifact_id":artifact,"fields":fields,"doc_id":doc_id}))
}

#[allow(dead_code)]
pub fn committed_version(db: &Connection, id: i64) -> Result<Value> {
    committed_version_in(db, DEFAULT_DOC, id)
}

pub fn revision_for_copy_in(db: &Connection, doc_id: &str, id: i64) -> Result<Value> {
    let mut revision = committed_version_in(db, doc_id, id)?;
    let mut source = Sha256::new();
    if let Some(name) = db.path().and_then(|path| Path::new(path).file_name()) {
        source.update(name.as_encoded_bytes());
    }
    source.update([0]);
    source.update(doc_id.as_bytes());
    source.update([0]);
    source.update(serde_json::to_vec(&revision)?);
    revision["source_id"] = json!(format!("{:x}", source.finalize())[..16]);
    Ok(revision)
}

#[allow(dead_code)]
pub fn revision_for_copy(db: &Connection, id: i64) -> Result<Value> {
    revision_for_copy_in(db, DEFAULT_DOC, id)
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Edit {
    pub target: String,
    pub value: Value,
}

#[derive(Deserialize, PartialEq, Eq)]
pub struct CommentReply {
    comment_id: String,
    reply: String,
}

pub fn valid_comment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub fn resolve_comment_in(
    db: &Connection,
    doc_id: &str,
    comment_id: &str,
    version: i64,
) -> Result<()> {
    ensure!(valid_comment_id(comment_id), "Invalid comment ID");
    let count = db.execute(
        "INSERT OR IGNORE INTO doc_resolved_comments(doc_id, comment_id, version)
         SELECT ?, ?, version FROM doc_versions
         WHERE doc_id = ? AND version = ? AND version = (SELECT max(version) FROM doc_versions WHERE doc_id = ?)",
        params![doc_id, comment_id, doc_id, version, doc_id],
    )?;
    if count == 0 {
        let resolved: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM doc_resolved_comments WHERE doc_id = ? AND comment_id = ?)",
            params![doc_id, comment_id],
            |row| row.get(0),
        )?;
        ensure!(
            resolved,
            "The document version changed. Review it before resolving this comment."
        );
    }
    Ok(())
}

#[allow(dead_code)]
pub fn resolve_comment(db: &Connection, comment_id: &str, version: i64) -> Result<()> {
    resolve_comment_in(db, DEFAULT_DOC, comment_id, version)
}

pub fn reopen_comment_in(
    db: &mut Connection,
    doc_id: &str,
    comment_id: &str,
    resolved_version: i64,
) -> Result<()> {
    ensure!(valid_comment_id(comment_id), "Invalid comment ID");
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let removed = tx.execute(
        "DELETE FROM doc_resolved_comments WHERE doc_id = ? AND comment_id = ? AND version = ?",
        params![doc_id, comment_id, resolved_version],
    )?;
    if removed == 0 {
        let still_resolved: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM doc_resolved_comments WHERE doc_id = ? AND comment_id = ?)",
            params![doc_id, comment_id],
            |row| row.get(0),
        )?;
        ensure!(
            !still_resolved,
            "This comment changed. Refresh and try again."
        );
    } else {
        tx.execute(
            "INSERT OR REPLACE INTO doc_reopened_comments(doc_id, comment_id, version)
             SELECT ?, ?, max(version) FROM doc_versions WHERE doc_id = ?",
            params![doc_id, comment_id, doc_id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[allow(dead_code)]
pub fn reopen_comment(db: &mut Connection, comment_id: &str, resolved_version: i64) -> Result<()> {
    reopen_comment_in(db, DEFAULT_DOC, comment_id, resolved_version)
}

pub fn reopened_comments_in(db: &Connection, doc_id: &str) -> Result<Value> {
    let mut stmt = db.prepare(
        "SELECT comment_id, version FROM doc_reopened_comments WHERE doc_id = ? ORDER BY comment_id",
    )?;
    let rows = stmt.query_map([doc_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    let comments = rows.collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    Ok(json!(comments))
}

fn comment_state_changes(db: &Connection, doc_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT comment_id, version, state FROM doc_comment_state_changes
         WHERE doc_id = ? ORDER BY version, id",
    )?;
    let changes = stmt.query_map([doc_id], |row| {
        Ok(json!({
            "comment_id": row.get::<_, String>(0)?,
            "version": row.get::<_, i64>(1)?,
            "state": row.get::<_, String>(2)?,
        }))
    })?;
    Ok(changes.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn addressed_comments_in(db: &Connection, doc_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT r.comment_id, r.version, r.reply, coalesce(p.author, 'Agent'), NULL AS reply_id,
                NULL, NULL, 'agent', 'proposal', -2 AS sequence, p.id AS tie
         FROM doc_proposal_replies r
         JOIN doc_proposals p ON p.id = r.proposal_id WHERE p.doc_id = ?1 AND r.version IS NOT NULL
         UNION ALL
         SELECT comment_id, version, NULL, NULL, NULL, NULL, NULL, NULL, NULL, -1, 0
         FROM doc_resolved_comments WHERE doc_id = ?1
         UNION ALL
         SELECT comment_id, version, reply, author, id, nullif(session_id, ''), nullif(turn_id, ''),
                author_kind, 'direct', coalesce(after_reply_id, id),
                CASE WHEN after_reply_id IS NULL THEN 0 ELSE id + 1 END
         FROM doc_comment_replies WHERE doc_id = ?1
         UNION ALL
         SELECT comment_id, coalesce(fallback_version, (SELECT max(version) FROM doc_versions WHERE doc_id = ?1), 0),
                fallback_reply, 'Agent', NULL, NULL, NULL, 'agent', 'chat',
                coalesce(fallback_after_reply_id, 0), 1
         FROM doc_comments WHERE doc_id = ?1 AND fallback_reply IS NOT NULL AND trim(fallback_reply) <> ''
         ORDER BY version, sequence, tie",
    )?;
    let replies = stmt.query_map([doc_id], |row| {
        let mut entry = json!({
            "comment_id": row.get::<_, String>(0)?,
            "version": row.get::<_, i64>(1)?,
            "reply": row.get::<_, Option<String>>(2)?,
            "author": row.get::<_, Option<String>>(3)?
        });
        if let Some(id) = row.get::<_, Option<i64>>(4)? {
            entry["reply_id"] = json!(id);
            entry["session_id"] = json!(row.get::<_, Option<String>>(5)?);
            entry["turn_id"] = json!(row.get::<_, Option<String>>(6)?);
        }
        if let Some(kind) = row.get::<_, Option<String>>(7)? {
            entry["author_kind"] = json!(kind);
            entry["source"] = json!(row.get::<_, String>(8)?);
        }
        Ok(entry)
    })?;
    Ok(replies.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn publish_replies(db: &Connection, proposal: i64, version: i64) -> Result<()> {
    db.execute(
        "UPDATE doc_proposal_replies SET version = ? WHERE proposal_id = ?",
        params![version, proposal],
    )?;
    Ok(())
}

pub fn can_create_artifact_in(db: &Connection, doc_id: &str) -> Result<bool> {
    let active = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM doc_proposals WHERE doc_id = ? AND (committed IS NOT NULL
         OR id NOT IN (SELECT proposal_id FROM doc_dismissed)))",
        [doc_id],
        |r| r.get::<_, bool>(0),
    )?;
    if active {
        return Ok(false);
    }
    let has_repo_rev: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM doc_versions WHERE doc_id = ? AND is_repo_revision = 1)",
        [doc_id],
        |r| r.get(0),
    )?;
    if has_repo_rev {
        return Ok(false);
    }
    let latest: Option<String> = db
        .query_row(
            "SELECT doc FROM doc_versions WHERE doc_id = ? ORDER BY version DESC LIMIT 1",
            [doc_id],
            |r| r.get(0),
        )
        .optional()?;
    let fields: Option<Value> = latest
        .map(|latest| serde_json::from_str(&latest))
        .transpose()?;
    Ok(fields.is_none_or(|fields| {
        legacy_artifact::is_empty_baseline(&fields)
    }))
}

#[allow(dead_code)]
pub fn can_create_artifact(db: &Connection) -> Result<bool> {
    can_create_artifact_in(db, DEFAULT_DOC)
}

#[allow(dead_code)]
pub fn snapshot(db: &Connection) -> Result<Value> {
    snapshot_doc(db, DEFAULT_DOC, false)
}

#[allow(dead_code)]
pub fn snapshot_with_draft(db: &Connection, has_local_draft: bool) -> Result<Value> {
    snapshot_doc(db, DEFAULT_DOC, has_local_draft)
}

// Older builds inserted the delivery template when a folder was picked. A saved
// local editor draft can still refer to that baseline even without a proposal.
pub fn snapshot_doc(db: &Connection, doc_id: &str, has_local_draft: bool) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let latest: Option<(i64, String, i64)> = tx
        .query_row(
            "SELECT version, doc, is_repo_revision FROM doc_versions WHERE doc_id = ? ORDER BY version DESC LIMIT 1",
            [doc_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((head, doc, is_repo_rev)) = latest else {
        return Ok(Value::Null);
    };
    let is_committed = is_repo_rev == 1
        || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM doc_proposals WHERE doc_id = ? AND committed = ?)",
            params![doc_id, head],
            |row| row.get::<_, bool>(0),
        )?;
    let mut stmt = tx.prepare(
        "SELECT p.id, p.author, p.base, p.edits, d.draft_id FROM doc_proposals p
         LEFT JOIN doc_proposal_drafts d ON d.proposal_id = p.id
         WHERE p.doc_id = ? AND p.committed IS NULL AND p.id NOT IN (SELECT proposal_id FROM doc_dismissed)
         ORDER BY p.id",
    )?;
    let mut pending = vec![];
    for row in stmt.query_map([doc_id], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<i64>>(4)?,
        ))
    })? {
        let (id, author, base, edits, draft_parent) = row?;
        let mut proposal = json!({
            "id": id,
            "author": author,
            "base": base,
            "edits": serde_json::from_str::<Value>(&edits)?
        });
        if let Some(parent) = draft_parent {
            proposal["draft_parent"] = json!(parent);
        }
        pending.push(proposal);
    }
    let fields: Value = serde_json::from_str(&doc)?;
    let baseline = is_repo_rev == 0
        && legacy_artifact::is_empty_baseline(&fields)
        && (head == 1
            || !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM doc_proposals WHERE doc_id = ? AND committed IS NOT NULL)",
                [doc_id],
                |r| r.get::<_, bool>(0),
            )?);
    if !has_local_draft && baseline && pending.is_empty() {
        return Ok(Value::Null);
    }
    let initial = if !baseline {
        None
    } else {
        let complete = pending.iter().find(|p| {
            let edits = p["edits"].as_array().unwrap();
            ["title", "body"]
                .into_iter()
                .all(|key| edits.iter().any(|edit| edit["target"] == key))
        });
        complete.or_else(|| pending.first()).map(|p| &p["id"])
    };
    let file_path: Option<String> = tx
        .query_row(
            "SELECT file_path FROM documents WHERE id = ?",
            [doc_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(json!({
        "doc_id": doc_id,
        "file_path": file_path,
        "artifact_id": legacy_artifact::artifact_id(&fields),
        "version": head,
        "is_committed": is_committed,
        "fields": fields,
        "pending": pending,
        "initial_proposal_id": initial,
        "addressed_comments": addressed_comments_in(&tx, doc_id)?,
        "reopened_comments": reopened_comments_in(&tx, doc_id)?,
        "comment_state_changes": comment_state_changes(&tx, doc_id)?,
        "comments": document_comments(&tx, doc_id)?,
    }))
}

pub fn draft_parent(db: &Connection, id: i64) -> Result<Option<i64>> {
    Ok(db
        .query_row(
            "SELECT draft_id FROM doc_proposal_drafts WHERE proposal_id = ?",
            [id],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn draft_fields_in(db: &Connection, doc_id: &str, id: i64) -> Result<Value> {
    let edits: String = db
        .query_row(
            "SELECT edits FROM doc_proposals WHERE id = ? AND doc_id = ?",
            params![id, doc_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("The draft is unavailable."))?;
    let mut fields = json!({});
    for edit in serde_json::from_str::<Vec<Edit>>(&edits)? {
        fields[edit.target] = edit.value;
    }
    ensure!(
        fields["title"].as_str().is_some() && fields["body"].as_str().is_some(),
        "Choose a draft that has both a title and a body."
    );
    Ok(fields)
}

#[allow(dead_code)]
pub fn draft_fields(db: &Connection, id: i64) -> Result<Value> {
    draft_fields_in(db, DEFAULT_DOC, id)
}

// The stored draft ID is also consulted on retries after the first version is committed.
pub fn edit_draft_in(
    db: &Connection,
    doc_id: &str,
    author: &str,
    op: &str,
    base: i64,
    requested: Option<i64>,
) -> Result<Option<(i64, Value)>> {
    let existing = db
        .query_row(
            "SELECT id FROM doc_proposals WHERE doc_id = ? AND author = ? AND op = ?",
            params![doc_id, author, op],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    let id = if let Some(id) = existing {
        let previous = draft_parent(db, id)?;
        ensure!(
            requested.is_none() || requested == previous,
            "Operation ID already used for a different draft."
        );
        previous
    } else if let Some(id) = requested {
        Some(id)
    } else {
        let document = snapshot_doc(db, doc_id, false)?;
        document["initial_proposal_id"]
            .as_i64()
            .filter(|_| document["artifact_id"] == "document" && document["version"] == base)
    };
    id.map(|id| Ok((id, draft_fields_in(db, doc_id, id)?)))
        .transpose()
}

#[allow(dead_code)]
pub fn edit_draft(
    db: &Connection,
    author: &str,
    op: &str,
    base: i64,
    requested: Option<i64>,
) -> Result<Option<(i64, Value)>> {
    edit_draft_in(db, DEFAULT_DOC, author, op, base, requested)
}

pub fn retire_draft_parents(db: &Connection, proposal: i64) -> Result<()> {
    let mut child = proposal;
    while let Some(parent) = draft_parent(db, child)? {
        db.execute(
            "INSERT OR IGNORE INTO doc_dismissed SELECT id FROM doc_proposals WHERE id = ? AND committed IS NULL",
            [parent],
        )?;
        child = parent;
    }
    Ok(())
}

#[derive(Default)]
struct ProposalLinks {
    replaces: Option<i64>,
    draft: Option<i64>,
}

#[allow(clippy::too_many_arguments)]
pub fn propose_draft_in(
    db: &mut Connection,
    doc_id: &str,
    author: &str,
    op: &str,
    base: i64,
    draft: i64,
    mut fields: Value,
    edits: Vec<Edit>,
    replies: Vec<CommentReply>,
) -> Result<Value> {
    ensure!(
        base > 0 && (1..=2).contains(&edits.len()),
        "Supply a draft version and a title or body edit."
    );
    let mut seen = HashSet::new();
    for edit in edits {
        ensure!(
            matches!(edit.target.as_str(), "title" | "body") && seen.insert(edit.target.clone()),
            "Unknown or repeated draft field {}",
            edit.target
        );
        fields[edit.target] = edit.value;
    }
    let edits = ["title", "body"]
        .into_iter()
        .map(|target| Edit {
            target: target.into(),
            value: fields[target].clone(),
        })
        .collect();
    proposal_transaction(db, |tx| {
        propose_with_template(
            tx,
            doc_id,
            "",
            author,
            op,
            base,
            edits,
            replies,
            legacy_artifact::template(),
            ProposalLinks {
                draft: Some(draft),
                ..Default::default()
            },
        )
    })
}

#[allow(dead_code, clippy::too_many_arguments)]
pub fn propose_draft(
    db: &mut Connection,
    author: &str,
    op: &str,
    base: i64,
    draft: i64,
    fields: Value,
    edits: Vec<Edit>,
    replies: Vec<CommentReply>,
) -> Result<Value> {
    propose_draft_in(
        db,
        DEFAULT_DOC,
        author,
        op,
        base,
        draft,
        fields,
        edits,
        replies,
    )
}

pub fn propose_in(
    db: &mut Connection,
    doc_id: &str,
    repo_path: &str,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
) -> Result<Value> {
    propose_with_replies_in(db, doc_id, repo_path, author, op, base, edits, Vec::new())
}

#[allow(dead_code)]
pub fn propose(
    db: &mut Connection,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
) -> Result<Value> {
    propose_in(db, DEFAULT_DOC, "", author, op, base, edits)
}

#[allow(clippy::too_many_arguments)]
pub fn propose_with_replies_in(
    db: &mut Connection,
    doc_id: &str,
    repo_path: &str,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    replies: Vec<CommentReply>,
) -> Result<Value> {
    proposal_transaction(db, |tx| {
        propose_with_replies_tx(tx, doc_id, repo_path, author, op, base, edits, replies)
    })
}

#[allow(clippy::too_many_arguments)]
pub fn propose_with_replies_tx(
    tx: &Transaction,
    doc_id: &str,
    repo_path: &str,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    replies: Vec<CommentReply>,
) -> Result<Value> {
    propose_with_template(
        tx,
        doc_id,
        repo_path,
        author,
        op,
        base,
        edits,
        replies,
        legacy_artifact::template(),
        ProposalLinks::default(),
    )
}

#[allow(dead_code)]
pub fn propose_with_replies(
    db: &mut Connection,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    replies: Vec<CommentReply>,
) -> Result<Value> {
    propose_with_replies_in(db, DEFAULT_DOC, "", author, op, base, edits, replies)
}

pub fn replace_suggestion_in(
    db: &mut Connection,
    doc_id: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    previous_id: i64,
) -> Result<Value> {
    let draft = draft_parent(db, previous_id)?;
    proposal_transaction(db, |tx| {
        propose_with_template(
            tx,
            doc_id,
            "",
            "You",
            op,
            base,
            edits,
            Vec::new(),
            legacy_artifact::template(),
            ProposalLinks {
                replaces: Some(previous_id),
                draft,
            },
        )
    })
}

#[allow(dead_code)]
pub fn replace_suggestion(
    db: &mut Connection,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    previous_id: i64,
) -> Result<Value> {
    replace_suggestion_in(db, DEFAULT_DOC, op, base, edits, previous_id)
}

pub fn create_document_in(
    db: &mut Connection,
    doc_id: &str,
    repo_path: &str,
    author: &str,
    op: &str,
    title: &str,
    markdown: &str,
) -> Result<Value> {
    proposal_transaction(db, |tx| {
        create_document_tx(tx, doc_id, repo_path, author, op, title, markdown)
    })
}

pub fn create_document_tx(
    tx: &Transaction,
    doc_id: &str,
    repo_path: &str,
    author: &str,
    op: &str,
    title: &str,
    markdown: &str,
) -> Result<Value> {
    ensure!(
        !op.is_empty() && op.len() <= 200,
        "Supply an operation ID up to 200 bytes."
    );
    ensure!(
        !title.trim().is_empty() && title.len() <= 512,
        "Expected a nonempty title up to 512 bytes."
    );
    let edits = vec![
        Edit {
            target: "title".into(),
            value: json!(title),
        },
        Edit {
            target: "body".into(),
            value: json!(markdown),
        },
    ];
    let encoded = serde_json::to_string(&edits)?;
    let previous: Option<(i64, i64, String, Option<i64>)> = tx
        .query_row(
            "SELECT id, base, edits, committed FROM doc_proposals
             WHERE doc_id = ? AND author = ? AND op = ?",
            params![doc_id, author, op],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let version = if let Some((id, base, previous_edits, committed)) = previous {
        ensure!(
            previous_edits == encoded,
            "Operation ID already used for different edits"
        );
        if base > 0 {
            // Existing creation proposals still use the review workflow.
            let baseline = json!({"title":"","body":""});
            ensure!(
                version_in(tx, doc_id, base)? == baseline && draft_parent(tx, id)?.is_none(),
                "Operation ID already used for a different suggestion."
            );
            return propose_with_template(
                tx,
                doc_id,
                repo_path,
                author,
                op,
                base,
                edits,
                Vec::new(),
                baseline,
                ProposalLinks::default(),
            );
        }
        committed.ok_or_else(|| anyhow::anyhow!("Creation receipt is missing its version."))?
    } else {
        let doc = json!({"title":title,"body":markdown});
        validate_document(&doc)?;
        ensure!(
            can_create_artifact_in(tx, doc_id)?,
            "An artifact already exists. Read it and suggest edits against its current version."
        );
        ensure_document(tx, doc_id, repo_path, title)?;
        let version = next_version_in(tx, doc_id)?;
        tx.execute(
            "INSERT INTO doc_versions(doc_id, version, doc, is_repo_revision) VALUES (?, ?, ?, 0)",
            params![doc_id, version, doc.to_string()],
        )?;
        // A zero base identifies creation. The committed row supplies history and retry identity.
        tx.execute(
            "INSERT INTO doc_proposals(doc_id, author, op, base, edits, committed) VALUES (?, ?, ?, 0, ?, ?)",
            params![doc_id, author, op, encoded, version],
        )?;
        touch_document(tx, doc_id, Some(title))?;
        version
    };
    Ok(json!({"doc_id":doc_id,"status":"committed","version":version}))
}

#[cfg(test)]
pub(crate) fn create_legacy_document_draft(
    db: &mut Connection,
    doc_id: &str,
    author: &str,
    op: &str,
    title: &str,
    body: &str,
) -> Result<Value> {
    proposal_transaction(db, |tx| {
        propose_with_template(
            tx,
            doc_id,
            "",
            author,
            op,
            0,
            vec![
                Edit {
                    target: "title".into(),
                    value: json!(title),
                },
                Edit {
                    target: "body".into(),
                    value: json!(body),
                },
            ],
            Vec::new(),
            json!({"title":"","body":""}),
            ProposalLinks::default(),
        )
    })
}

pub fn create_document(
    db: &mut Connection,
    author: &str,
    op: &str,
    title: &str,
    markdown: &str,
) -> Result<Value> {
    create_document_in(db, DEFAULT_DOC, "", author, op, title, markdown)
}

pub fn proposal_transaction<T>(
    db: &mut Connection,
    stage: impl FnOnce(&Transaction) -> Result<T>,
) -> Result<T> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = stage(&tx)?;
    tx.commit()?;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
fn propose_with_template(
    tx: &Transaction,
    doc_id: &str,
    repo_path: &str,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    mut replies: Vec<CommentReply>,
    template: Value,
    links: ProposalLinks,
) -> Result<Value> {
    let ProposalLinks { replaces, draft } = links;
    ensure!(
        !op.is_empty() && op.len() <= 200 && (1..=16).contains(&edits.len()),
        "Supply an operation ID and 1–16 edits"
    );
    replies.sort_by(|a, b| a.comment_id.cmp(&b.comment_id));
    ensure!(
        replies.len() <= 16
            && replies
                .iter()
                .all(|reply| valid_comment_id(&reply.comment_id)
                    && !reply.reply.trim().is_empty()
                    && reply.reply.len() <= 4000)
            && replies
                .windows(2)
                .all(|pair| pair[0].comment_id != pair[1].comment_id),
        "Supply at most 16 distinct comment IDs and a nonempty reply of up to 4000 bytes for each."
    );
    let draft_title = edits
        .iter()
        .find(|e| e.target == "title")
        .and_then(|e| e.value.as_str())
        .unwrap_or("");
    ensure_document(tx, doc_id, repo_path, draft_title)?;
    // A null base from MCP is mapped to zero only for an explicit creation.
    let base = if base == 0 {
        if let Some(previous) = tx
            .query_row(
                "SELECT base FROM doc_proposals WHERE doc_id = ? AND author = ? AND op = ?",
                params![doc_id, author, op],
                |r| r.get(0),
            )
            .optional()?
        {
            previous
        } else {
            ensure!(
                can_create_artifact_in(tx, doc_id)?,
                "An artifact already exists. Read it and suggest edits against its current version."
            );
            let latest: Option<(i64, String)> = tx
                .query_row(
                    "SELECT version, doc FROM doc_versions WHERE doc_id = ? ORDER BY version DESC LIMIT 1",
                    [doc_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            match latest {
                Some((id, doc)) if serde_json::from_str::<Value>(&doc)? == template => id,
                _ => {
                    let next = next_version_in(tx, doc_id)?;
                    tx.execute(
                        "INSERT INTO doc_versions(doc_id, version, doc, is_repo_revision) VALUES (?, ?, ?, 0)",
                        params![doc_id, next, template.to_string()],
                    )?;
                    next
                }
            }
        }
    } else {
        base
    };
    let doc = version_in(tx, doc_id, base)?;
    let mut seen = HashSet::new();
    for e in &edits {
        ensure!(seen.insert(&e.target), "Repeated field {}", e.target);
        ensure!(e.target != "repo_markdown", "Unknown field {}", e.target);
        let Some(old) = doc.get(&e.target) else {
            bail!("Unknown field {}", e.target)
        };
        if old.is_string() {
            let limit = if e.target == "title" {
                512
            } else if doc.get("title").is_some() {
                512_000
            } else {
                16_000
            };
            ensure!(
                e.value.as_str().is_some_and(|s| s.len() <= limit
                    && (!s.trim().is_empty()
                        || (e.target == "body" && doc["repo_markdown"] == true))),
                "Expected text up to {limit} bytes"
            );
            if e.target == "body" && doc.get("title").is_some() {
                crate::diagram::validate_body(e.value.as_str().unwrap())?;
            }
        } else {
            let p = e
                .value
                .as_array()
                .filter(|a| a.len() == 2)
                .ok_or_else(|| anyhow::anyhow!("Expected [x,y]"))?;
            ensure!(
                p[0].as_i64().is_some_and(|x| (75..=485).contains(&x))
                    && p[1].as_i64().is_some_and(|y| (25..=245).contains(&y)),
                "Position outside canvas"
            );
        }
    }
    let encoded = serde_json::to_string(&edits)?;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO doc_proposals(doc_id, author, op, base, edits) VALUES (?, ?, ?, ?, ?)",
        params![doc_id, author, op, base, encoded],
    )?;
    let (id, b, e, v): (i64, i64, String, Option<i64>) = tx.query_row(
        "SELECT id, base, edits, committed FROM doc_proposals WHERE doc_id = ? AND author = ? AND op = ?",
        params![doc_id, author, op],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    ensure!(
        b == base && e == encoded,
        "Operation ID already used for different edits"
    );
    if inserted == 1 {
        if let Some(draft) = draft {
            let active: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM doc_proposals WHERE id = ? AND doc_id = ? AND id <> ? AND base = ? AND committed IS NULL
                    AND id NOT IN (SELECT proposal_id FROM doc_dismissed))
                    AND ? = (SELECT max(version) FROM doc_versions WHERE doc_id = ?)",
                params![draft, doc_id, id, base, base, doc_id],
                |row| row.get(0),
            )?;
            ensure!(
                active && doc["title"] == "" && doc["body"] == "",
                "The draft changed. Read the document and review the current version before proposing another edit."
            );
            tx.execute(
                "INSERT INTO doc_proposal_drafts VALUES (?, ?)",
                params![id, draft],
            )?;
        }
        if let Some(previous_id) = replaces {
            let changed = tx.execute(
                "INSERT OR IGNORE INTO doc_dismissed SELECT id FROM doc_proposals
                 WHERE id = ? AND doc_id = ? AND id <> ? AND author = 'You' AND base = ? AND committed IS NULL",
                params![previous_id, doc_id, id, base],
            )?;
            ensure!(changed == 1, "Only your pending suggestions can be edited.");
            tx.execute(
                "INSERT INTO doc_proposal_replacements VALUES (?, ?)",
                params![id, previous_id],
            )?;
        }
        if !draft_title.is_empty() && doc["title"] == "" {
            touch_document(tx, doc_id, Some(draft_title))?;
        } else {
            touch_document(tx, doc_id, None)?;
        }
    } else {
        let previous: Option<i64> = tx
            .query_row(
                "SELECT previous_id FROM doc_proposal_replacements WHERE proposal_id = ?",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        ensure!(
            previous == replaces && draft_parent(tx, id)? == draft,
            "Operation ID already used for a different suggestion."
        );
    }
    if inserted == 1 {
        for reply in replies {
            tx.execute(
                "INSERT INTO doc_proposal_replies(proposal_id, comment_id, reply) VALUES (?, ?, ?)",
                params![id, reply.comment_id, reply.reply],
            )?;
        }
    } else {
        let mut stmt = tx.prepare(
            "SELECT comment_id, reply FROM doc_proposal_replies WHERE proposal_id = ? ORDER BY comment_id",
        )?;
        let previous = stmt
            .query_map([id], |row| {
                Ok(CommentReply {
                    comment_id: row.get(0)?,
                    reply: row.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ensure!(
            previous == replies,
            "Operation ID already used for different comment replies"
        );
    }
    let dismissed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM doc_dismissed WHERE proposal_id = ?)",
        [id],
        |r| r.get(0),
    )?;
    let status = if v.is_some() {
        "applied"
    } else if dismissed {
        "dismissed"
    } else {
        "pending"
    };
    Ok(json!({
        "status": status,
        "proposal_id": id,
        "base_version_id": base,
        "committed_version_id": v,
        "doc_id": doc_id,
    }))
}

pub fn dismiss_in(db: &Connection, doc_id: &str, id: i64) -> Result<()> {
    let count = db.execute(
        "INSERT OR IGNORE INTO doc_dismissed(proposal_id)
         SELECT id FROM doc_proposals WHERE id = ? AND doc_id = ? AND committed IS NULL",
        params![id, doc_id],
    )?;
    if count == 0 {
        let already: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM doc_dismissed d JOIN doc_proposals p ON p.id = d.proposal_id WHERE d.proposal_id = ? AND p.doc_id = ?)",
            params![id, doc_id],
            |r| r.get(0),
        )?;
        ensure!(already, "Suggestion is no longer pending");
    }
    Ok(())
}

#[allow(dead_code)]
pub fn dismiss(db: &Connection, id: i64) -> Result<()> {
    dismiss_in(db, DEFAULT_DOC, id)
}

pub fn validate_document(current: &Value) -> Result<()> {
    let limit = if current.get("title").is_some() {
        512_000
    } else {
        16_000
    };
    ensure!(
        current["body"]
            .as_str()
            .is_some_and(|body| body.len() <= limit
                && (!body.trim().is_empty() || current["repo_markdown"] == true)),
        "Expected nonempty document text up to {limit} bytes."
    );
    if current.get("title").is_some() {
        ensure!(
            current["title"]
                .as_str()
                .is_some_and(|title| !title.trim().is_empty()),
            "Accept the document title before committing."
        );
        crate::diagram::validate_body(current["body"].as_str().unwrap())?;
    }
    Ok(())
}

pub fn apply_in(db: &mut Connection, doc_id: &str, head: i64, ids: &[i64]) -> Result<i64> {
    ensure!(!ids.is_empty(), "Select a suggestion");
    proposal_transaction(db, |tx| apply_tx(tx, doc_id, head, ids))
}

pub fn commit_diagram_edit(
    db: &mut Connection,
    doc_id: &str,
    base: i64,
    operation: &str,
    body: String,
    draft: Option<i64>,
) -> Result<i64> {
    ensure!(!operation.is_empty(), "Supply an operation ID.");
    let operation = format!("diagram-edit:{operation}");
    proposal_transaction(db, |tx| {
        let original = match draft {
            Some(id) => draft_fields_in(tx, doc_id, id)?,
            None => version_in(tx, doc_id, base)?,
        };
        ensure!(
            original["title"].is_string(),
            "Open a Markdown document to edit its diagram."
        );
        if original["body"].as_str() == Some(&body) {
            ensure!(
                next_version_in(tx, doc_id)? == base + 1,
                "Version changed. Close the editor and reopen the latest diagram."
            );
            return Ok(base);
        }

        let mut edits = vec![Edit {
            target: "body".into(),
            value: json!(body),
        }];
        if draft.is_some() {
            edits.push(Edit {
                target: "title".into(),
                value: original["title"].clone(),
            });
        }
        // Use the existing history and idempotency records. The edit and its
        // version are published together; the edit is never pending for review.
        let receipt = propose_with_template(
            tx,
            doc_id,
            "",
            "You",
            &operation,
            base,
            edits,
            Vec::new(),
            legacy_artifact::template(),
            ProposalLinks {
                draft,
                ..Default::default()
            },
        )?;
        if let Some(version) = receipt["committed_version_id"].as_i64() {
            return Ok(version);
        }
        ensure!(
            next_version_in(tx, doc_id)? == base + 1,
            "Version changed. Close the editor and reopen the latest diagram."
        );
        apply_tx(
            tx,
            doc_id,
            base,
            &[receipt["proposal_id"].as_i64().unwrap()],
        )
    })
}

pub(crate) fn apply_tx(tx: &Transaction, doc_id: &str, head: i64, ids: &[i64]) -> Result<i64> {
    let current: i64 = tx.query_row(
        "SELECT max(version) FROM doc_versions WHERE doc_id = ?",
        [doc_id],
        |r| r.get(0),
    )?;
    if head != current {
        // The parent and immutable proposal set identify an already committed Apply.
        if head > 0 && head < current {
            let mut expected = ids.to_vec();
            expected.sort_unstable();
            let mut stmt = tx.prepare(
                "SELECT id FROM doc_proposals WHERE doc_id = ? AND committed = ? ORDER BY id",
            )?;
            let committed = stmt
                .query_map(params![doc_id, head + 1], |row| row.get::<_, i64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if committed == expected {
                return Ok(head + 1);
            }
        }
        bail!("Version changed. Review the latest preview.");
    }
    let mut doc = version_in(tx, doc_id, head)?;
    let mut seen = HashSet::new();
    for id in ids {
        let (base, edits): (i64, String) = tx
            .query_row(
                "SELECT base, edits FROM doc_proposals
                 WHERE id = ? AND doc_id = ? AND committed IS NULL AND id NOT IN (SELECT proposal_id FROM doc_dismissed)",
                params![id, doc_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| anyhow::anyhow!("Suggestion no longer pending"))?;
        let original = version_in(tx, doc_id, base)?;
        for e in serde_json::from_str::<Vec<Edit>>(&edits)? {
            ensure!(
                seen.insert(e.target.clone()) && doc[&e.target] == original[&e.target],
                "Conflicting changes on {}. Review and select a single current suggestion.",
                e.target
            );
            doc[&e.target] = e.value;
        }
        tx.execute(
            "UPDATE doc_proposals SET committed = ? WHERE id = ?",
            params![head + 1, id],
        )?;
        publish_replies(tx, *id, head + 1)?;
        retire_draft_parents(tx, *id)?;
    }
    validate_document(&doc)?;
    tx.execute(
        "INSERT INTO doc_versions(doc_id, version, doc, is_repo_revision) VALUES (?, ?, ?, 0)",
        params![doc_id, head + 1, doc.to_string()],
    )?;
    touch_document(tx, doc_id, doc["title"].as_str())?;
    Ok(head + 1)
}

#[allow(dead_code)]
pub fn apply(db: &mut Connection, head: i64, ids: &[i64]) -> Result<i64> {
    apply_in(db, DEFAULT_DOC, head, ids)
}

fn legacy_table_exists(db: &Connection, table: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
        [table],
        |row| row.get(0),
    )?)
}

#[derive(Deserialize, Serialize)]
pub struct LegacyArtifact {
    pub doc_id: String,
    pub proposal_ids: HashMap<i64, i64>,
}

/// Migrate an active legacy artifact and keep its version numbers local to its document.
pub fn migrate_legacy_artifact_db(
    tx: &Transaction,
    legacy_path: &Path,
    repo_path: &str,
    fallback_doc_id: &str,
) -> Result<Option<LegacyArtifact>> {
    if !legacy_path.is_file() {
        return Ok(None);
    }
    let legacy = Connection::open_with_flags(
        legacy_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    legacy.busy_timeout(Duration::from_secs(3))?;

    if legacy_table_exists(&legacy, "code_evidence")? {
        let mut stmt = legacy.prepare("SELECT id, snapshot FROM code_evidence")?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (id, snapshot) = row?;
            tx.execute(
                "INSERT OR IGNORE INTO code_evidence(id, snapshot) VALUES (?, ?)",
                params![id, snapshot],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO repo_code_evidence(repo_path, evidence_id) VALUES (?, ?)",
                params![repo_path, id],
            )?;
        }
    }

    if !legacy_table_exists(&legacy, "versions")? {
        return Ok(None);
    }

    let binding: Option<(String, Option<String>, Option<String>)> =
        if legacy_table_exists(&legacy, "repo_markdown_binding")? {
            legacy
                .query_row(
                    "SELECT path, expected, format FROM repo_markdown_binding WHERE slot = 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?
        } else {
            None
        };

    let mut versions: Vec<(i64, String)> = Vec::new();
    {
        let mut stmt = legacy.prepare("SELECT id, doc FROM versions ORDER BY id ASC")?;
        for row in stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))? {
            versions.push(row?);
        }
    }
    if versions.is_empty() && binding.is_none() {
        return Ok(None);
    }

    let mut repo_revs = HashSet::new();
    if legacy_table_exists(&legacy, "repo_markdown_revisions")? {
        let mut stmt = legacy.prepare("SELECT version FROM repo_markdown_revisions")?;
        for row in stmt.query_map([], |r| r.get::<_, i64>(0))? {
            repo_revs.insert(row?);
        }
    }

    let mut dismissed = HashSet::new();
    if legacy_table_exists(&legacy, "dismissed")? {
        let mut stmt = legacy.prepare("SELECT proposal_id FROM dismissed")?;
        for row in stmt.query_map([], |r| r.get::<_, i64>(0))? {
            dismissed.insert(row?);
        }
    }

    type LegacyProposal = (
        i64,
        Option<String>,
        Option<String>,
        i64,
        String,
        Option<i64>,
    );
    let mut proposals: Vec<LegacyProposal> = Vec::new();
    if legacy_table_exists(&legacy, "proposals")? {
        let mut stmt = legacy.prepare(
            "SELECT id, author, op, base, edits, committed FROM proposals ORDER BY id ASC",
        )?;
        for row in stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })? {
            proposals.push(row?);
        }
    }

    let has_active_proposal = proposals
        .iter()
        .any(|(id, _, _, _, _, committed)| committed.is_some() || !dismissed.contains(id));
    let has_non_template_version = versions.iter().any(|(_, doc)| {
        serde_json::from_str::<Value>(doc)
            .is_ok_and(|fields| !legacy_artifact::is_empty_baseline(&fields))
    });
    if binding.is_none()
        && repo_revs.is_empty()
        && !has_active_proposal
        && !has_non_template_version
    {
        return Ok(None);
    }

    let mut recovered_from = None;
    if let Some((file_path, _, _)) = &binding {
        if let Some(existing) = find_document_by_file(tx, repo_path, file_path)? {
            let mut matching_history = !versions.is_empty();
            for (version, doc) in &versions {
                let stored: Option<(String, bool)> = tx.query_row(
                    "SELECT doc, is_repo_revision FROM doc_versions WHERE doc_id = ? AND version = ?",
                    params![existing, version],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                ).optional()?;
                let Some((stored_doc, is_repo_revision)) = stored else {
                    matching_history = false;
                    break;
                };
                if is_repo_revision != repo_revs.contains(version)
                    || serde_json::from_str::<Value>(&stored_doc)?
                        != serde_json::from_str::<Value>(doc)?
                {
                    matching_history = false;
                    break;
                }
            }
            let mut has_review_history = !proposals.is_empty();
            for table in ["review_commits", "resolved_comments", "reopened_comments"] {
                if legacy_table_exists(&legacy, table)?
                    && legacy.query_row(
                        &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
                        [],
                        |row| row.get(0),
                    )?
                {
                    has_review_history = true;
                    break;
                }
            }
            if matching_history && !has_review_history {
                return Ok(Some(LegacyArtifact {
                    doc_id: existing,
                    proposal_ids: HashMap::new(),
                }));
            }

            // Distinct histories need their own head so the original proposals and drafts
            // remain reviewable. Only the canonical document can write to the original path.
            recovered_from = Some(file_path.clone());
        }
    }

    let latest_title = versions
        .last()
        .and_then(|(_, doc)| serde_json::from_str::<Value>(doc).ok())
        .and_then(|v| v["title"].as_str().map(str::to_owned))
        .filter(|t| !t.trim().is_empty())
        .or_else(|| {
            proposals.iter().rev().find_map(|(_, _, _, _, edits, _)| {
                serde_json::from_str::<Vec<Edit>>(edits)
                    .ok()?
                    .into_iter()
                    .find(|e| e.target == "title")?
                    .value
                    .as_str()
                    .filter(|t| !t.trim().is_empty())
                    .map(str::to_owned)
            })
        })
        .unwrap_or_default();

    let now = now_ms();
    let (file_path, expected_hash, format) = match binding.filter(|_| recovered_from.is_none()) {
        Some((p, e, f)) => (Some(p), e, f),
        None => (None, None, None),
    };
    let title = match recovered_from {
        Some(path) => format!("{latest_title} (recovered from {path})"),
        None => latest_title,
    };
    tx.execute(
        "INSERT OR IGNORE INTO documents(id, repo_path, file_path, title, expected_hash, format, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            fallback_doc_id,
            repo_path,
            file_path,
            title,
            expected_hash,
            format,
            now,
            now
        ],
    )?;

    for (ver, doc) in &versions {
        let is_repo = i64::from(repo_revs.contains(ver));
        tx.execute(
            "INSERT OR IGNORE INTO doc_versions(doc_id, version, doc, is_repo_revision) VALUES (?, ?, ?, ?)",
            params![fallback_doc_id, ver, doc, is_repo],
        )?;
    }

    let mut id_map: HashMap<i64, i64> = HashMap::new();
    for (old_id, author, op, base, edits, committed) in proposals {
        tx.execute(
            "INSERT INTO doc_proposals(doc_id, author, op, base, edits, committed) VALUES (?, ?, ?, ?, ?, ?)",
            params![fallback_doc_id, author, op, base, edits, committed],
        )?;
        let new_id = tx.last_insert_rowid();
        id_map.insert(old_id, new_id);
        if dismissed.contains(&old_id) {
            tx.execute(
                "INSERT OR IGNORE INTO doc_dismissed(proposal_id) VALUES (?)",
                [new_id],
            )?;
        }
    }

    if legacy_table_exists(&legacy, "proposal_drafts")? {
        let mut stmt = legacy.prepare("SELECT proposal_id, draft_id FROM proposal_drafts")?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (old_p, old_d) = row?;
            if let (Some(&new_p), Some(&new_d)) = (id_map.get(&old_p), id_map.get(&old_d)) {
                tx.execute(
                    "INSERT OR IGNORE INTO doc_proposal_drafts(proposal_id, draft_id) VALUES (?, ?)",
                    params![new_p, new_d],
                )?;
            }
        }
    }

    if legacy_table_exists(&legacy, "proposal_replacements")? {
        let mut stmt =
            legacy.prepare("SELECT proposal_id, previous_id FROM proposal_replacements")?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (old_p, old_prev) = row?;
            if let (Some(&new_p), Some(&new_prev)) = (id_map.get(&old_p), id_map.get(&old_prev)) {
                tx.execute(
                    "INSERT OR IGNORE INTO doc_proposal_replacements(proposal_id, previous_id) VALUES (?, ?)",
                    params![new_p, new_prev],
                )?;
            }
        }
    }

    if legacy_table_exists(&legacy, "proposal_replies")? {
        let mut stmt = legacy
            .prepare("SELECT proposal_id, comment_id, reply, version FROM proposal_replies")?;
        for row in stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
            ))
        })? {
            let (old_p, cid, reply, ver) = row?;
            if let Some(&new_p) = id_map.get(&old_p) {
                tx.execute(
                    "INSERT OR IGNORE INTO doc_proposal_replies(proposal_id, comment_id, reply, version) VALUES (?, ?, ?, ?)",
                    params![new_p, cid, reply, ver],
                )?;
            }
        }
    }

    if legacy_table_exists(&legacy, "review_commits")? {
        let mut stmt =
            legacy.prepare("SELECT operation, base, picks, version FROM review_commits")?;
        for row in stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })? {
            let (op, base, picks_raw, ver) = row?;
            let mapped_picks = if let Ok(mut picks) = serde_json::from_str::<Vec<Value>>(&picks_raw)
            {
                for pick in &mut picks {
                    if let Some(old_p) = pick["proposal"].as_i64() {
                        if let Some(&new_p) = id_map.get(&old_p) {
                            pick["proposal"] = json!(new_p);
                        }
                    }
                }
                // Match the commit path's encoding so a retry finds the migrated result.
                match serde_json::from_value::<Vec<crate::review_queue::Pick>>(json!(picks)) {
                    Ok(picks) => serde_json::to_string(&picks)?,
                    Err(_) => picks_raw,
                }
            } else {
                picks_raw
            };
            tx.execute(
                "INSERT OR IGNORE INTO doc_review_commits(doc_id, operation, base, picks, version) VALUES (?, ?, ?, ?, ?)",
                params![fallback_doc_id, op, base, mapped_picks, ver],
            )?;
        }
    }

    if legacy_table_exists(&legacy, "resolved_comments")? {
        let mut stmt = legacy.prepare("SELECT comment_id, version FROM resolved_comments")?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
            let (cid, ver) = row?;
            tx.execute(
                "INSERT OR IGNORE INTO doc_resolved_comments(doc_id, comment_id, version) VALUES (?, ?, ?)",
                params![fallback_doc_id, cid, ver],
            )?;
        }
    }

    if legacy_table_exists(&legacy, "reopened_comments")? {
        let mut stmt = legacy.prepare("SELECT comment_id, version FROM reopened_comments")?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
            let (cid, ver) = row?;
            tx.execute(
                "INSERT OR IGNORE INTO doc_reopened_comments(doc_id, comment_id, version) VALUES (?, ?, ?)",
                params![fallback_doc_id, cid, ver],
            )?;
        }
    }

    Ok(Some(LegacyArtifact {
        doc_id: fallback_doc_id.to_owned(),
        proposal_ids: id_map,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_diagram_commit_can_save_an_initial_draft_and_retry_after_newer_work() -> Result<()> {
        let mut db = open(Path::new(":memory:"))?;
        let body = "Intro\n\n```workspace-diagram\n{\"id\":\"flow\",\"nodes\":[{\"id\":\"in\",\"label\":\"Inbox\"}],\"edges\":[]}\n```\n";
        let creation =
            create_legacy_document_draft(&mut db, "design", "Codex", "initial", "Design", body)?;
        let draft = creation["proposal_id"].as_i64();
        assert_eq!(
            commit_diagram_edit(&mut db, "design", 1, "unchanged", body.into(), draft)?,
            1
        );
        assert!(committed_versions_in(&db, "design")?.is_empty());

        let renamed = body.replace("Inbox", "Intake");
        assert_eq!(
            commit_diagram_edit(&mut db, "design", 1, "rename", renamed.clone(), draft)?,
            2
        );
        let edited = snapshot_doc(&db, "design", false)?;
        assert_eq!(edited["fields"]["title"], "Design");
        assert_eq!(edited["fields"]["body"], renamed);
        assert_eq!(edited["pending"], json!([]));

        let newer = renamed.replace("Intake", "Intake queue");
        assert_eq!(
            commit_diagram_edit(&mut db, "design", 2, "extend", newer, None)?,
            3
        );
        assert_eq!(
            commit_diagram_edit(&mut db, "design", 1, "rename", renamed, draft)?,
            2
        );
        assert_eq!(committed_versions_in(&db, "design")?, vec![3, 2]);
        Ok(())
    }

    fn stage(db: &mut Connection, author: &str, key: &str, value: Value) -> i64 {
        propose(
            db,
            author,
            key,
            if snapshot(db).unwrap().is_null() {
                0
            } else {
                1
            },
            vec![Edit {
                target: key.into(),
                value,
            }],
        )
        .unwrap()["proposal_id"]
            .as_i64()
            .unwrap()
    }

    #[test]
    fn unified_store_enables_wal_mode_on_disk() -> Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "repo-workspace-wal-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("workspace.sqlite");
        let db = open(&path)?;
        let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        assert_eq!(mode.to_ascii_lowercase(), "wal");
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn multiple_documents_coexist_with_independent_versions_and_shared_evidence() -> Result<()> {
        let mut db = open(Path::new(":memory:"))?;
        create_document_in(&mut db, "doc-a", "/repo", "codex", "c1", "Doc A", "Body A")?;
        create_document_in(&mut db, "doc-b", "/repo", "claude", "c1", "Doc B", "Body B")?;
        let edit_a = propose_in(
            &mut db,
            "doc-a",
            "/repo",
            "claude",
            "e1",
            1,
            vec![Edit {
                target: "body".into(),
                value: json!("Body A v2"),
            }],
        )?;
        assert_eq!(
            apply_in(
                &mut db,
                "doc-a",
                1,
                &[edit_a["proposal_id"].as_i64().unwrap()]
            )?,
            2
        );
        assert_eq!(committed_versions_in(&db, "doc-a")?, vec![2, 1]);
        assert_eq!(committed_versions_in(&db, "doc-b")?, vec![1]);
        assert_eq!(
            snapshot_doc(&db, "doc-a", false)?["fields"]["body"],
            "Body A v2"
        );
        assert_eq!(
            snapshot_doc(&db, "doc-b", false)?["fields"]["body"],
            "Body B"
        );
        // Cross-doc dismissal is rejected.
        let pending_b = propose_in(
            &mut db,
            "doc-b",
            "/repo",
            "codex",
            "e2",
            1,
            vec![Edit {
                target: "body".into(),
                value: json!("Body B pending"),
            }],
        )?;
        let pid = pending_b["proposal_id"].as_i64().unwrap();
        assert!(dismiss_in(&db, "doc-a", pid).is_err());
        dismiss_in(&db, "doc-b", pid)?;
        Ok(())
    }

    #[test]
    fn opening_or_reading_a_chat_does_not_create_an_artifact() {
        let db = open(Path::new(":memory:")).unwrap();
        assert!(snapshot(&db).unwrap().is_null());
        assert!(snapshot_with_draft(&db, true).unwrap().is_null());
        let count: i64 = db
            .query_row("SELECT count(*) FROM doc_versions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn reopening_a_comment_is_retryable_and_checks_the_resolution_version() -> Result<()> {
        let mut db = open(Path::new(":memory:"))?;
        create_document(&mut db, "You", "new", "Delivery", "Keep a retry log.")?;
        resolve_comment(&db, "retry-comment", 1)?;

        assert!(reopen_comment(&mut db, "retry-comment", 2).is_err());
        let resolved = snapshot(&db)?;
        assert_eq!(resolved["addressed_comments"][0]["version"], 1);
        assert_eq!(resolved["reopened_comments"], json!({}));

        reopen_comment(&mut db, "retry-comment", 1)?;
        reopen_comment(&mut db, "retry-comment", 1)?;
        let reopened = snapshot(&db)?;
        assert_eq!(reopened["addressed_comments"], json!([]));
        assert_eq!(reopened["reopened_comments"], json!({"retry-comment":1}));
        assert_eq!(committed_versions(&db)?, vec![1]);
        Ok(())
    }

    #[test]
    fn human_replies_survive_retry_reopen_and_revision_changes_in_conversation_order() -> Result<()> {
        let mut db = open(Path::new(":memory:"))?;
        create_document(&mut db, "You", "new", "Delivery", "Keep a retry log.")?;
        let reference =
            json!({"id":"q1","version":1,"excerpt":"retry log","comment":"Who owns it?"});
        record_comment(
            &db,
            DEFAULT_DOC,
            "q1",
            "original-chat",
            "original-turn",
            &reference,
            None,
        )?;
        let first =
            post_human_comment_reply(&mut db, DEFAULT_DOC, "q1", "first", "Can it be automated?")?;
        record_chat_fallback(&db, DEFAULT_DOC, "q1", "The reviewer owns it.")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        post_comment_reply(&tx, DEFAULT_DOC, ("other-chat", "agent-turn"), "codex", "agent-op", "q1", "Yes.")?;
        tx.commit()?;
        assert_eq!(snapshot(&db)?["version"], 1);
        resolve_comment(&db, "q1", 1)?;
        let invalidation = |db: &Connection| -> Result<i64> {
            Ok(db.query_row("SELECT revision FROM artifact_revision WHERE id = 1", [], |row| row.get(0))?)
        };
        let revision = invalidation(&db)?;
        assert_eq!(post_human_comment_reply(&mut db, DEFAULT_DOC, "q1", "first", "Can it be automated?")?, first);
        assert_eq!(invalidation(&db)?, revision);
        assert!(post_human_comment_reply(&mut db, DEFAULT_DOC, "q1", "first", "Different text").is_err());
        assert!(post_human_comment_reply(&mut db, DEFAULT_DOC, "q1", "second", "When?").is_err());
        assert!(post_human_comment_reply(&mut db, "other-doc", "q1", "other", "When?").is_err());

        let draft = propose(
            &mut db,
            "codex",
            "move",
            1,
            vec![Edit {
                target: "body".into(),
                value: json!("Use the escalation board."),
            }],
        )?;
        apply(&mut db, 1, &[draft["proposal_id"].as_i64().unwrap()])?;
        reopen_comment(&mut db, "q1", 1)?;
        let second = post_human_comment_reply(&mut db, DEFAULT_DOC, "q1", "second", "When?")?;
        assert_eq!(second["version"], 2);
        let snap = snapshot(&db)?;
        assert_eq!(snap["version"], 2);
        assert_eq!(snap["comments"][0]["reference"], reference);
        assert_eq!(snap["reopened_comments"]["q1"], 2);
        assert_eq!(
            snap["comment_state_changes"],
            json!([
                {"comment_id":"q1","version":1,"state":"resolved"},
                {"comment_id":"q1","version":2,"state":"reopened"},
            ])
        );
        let replies = snap["addressed_comments"].as_array().unwrap();
        assert_eq!(
            replies
                .iter()
                .map(|r| (&r["author_kind"], &r["source"], &r["reply"]))
                .collect::<Vec<_>>(),
            vec![
                (
                    &json!("human"),
                    &json!("direct"),
                    &json!("Can it be automated?")
                ),
                (
                    &json!("agent"),
                    &json!("chat"),
                    &json!("The reviewer owns it.")
                ),
                (&json!("agent"), &json!("direct"), &json!("Yes.")),
                (&json!("human"), &json!("direct"), &json!("When?")),
            ]
        );
        assert_eq!(
            replies
                .iter()
                .filter(|r| r["version"].as_i64().unwrap() <= 1)
                .count(),
            3
        );
        Ok(())
    }

    #[test]
    fn concurrent_post_retry_and_resolve_serialize() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let path = fixture.path().join("replies.sqlite");
        let mut db = open(&path)?;
        create_document(&mut db, "You", "new", "Delivery", "Keep a retry log.")?;
        record_comment(&db, DEFAULT_DOC, "race", "origin", "turn", &json!({"id":"race"}), None)?;

        let first_db = open(&path)?;
        let retry_db = open(&path)?;
        let resolve_db = open(&path)?;
        let start = std::sync::Barrier::new(3);
        let (first, retry, resolved) = std::thread::scope(|scope| {
            let start = &start;
            let post = |mut db: Connection| {
                scope.spawn(move || {
                    start.wait();
                    post_human_comment_reply(&mut db, DEFAULT_DOC, "race", "same", "One message")
                })
            };
            let first = post(first_db);
            let retry = post(retry_db);
            let resolved = scope.spawn(move || {
                start.wait();
                resolve_comment(&resolve_db, "race", 1)
            });
            (first.join().unwrap(), retry.join().unwrap(), resolved.join().unwrap())
        });
        resolved?;
        let entries = addressed_comments_in(&db, DEFAULT_DOC)?;
        assert_eq!(entries[0]["reply"], Value::Null);
        match (first, retry) {
            (Ok(first), Ok(retry)) => {
                assert_eq!(first, retry);
                assert_eq!(entries.len(), 2);
                assert_eq!(entries[1]["reply_id"], first["reply_id"]);
            }
            (Err(first), Err(retry)) => {
                assert_eq!(entries.len(), 1);
                assert!(first.to_string().contains("Reopen this comment"));
                assert!(retry.to_string().contains("Reopen this comment"));
            }
            result => panic!("Retry must match its original result: {result:?}"),
        }
        Ok(())
    }

    #[test]
    fn legacy_sample_is_hidden_but_an_unsaved_draft_or_a_real_edit_survives() {
        let mut db = open(Path::new(":memory:")).unwrap();
        ensure_document(&db, DEFAULT_DOC, "", "").unwrap();
        db.execute(
            "INSERT INTO doc_versions(doc_id, version, doc, is_repo_revision) VALUES (?, 1, ?, 0)",
            params![DEFAULT_DOC, legacy_artifact::template().to_string()],
        )
        .unwrap();
        assert!(snapshot(&db).unwrap().is_null());
        assert_eq!(snapshot_with_draft(&db, true).unwrap()["version"], 1);
        let id = stage(&mut db, "You", "email", json!("New label"));
        assert_eq!(snapshot(&db).unwrap()["initial_proposal_id"], id);
        apply(&mut db, 1, &[id]).unwrap();
        assert_eq!(snapshot(&db).unwrap()["fields"]["email"], "New label");
    }

    #[test]
    fn human_move_and_agent_label_commit_together_and_retry_returns_version() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let a = stage(&mut db, "You", "router_pos", json!([120, 140]));
        let b = stage(&mut db, "codex", "email_path", json!("Queued email"));
        assert_eq!(apply(&mut db, 1, &[a, b]).unwrap(), 2);
        assert_eq!(apply(&mut db, 1, &[b, a]).unwrap(), 2);
        assert!(apply(&mut db, 1, &[b]).is_err());
        let state = snapshot(&db).unwrap();
        assert_eq!(state["fields"]["router_pos"], json!([120, 140]));
        assert_eq!(state["fields"]["email_path"], "Queued email");
        assert_eq!(
            stage(&mut db, "codex", "email_path", json!("Queued email")),
            b
        );
        assert!(state["pending"].as_array().unwrap().is_empty());
    }

    #[test]
    fn document_creation_commits_validated_version_one_and_retries() -> Result<()> {
        let mut db = open(Path::new(":memory:"))?;
        for (title, body) in [
            (" ", "Valid body"),
            (&"é".repeat(257), "Valid body"),
            ("Valid title", " "),
            ("Valid title", &"x".repeat(512_001)),
            ("Valid title", "```workspace-diagram\n{}\n```"),
        ] {
            assert!(create_document(&mut db, "codex", "create", title, body).is_err());
            assert!(snapshot(&db)?.is_null());
            assert!(document_meta(&db, DEFAULT_DOC)?.is_none());
        }
        let create =
            |db: &mut Connection| create_document(db, "codex", "create", "Example", "First text");
        let first = create(&mut db)?;
        assert_eq!(
            first,
            json!({"status":"committed","version":1,"doc_id":DEFAULT_DOC})
        );
        assert_eq!(first, create(&mut db)?);
        assert!(create_document(&mut db, "codex", "create", "Example", "Different text").is_err());
        assert!(create_document(&mut db, "codex", "other", "Example", "First text").is_err());
        let state = snapshot(&db)?;
        assert_eq!(state["version"], 1);
        assert_eq!(state["is_committed"], true);
        assert_eq!(
            state["fields"],
            json!({"title":"Example","body":"First text"})
        );
        assert_eq!(state["pending"], json!([]));
        assert!(state["initial_proposal_id"].is_null());
        assert_eq!(
            version_history_in(&db, DEFAULT_DOC)?,
            json!([{"version":1,"note":null}])
        );
        assert_eq!(version_in(&db, DEFAULT_DOC, 1)?, state["fields"]);

        let edit = propose(
            &mut db,
            "You",
            "revise",
            1,
            vec![Edit {
                target: "body".into(),
                value: json!("Changed text"),
            }],
        )?;
        assert_eq!(committed_versions(&db)?, vec![1]);
        assert_eq!(
            apply(&mut db, 1, &[edit["proposal_id"].as_i64().unwrap()])?,
            2
        );
        assert_eq!(committed_versions(&db)?, vec![2, 1]);
        assert_eq!(committed_version(&db, 1)?["fields"]["body"], "First text");
        assert_eq!(committed_version(&db, 2)?["fields"]["body"], "Changed text");
        assert_eq!(first, create(&mut db)?);
        assert_eq!(snapshot(&db)?["version"], 2);
        Ok(())
    }

    #[test]
    fn legacy_uncommitted_document_loads_retries_and_can_be_applied() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("legacy.sqlite");
        let draft = create_legacy_document_draft(
            &mut open(&path)?,
            DEFAULT_DOC,
            "codex",
            "draft",
            "Legacy",
            "Saved draft",
        )?;
        let mut db = open(&path)?;
        let state = snapshot(&db)?;
        assert_eq!(state["fields"]["body"], "");
        assert_eq!(state["is_committed"], false);
        assert_eq!(state["initial_proposal_id"], draft["proposal_id"]);
        assert!(committed_versions(&db)?.is_empty());
        assert_eq!(
            create_document(&mut db, "codex", "draft", "Legacy", "Saved draft")?,
            draft
        );
        assert_eq!(
            apply(&mut db, 1, &[draft["proposal_id"].as_i64().unwrap()])?,
            2
        );
        assert_eq!(committed_versions(&db)?, vec![2]);
        assert_eq!(snapshot(&db)?["fields"]["body"], "Saved draft");
        Ok(())
    }

    #[test]
    fn edits_replace_only_pending_human_suggestions_and_are_retryable() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let original = stage(&mut db, "You", "email_path", json!("First proposal"));
        let incoming = stage(
            &mut db,
            "codex",
            "webhook_path",
            json!("Keep this proposal"),
        );
        let edit = || {
            vec![Edit {
                target: "email_path".into(),
                value: json!("Second proposal"),
            }]
        };
        assert!(replace_suggestion(&mut db, "update", 1, edit(), incoming).is_err());

        let updated = replace_suggestion(&mut db, "update", 1, edit(), original).unwrap();
        let id = updated["proposal_id"].as_i64().unwrap();
        assert_ne!(id, original);
        assert_eq!(
            replace_suggestion(&mut db, "update", 1, edit(), original).unwrap(),
            updated
        );
        assert!(replace_suggestion(&mut db, "another-update", 1, edit(), original).is_err());
        assert!(apply(&mut db, 1, &[original]).is_err());
        assert_eq!(apply(&mut db, 1, &[incoming, id]).unwrap(), 2);
        assert!(replace_suggestion(&mut db, "after-commit", 1, edit(), id).is_err());
    }

    #[test]
    fn conflict_rolls_back_whole_batch_and_blocks_stale_overwrite() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let a = stage(&mut db, "You", "email", json!("One"));
        let b = stage(&mut db, "claude", "email", json!("Two"));
        assert!(apply(&mut db, 1, &[a, b]).is_err());
        assert_eq!(
            snapshot(&db).unwrap()["pending"].as_array().unwrap().len(),
            2
        );
        apply(&mut db, 1, &[b]).unwrap();
        assert!(apply(&mut db, 2, &[a]).is_err());
        assert_eq!(snapshot(&db).unwrap()["fields"]["email"], "Two");
        dismiss(&db, a).unwrap();
        dismiss(&db, a).unwrap();
        assert!(dismiss(&db, b).is_err());
        assert_eq!(stage(&mut db, "You", "email", json!("One")), a);
        assert!(snapshot(&db).unwrap()["pending"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(apply(&mut db, 2, &[a]).is_err());
    }
}
