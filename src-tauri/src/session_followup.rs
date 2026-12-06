use crate::{
    session_images, session_management,
    session_store::{self, Submission},
};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub after_run: String,
    pub draft_version: String,
    pub submission: Submission,
}

pub struct Queued {
    pub submission: Submission,
    pub after_run: String,
    pub attempt_run: Option<String>,
    pub blocked: Option<String>,
}

impl Queued {
    pub fn claim<'a>(&'a self, next_run: &'a str) -> Claim<'a> {
        Claim {
            queued_run: &self.submission.run_id,
            previous_attempt: self.attempt_run.as_deref(),
            next_run,
        }
    }
}

pub struct Claim<'a> {
    queued_run: &'a str,
    previous_attempt: Option<&'a str>,
    next_run: &'a str,
}

impl Claim<'_> {
    pub fn record(&self, db: &Connection, session: &str) -> Result<()> {
        ensure!(
            db.execute(
                "UPDATE session_followups SET attempt_run=?, blocked=NULL
                 WHERE session=? AND run_id=? AND attempt_run IS ?",
                params![
                    self.next_run,
                    session,
                    self.queued_run,
                    self.previous_attempt
                ],
            )? == 1,
            "The queued message changed. Review it before sending."
        );
        Ok(())
    }
}

pub fn enqueue(db: &mut Connection, session: &str, mut request: Request) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    session_store::require_binding(&tx, session, &request.submission.binding)?;
    validate_item(&request.submission)?;
    crate::workspace::ensure_id(&request.submission.run_id)?;
    let snapshot = session_store::read(&tx, session)?;
    ensure!(
        snapshot
            .turn
            .as_ref()
            .is_some_and(|turn| turn.run_id == request.after_run
                && turn.state.active()
                && turn.accepted),
        "The current turn ended. Your draft is ready to send."
    );
    let draft = session_store::read_session_draft(&tx, session, None)?;
    ensure!(
        draft["version"] == request.draft_version,
        "The draft changed. Review it before queueing."
    );
    let items = |value: &Value| {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|image| image["id"].as_str().map(str::to_owned))
            .collect::<Vec<_>>()
    };
    let images = &draft["images"];
    ensure!(
        items(images) == items(&request.submission.user_item["images"]),
        "The image attachments changed. Review them before queueing."
    );
    if images.as_array().is_some_and(|entries| !entries.is_empty()) {
        request.submission.user_item["images"] = images.clone();
    }
    ensure!(
        tx.execute(
            "INSERT OR IGNORE INTO session_followups
             (session,run_id,after_run,submission,draft) VALUES (?,?,?,?,?)",
            params![
                session,
                request.submission.run_id,
                request.after_run,
                serde_json::to_string(&request.submission)?,
                draft.to_string()
            ],
        )? == 1,
        "This session already has a queued message."
    );
    session_images::set_draft(&tx, session, &request.submission.user_item, false)?;
    tx.execute(
        "UPDATE session_drafts SET text='', text_id='initial', references_json='[]', skills_json='[]',
         version=lower(hex(randomblob(16))) WHERE session_id=?",
        [session],
    )?;
    let response = json!({
        "draft":session_store::read_session_draft(&tx,session,None)?,
        "followup":view(&tx,session)?,
    });
    tx.commit()?;
    Ok(response)
}

pub fn validate_item(submission: &Submission) -> Result<()> {
    ensure!(
        !submission.prompt.trim().is_empty()
            && submission.user_item["id"] == submission.run_id
            && submission.user_item["kind"] == "user"
            && submission.user_item["text"].is_string()
            && submission.commands.is_array(),
        "Invalid agent turn."
    );
    Ok(())
}

pub fn queued(db: &Connection, session: &str) -> Result<Option<Queued>> {
    let row: Option<(String, String, Option<String>, Option<String>)> = db.query_row(
        "SELECT submission,after_run,attempt_run,blocked FROM session_followups WHERE session=?",
        [session], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)),
    ).optional()?;
    row.map(|(submission, after_run, attempt_run, blocked)| {
        Ok(Queued {
            submission: serde_json::from_str(&submission)?,
            after_run,
            attempt_run,
            blocked,
        })
    })
    .transpose()
}

