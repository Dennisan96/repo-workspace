use crate::{session_store, store};
use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Operation {
    Rename { title: String },
    Archive,
    Restore,
    Delete,
}

pub fn require_open(db: &Connection, session: &str) -> Result<()> {
    let (archived, deleted) = db.query_row(
        "SELECT archived_at IS NOT NULL, deleted_at IS NOT NULL
         FROM (SELECT ? AS session) LEFT JOIN session_management USING(session)",
        [session],
        |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
    )?;
    ensure!(!deleted, "This session was deleted.");
    ensure!(!archived, "Restore this archived session to send messages.");
    Ok(())
}

pub fn is_deleted(db: &Connection, session: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_management WHERE session=? AND deleted_at IS NOT NULL)",
        [session],
        |row| row.get(0),
    )?)
}

pub fn manage(root: &Path, session: &str, operation: Operation) -> Result<Value> {
    let mut db = session_store::open(root)?;
    let _owner = match operation {
        Operation::Archive | Operation::Delete => {
            let claim = session_store::lock(root, session)?.context(
                "Finish the current turn or return from the terminal to manage this session.",
            )?;
            let snapshot = session_store::recover_locked(&mut db, root, session)?;
            ensure!(
                !snapshot.native_handoff,
                "Return from the terminal before archiving or deleting this session."
            );
            Some(claim)
        }
        _ => None,
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let exists = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_catalog WHERE session=?)",
        [session],
        |row| row.get::<_, bool>(0),
    )?;
    ensure!(exists, "This session is no longer available.");
    match operation {
        Operation::Rename { title } => {
            let title = title.trim();
            ensure!(
                !title.is_empty()
                    && title.chars().take(101).count() <= 100
                    && !title.chars().any(char::is_control),
                "Enter a session name from 1 to 100 characters."
            );
            tx.execute(
                "INSERT INTO session_management(session, title) VALUES (?, ?)
                 ON CONFLICT(session) DO UPDATE SET title=excluded.title",
                (session, title),
            )?;
        }
        Operation::Archive | Operation::Restore => {
            let time = matches!(operation, Operation::Archive).then(store::now_ms);
            tx.execute(
                "INSERT INTO session_management(session, archived_at) VALUES (?, ?)
                 ON CONFLICT(session) DO UPDATE SET archived_at=excluded.archived_at",
                (session, time),
            )?;
            if time.is_some() {
                tx.execute(
                    "UPDATE session_followups SET blocked=coalesce(blocked,?)
                     WHERE session=? AND attempt_run IS NULL",
                    (
                        "Your queued message was paused when this session was archived.",
                        session,
                    ),
                )?;
            }
        }
        Operation::Delete => {
            tx.execute(
                "INSERT INTO session_management(session, deleted_at) VALUES (?, ?)
                 ON CONFLICT(session) DO UPDATE SET title=NULL, archived_at=NULL, deleted_at=excluded.deleted_at",
                (session, store::now_ms()),
            )?;
            for (table, column) in [
                ("chat_heads", "session"),
                ("turn_runs", "session"),
                ("unread_completions", "session"),
                ("chat_records", "session"),
                ("transcripts", "session"),
                ("bindings", "session"),
                ("artifact_paths", "session"),
                ("folder_identities", "session"),
                ("session_documents", "session_id"),
                ("session_catalog", "session"),
                ("session_drafts", "session_id"),
                ("pending_submissions", "session_id"),
                ("doc_review_state", "session_id"),
                ("legacy_session_artifacts", "session_id"),
                ("session_images", "session"),
                ("session_visuals", "session"),
                ("session_agent_settings", "session"),
                ("session_followups", "session"),
                ("diagram_preview_widths", "session"),
            ] {
                tx.execute(&format!("DELETE FROM {table} WHERE {column}=?"), [session])?;
            }
            tx.execute(
                "DELETE FROM workspace_prefs WHERE key='activeSession' AND value=?",
                [session],
            )?;
            tx.commit()?;
            let trace = root.join("session-events").join(format!("{session}.jsonl"));
            if let Err(error) = std::fs::remove_file(trace) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("Could not remove deleted session trace: {error}");
                }
            }
            return Ok(json!({"deleted":true}));
        }
    }
    let state = tx.query_row(
        "SELECT coalesce(sm.title,nullif(sc.generated_title, ''),sc.title), sm.title IS NOT NULL, sm.archived_at,
                sm.title IS NULL AND nullif(sc.generated_title, '') IS NOT NULL
         FROM session_catalog sc LEFT JOIN session_management sm USING(session) WHERE sc.session=?",
        [session],
        |row| {
            Ok(json!({
                "title":row.get::<_, String>(0)?,
                "customTitle":row.get::<_, bool>(1)?,
                "archivedAt":row.get::<_, Option<i64>>(2)?,
                "generatedTitle":row.get::<_, bool>(3)?,
            }))
        },
    )?;
    tx.commit()?;
    Ok(state)
}