pub fn automatic_sessions(root: &Path) -> Result<Vec<String>> {
    let db = session_store::open(root)?;
    let mut query = db.prepare(
        "SELECT q.session FROM session_followups q LEFT JOIN session_management m USING(session)
         WHERE q.attempt_run IS NULL AND q.blocked IS NULL AND m.archived_at IS NULL",
    )?;
    let rows = query.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn block(db: &Connection, session: &str, run: &str, error: &str) -> Result<()> {
    db.execute(
        "UPDATE session_followups SET blocked=? WHERE session=? AND run_id=? AND attempt_run IS NULL",
        params![error,session,run],
    )?;
    Ok(())
}

pub fn view(db: &Connection, session: &str) -> Result<Value> {
    type Row = (
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let row: Option<Row> = db
        .query_row(
            "SELECT q.run_id,q.submission,q.after_run,q.attempt_run,q.blocked,r.run,
                json_extract(r.progress,'$.state')
         FROM session_followups q
         LEFT JOIN chat_heads h ON h.session=q.session
         LEFT JOIN turn_runs r ON r.run=h.run WHERE q.session=?",
            [session],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some((id, submission, after, attempt, blocked, active_run, state)) = row else {
        return Ok(Value::Null);
    };
    let submission: Submission = serde_json::from_str(&submission)?;
    let active = matches!(
        state.as_deref(),
        Some("starting" | "running" | "awaiting_input")
    );
    let sending = active && attempt.is_some() && attempt == active_run;
    let reason = blocked.or_else(|| {
        if attempt.is_some() && !sending {
            Some("Delivery was interrupted. Review the last turn before sending again.".to_owned())
        } else if !active
            && (active_run.as_deref() != Some(after.as_str())
                || state.as_deref() != Some("completed"))
        {
            Some("The preceding turn did not complete. Your follow-up is saved.".to_owned())
        } else {
            None
        }
    });
    Ok(json!({
        "id":id,
        "text":submission.user_item["displayText"].as_str().or_else(|| submission.user_item["text"].as_str()),
        "images":submission.user_item.get("images"),
        "sending":sending,
        "reason":reason,
    }))
}

pub fn restore_draft(db: &mut Connection, session: &str, id: &str) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    let Some(queued) = queued(&tx, session)? else {
        return Ok(Value::Null);
    };
    let current = session_store::read(&tx, session)?;
    ensure!(
        !current.turn.as_ref().is_some_and(|turn| turn.state.active()
            && queued.attempt_run.as_deref() == Some(turn.run_id.as_str())),
        "The queued message is already sending."
    );
    ensure!(
        queued.submission.run_id == id,
        "The queued message changed. Review it before restoring."
    );
    let draft = session_store::read_session_draft(&tx, session, None)?;
    let empty_items = |field: &str| draft[field].as_array().is_none_or(Vec::is_empty);
    ensure!(
        draft["text"].as_str().unwrap_or_default().is_empty()
            && empty_items("references")
            && empty_items("images"),
        "Your composer already has a draft. Clear it before moving the queued message back."
    );
    let original = tx.query_row(
        "SELECT draft FROM session_followups WHERE session=? AND run_id=?",
        (session, id),
        |row| row.get::<_, String>(0),
    )?;
    let original: Value = serde_json::from_str(&original)?;
    let version: String =
        tx.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))?;
    session_store::save_session_draft(
        &tx,
        session,
        original["text"]
            .as_str()
            .context("Queued text is unavailable.")?,
        original["textId"].as_str().unwrap_or("initial"),
        &original["references"],
        &version,
        original["skills"].as_array().map_or(&[], Vec::as_slice),
    )?;
    session_images::set_draft(&tx, session, &queued.submission.user_item, true)?;
    tx.execute(
        "DELETE FROM session_followups WHERE session=? AND run_id=?",
        (session, id),
    )?;
    let draft = session_store::read_session_draft(&tx, session, None)?;
    tx.commit()?;
    Ok(draft)
}
