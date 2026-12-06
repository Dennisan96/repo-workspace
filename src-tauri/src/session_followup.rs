use crate::{
    session_images, session_management,
    session_store::{self, PendingSteer, Status, Submission, Turn},
    store,
};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

const MAX_QUEUED: usize = 16;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub after_run: String,
    pub draft_version: String,
    pub submission: Submission,
}

pub enum SteerSource {
    Draft {
        version: String,
        submission: Box<Submission>,
    },
    Queued(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Replacement {
    draft_version: String,
    submission: Submission,
}

pub struct Queued {
    pub submission: Submission,
    pub attempt_run: Option<String>,
    pub blocked: Option<String>,
    pub steer_for_run: Option<String>,
    after_run: String,
    position: i64,
    stored_submission: String,
    draft: Value,
}

impl Queued {
    fn sending(&self, turn: Option<&Turn>) -> bool {
        turn.is_some_and(|turn| {
            let id = &self.submission.run_id;
            (turn.state.active()
                && (self.attempt_run.as_ref() == Some(&turn.run_id)
                    || turn
                        .pending_steer
                        .as_ref()
                        .is_some_and(|pending| &pending.id == id)))
                || (turn.steered_stop
                    && (turn.state.active()
                        || turn.state == Status::Interrupted
                        || turn.state == Status::Completed)
                    && self.steer_for_run.as_ref() == Some(&turn.run_id))
        })
    }

    pub fn claim<'a>(&'a self, next_run: &'a str, mode: Dispatch) -> Claim<'a> {
        Claim {
            queued: self,
            next_run,
            mode,
        }
    }
}

#[derive(Clone, Copy)]
pub enum Dispatch {
    Automatic,
    Send,
    Resume,
}

pub struct Claim<'a> {
    queued: &'a Queued,
    next_run: &'a str,
    mode: Dispatch,
}

impl Claim<'_> {
    pub fn record(&self, db: &Connection, session: &str) -> Result<()> {
        let item = self.queued;
        let id = &item.submission.run_id;
        if !matches!(self.mode, Dispatch::Send) {
            ensure!(
                head_id(db, session)?.as_ref() == Some(id),
                "The queue order changed."
            );
        }
        if matches!(self.mode, Dispatch::Automatic) {
            ensure!(
                paused_reason(db, session)?.is_none(),
                "The queue is paused."
            );
        }
        ensure!(
            db.execute(
                "UPDATE session_followups SET attempt_run=?, blocked=NULL
                 WHERE session=? AND run_id=? AND attempt_run IS ? AND submission=?
                   AND blocked IS ?",
                params![
                    self.next_run,
                    session,
                    id,
                    item.attempt_run,
                    item.stored_submission,
                    item.blocked
                ],
            )? == 1,
            "The queued message changed. Review it before sending."
        );
        if matches!(self.mode, Dispatch::Resume) {
            unpause(db, session)?;
        }
        Ok(())
    }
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

fn prepare_item(
    db: &Connection,
    session: &str,
    submission: &mut Submission,
    draft: &Value,
) -> Result<()> {
    session_store::require_binding(db, session, &submission.binding)?;
    validate_item(submission)?;
    crate::workspace::ensure_id(&submission.run_id)?;
    let ids = |value: &Value| {
        items(value)
            .iter()
            .map(|image| image["id"].clone())
            .collect::<Vec<_>>()
    };
    ensure!(
        ids(&draft["images"]) == ids(&submission.user_item["images"]),
        "The image attachments changed. Review them before sending."
    );
    if !items(&draft["images"]).is_empty() {
        submission.user_item["images"] = draft["images"].clone();
    }
    session_images::require_available(db, session, &submission.user_item)
}

fn require_unsubmitted_draft(turn: Option<&Turn>, version: &str) -> Result<()> {
    ensure!(
        turn.and_then(|turn| turn.pending_steer.as_ref())
            .and_then(|pending| pending.draft_version.as_deref())
            != Some(version),
        "This draft is being steered."
    );
    Ok(())
}

pub fn enqueue(db: &mut Connection, session: &str, mut request: Request) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    let snapshot = session_store::read(&tx, session)?;
    ensure!(
        snapshot
            .turn
            .as_ref()
            .is_some_and(|turn| turn.run_id == request.after_run && turn.state.active()),
        "The current turn ended. Your draft is ready to send."
    );
    let draft = session_store::read_session_draft(&tx, session, None)?;
    ensure!(
        draft["version"] == request.draft_version,
        "The draft changed. Review it before queueing."
    );
    require_unsubmitted_draft(snapshot.turn.as_ref(), &request.draft_version)?;
    let (count, position): (usize, i64) = tx.query_row(
        "SELECT count(*), coalesce(max(position),0)+1 FROM session_followups WHERE session=?",
        [session],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    ensure!(count < MAX_QUEUED, "Queue up to 16 messages per session.");
    prepare_item(&tx, session, &mut request.submission, &draft)?;
    session_images::set_draft(&tx, session, &request.submission.user_item, false)?;
    insert(
        &tx,
        session,
        position,
        &request.after_run,
        &request.submission,
        &draft,
    )?;
    clear_draft(&tx, session)?;
    finish(tx, session, json!({}))
}

pub fn prepare_steer(
    db: &Connection,
    session: &str,
    turn: &Turn,
    source: SteerSource,
    harness: &str,
    interrupt: bool,
) -> Result<(Submission, Option<String>)> {
    session_management::require_open(db, session)?;
    let (submission, draft, version) = match source {
        SteerSource::Draft {
            version,
            mut submission,
        } => {
            let draft = session_store::read_session_draft(db, session, None)?;
            ensure!(
                draft["version"] == version,
                "The draft changed. Review it before steering."
            );
            prepare_item(db, session, &mut submission, &draft)?;
            ensure!(
                queued(db, session, Some(&submission.run_id))?.is_none(),
                "This message is already queued."
            );
            (*submission, Some(draft), Some(version))
        }
        SteerSource::Queued(id) => {
            let item = editable(ordered(db, session)?, &id, Some(turn))?;
            session_store::require_binding(db, session, &item.submission.binding)?;
            (item.submission, None, None)
        }
    };
    ensure!(
        submission.harness == harness,
        "The running turn uses a different agent."
    );
    if interrupt {
        ensure!(
            !submission.prompt.trim_start().starts_with('/'),
            "Send Claude slash commands in a new turn."
        );
    }
    for field in ["model", "permissionMode"] {
        let value = &submission.settings[field];
        let effective = turn
            .settings
            .as_ref()
            .and_then(|settings| settings.get(field))
            .filter(|value| !value.is_null());
        ensure!(
            value.is_null()
                || value == effective.unwrap_or(&turn.requested_settings[field])
                || (field == "model" && value == &turn.requested_settings[field]),
            "Model and permission changes require a new turn."
        );
    }
    if interrupt || draft.is_none() {
        let position: i64 = db.query_row(
            "SELECT coalesce(min(position),0)-1 FROM session_followups WHERE session=?",
            [session],
            |row| row.get(0),
        )?;
        if let Some(draft) = draft {
            let count: usize = db.query_row(
                "SELECT count(*) FROM session_followups WHERE session=?",
                [session],
                |row| row.get(0),
            )?;
            ensure!(count < MAX_QUEUED, "Queue up to 16 messages per session.");
            insert(db, session, position, &turn.run_id, &submission, &draft)?;
            session_images::set_draft(db, session, &submission.user_item, false)?;
            clear_draft(db, session)?;
        }
        db.execute(
            "UPDATE session_followups SET position=?, steer_for_run=? WHERE session=? AND run_id=?",
            params![
                position,
                interrupt.then_some(&turn.run_id),
                session,
                submission.run_id
            ],
        )?;
        if interrupt {
            unpause(db, session)?;
        }
    }
    Ok((submission, version))
}

pub fn accept_steer(db: &Connection, session: &str, pending: &PendingSteer) -> Result<()> {
    if let Some(version) = &pending.draft_version {
        if session_store::read_session_draft(db, session, None)?["version"] == *version {
            clear_draft(db, session)?;
        }
    } else {
        db.execute(
            "DELETE FROM session_followups WHERE session=? AND run_id=?",
            (session, &pending.id),
        )?;
    }
    Ok(())
}

pub fn cancel_steer_stop(db: &Connection, session: &str, run: &str) -> Result<()> {
    db.execute(
        "UPDATE session_followups SET steer_for_run=NULL WHERE session=? AND steer_for_run=?",
        (session, run),
    )?;
    pause(
        db,
        session,
        "The preceding turn was stopped. Your queued messages are saved.",
    )
}

fn clear_draft(db: &Connection, session: &str) -> Result<()> {
    save_draft(
        db,
        session,
        &json!({"text":"","references":[],"textId":"initial"}),
    )
}

fn insert(
    db: &Connection,
    session: &str,
    position: i64,
    after_run: &str,
    submission: &Submission,
    draft: &Value,
) -> Result<()> {
    ensure!(
        db.execute(
            "INSERT OR IGNORE INTO session_followups
             (session,run_id,position,after_run,submission,draft,created_at) VALUES (?,?,?,?,?,?,?)",
            params![session, submission.run_id, position, after_run, serde_json::to_string(submission)?, draft.to_string(), store::now_ms()],
        )? == 1,
        "This queued message ID has already been used."
    );
    Ok(())
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn ordered(db: &Connection, session: &str) -> Result<Vec<Queued>> {
    let mut query = db.prepare(
        "SELECT submission,draft,after_run,position,attempt_run,blocked,steer_for_run FROM session_followups
         WHERE session=? ORDER BY position",
    )?;
    let mut rows = query.query([session])?;
    let mut queue = Vec::new();
    while let Some(row) = rows.next()? {
        let stored_submission: String = row.get(0)?;
        queue.push(Queued {
            submission: serde_json::from_str(&stored_submission)?,
            stored_submission,
            draft: serde_json::from_str(&row.get::<_, String>(1)?)?,
            after_run: row.get(2)?,
            position: row.get(3)?,
            attempt_run: row.get(4)?,
            blocked: row.get(5)?,
            steer_for_run: row.get(6)?,
        });
    }
    Ok(queue)
}

fn head_id(db: &Connection, session: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT run_id FROM session_followups WHERE session=? ORDER BY position LIMIT 1",
            [session],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn queued(db: &Connection, session: &str, id: Option<&str>) -> Result<Option<Queued>> {
    Ok(ordered(db, session)?
        .into_iter()
        .find(|item| id.is_none_or(|id| item.submission.run_id == id)))
}

pub fn automatic_sessions(root: &Path) -> Result<Vec<String>> {
    let db = session_store::open(root)?;
    let mut query = db.prepare(
        "SELECT DISTINCT q.session FROM session_followups q LEFT JOIN session_management m USING(session)
         LEFT JOIN session_queue_state p USING(session)
         WHERE p.session IS NULL AND m.archived_at IS NULL AND m.deleted_at IS NULL",
    )?;
    let rows = query.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn paused_reason(db: &Connection, session: &str) -> Result<Option<String>> {
    // Archiving marks queued rows directly. Surface that pause for the entire tray.
    Ok(db.query_row(
        "SELECT coalesce(
            (SELECT paused_reason FROM session_queue_state WHERE session=?1),
            (SELECT blocked FROM session_followups WHERE session=?1 AND blocked IS NOT NULL ORDER BY position LIMIT 1)
         )", [session], |row| row.get(0),
    )?)
}

pub fn failure_reason(status: Status) -> Option<&'static str> {
    match status {
        Status::Failed | Status::Interrupted => {
            Some("The preceding turn did not complete. Your queued messages are saved.")
        }
        Status::Uncertain => {
            Some("Delivery is uncertain. Review the last turn before resuming the queue.")
        }
        _ => None,
    }
}

pub fn pause(db: &Connection, session: &str, reason: &str) -> Result<()> {
    db.execute(
        "INSERT INTO session_queue_state SELECT ?,? WHERE EXISTS(SELECT 1 FROM session_followups WHERE session=?)
         ON CONFLICT(session) DO UPDATE SET paused_reason=excluded.paused_reason",
        (session, reason, session),
    )?;
    Ok(())
}

fn unpause(db: &Connection, session: &str) -> Result<()> {
    db.execute("DELETE FROM session_queue_state WHERE session=?", [session])?;
    db.execute(
        "UPDATE session_followups SET blocked=NULL WHERE session=? AND blocked IS NOT NULL",
        [session],
    )?;
    Ok(())
}

pub fn unpause_active(db: &mut Connection, session: &str, revision: i64) -> Result<bool> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current = session_store::read(&tx, session)?;
    if current.revision != revision || !current.active() {
        return Ok(false);
    }
    unpause(&tx, session)?;
    tx.commit()?;
    Ok(true)
}

pub fn block(
    db: &mut Connection,
    session: &str,
    item: &Queued,
    revision: i64,
    reason: &str,
) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let id = &item.submission.run_id;
    if head_id(&tx, session)?.as_ref() == Some(id)
        && session_store::read(&tx, session)?.revision == revision
        && tx.execute(
            "UPDATE session_followups SET blocked=? WHERE session=? AND run_id=? AND attempt_run IS ? AND submission=?",
            params![reason,session,id,item.attempt_run,item.stored_submission],
        )? == 1
    {
        pause(&tx, session, reason)?;
    }
    tx.commit()?;
    Ok(())
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueView {
    followup: Value,
    queue: Vec<Value>,
    queue_paused_reason: Option<String>,
}

pub fn add_to_snapshot(db: &Connection, session: &str, value: &mut Value) -> Result<()> {
    let view = view(db, session)?;
    if !view.queue.is_empty() || !value.is_null() {
        let Value::Object(fields) = serde_json::to_value(view)? else {
            unreachable!("queue view is an object");
        };
        if value.is_null() {
            *value = Value::Object(fields);
        } else {
            value
                .as_object_mut()
                .context("Chat snapshot is not an object.")?
                .extend(fields);
        }
    }
    Ok(())
}

pub fn view(db: &Connection, session: &str) -> Result<QueueView> {
    // Read the queue and turn together so a newly accepted item cannot still appear to be sending.
    let tx = db.unchecked_transaction()?;
    let queued_items = ordered(&tx, session)?;
    if queued_items.is_empty() {
        return Ok(QueueView::default());
    }
    let turn = tx
        .query_row(
            "SELECT r.progress FROM chat_heads h JOIN turn_runs r ON r.run=h.run WHERE h.session=?",
            [session],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|raw| serde_json::from_str::<Turn>(&raw))
        .transpose()?;
    let paused = paused_reason(&tx, session)?;
    let queue = queued_items.into_iter().map(|item| {
        let sending = item.sending(turn.as_ref());
        let user = &item.submission.user_item;
        let refs = items(&user["references"]);
        json!({
            "id":item.submission.run_id,
            "text":item.draft["text"],
            "displayText":user["displayText"].as_str().or_else(||user["text"].as_str()),
            "images":items(&user["images"]),
            "referenceCount":refs.iter().filter(|item| !unsent_feedback(item)).count(),
            "commentCount":refs.iter().filter(|item| unsent_feedback(item)).count(),
            "skillCount":item.submission.skills.len(),
            "sending":sending,
            "settings":item.submission.settings,
            "reason":item.blocked.or_else(|| {
                (item.attempt_run.is_some() && !sending)
                    .then(|| "Delivery was interrupted. Review the last turn before sending again.".to_owned())
            }),
        })
    }).collect::<Vec<_>>();
    tx.commit()?;
    Ok(QueueView {
        followup: queue.first().cloned().unwrap_or(Value::Null),
        queue,
        queue_paused_reason: paused,
    })
}

fn finish(tx: rusqlite::Transaction<'_>, session: &str, mut response: Value) -> Result<Value> {
    response["draft"] = session_store::read_session_draft(&tx, session, None)?;
    tx.commit()?;
    Ok(response)
}

fn save_draft(db: &Connection, session: &str, draft: &Value) -> Result<()> {
    let version: String =
        db.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))?;
    session_store::save_session_draft(
        db,
        session,
        draft["text"].as_str().unwrap_or_default(),
        draft["textId"].as_str().unwrap_or("initial"),
        &draft["references"],
        &version,
        items(&draft["skills"]),
    )
}

fn editable(queue: Vec<Queued>, id: &str, turn: Option<&Turn>) -> Result<Queued> {
    let item = queue
        .into_iter()
        .find(|item| item.submission.run_id == id)
        .context("The queued message changed.")?;
    ensure!(
        !item.sending(turn),
        "The queued message is already sending."
    );
    Ok(item)
}

pub fn edit(db: &mut Connection, session: &str, id: &str, text: &str) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    let turn = session_store::read(&tx, session)?.turn;
    let mut item = editable(ordered(&tx, session)?, id, turn.as_ref())?;
    let user = &mut item.submission.user_item;
    let refs = items(&user["references"]);
    let has_images = !items(&user["images"]).is_empty();
    let instruction = text.trim();
    let display = if !instruction.is_empty() {
        instruction
    } else if refs.iter().any(is_review_item) {
        "Review the queued items below."
    } else if has_images && !refs.is_empty() {
        "Review the attached image content."
    } else {
        ""
    };
    let formatted = if refs.is_empty() {
        ensure!(
            !instruction.is_empty() || has_images,
            "Enter a message before saving."
        );
        if instruction.is_empty() {
            "Review the attached image content.".to_owned()
        } else {
            instruction.to_owned()
        }
    } else {
        let old = user["displayText"].as_str().unwrap_or_default();
        let context = user["text"].as_str().unwrap_or_default();
        let context = if old.is_empty() {
            context
        } else {
            context
                .strip_prefix(old)
                .and_then(|suffix| suffix.strip_prefix("\n\n"))
                .context("The queued document context could not be read.")?
        };
        if display.is_empty() {
            context.to_owned()
        } else {
            format!("{display}\n\n{context}")
        }
    };
    user["displayText"] = json!(display);
    user["text"] = json!(formatted);
    if user.get("title").is_some() && !instruction.is_empty() {
        user["title"] = json!(instruction);
    }
    item.submission.prompt = formatted;
    item.draft["text"] = json!(text);
    tx.execute(
        "UPDATE session_followups SET submission=?,draft=? WHERE session=? AND run_id=?",
        params![
            serde_json::to_string(&item.submission)?,
            item.draft.to_string(),
            session,
            id
        ],
    )?;
    tx.commit()?;
    Ok(Value::Null)
}

pub fn reorder(
    db: &mut Connection,
    session: &str,
    id: &str,
    before: Option<&str>,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    let turn = session_store::read(&tx, session)?.turn;
    let mut queue = ordered(&tx, session)?;
    let index = queue
        .iter()
        .position(|item| item.submission.run_id == id)
        .context("The queued message changed.")?;
    ensure!(
        !queue[index].sending(turn.as_ref()),
        "The queued message is already sending."
    );
    if before != Some(id) {
        let item = queue.remove(index);
        let index = if let Some(before) = before {
            let index = queue
                .iter()
                .position(|item| item.submission.run_id == before)
                .context("The destination changed.")?;
            ensure!(
                !queue[index].sending(turn.as_ref()),
                "The destination is already sending."
            );
            index
        } else {
            queue.len()
        };
        queue.insert(index, item);
        for (position, item) in queue.iter().enumerate() {
            tx.execute(
                "UPDATE session_followups SET position=? WHERE session=? AND run_id=?",
                params![position as i64 + 1, session, item.submission.run_id],
            )?;
        }
    }
    tx.commit()?;
    Ok(Value::Null)
}

pub fn restore_draft(
    db: &mut Connection,
    session: &str,
    id: &str,
    swap: bool,
    replacement: Option<Replacement>,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    let turn = session_store::read(&tx, session)?.turn;
    let item = editable(ordered(&tx, session)?, id, turn.as_ref())?;
    let draft = session_store::read_session_draft(&tx, session, None)?;
    if !draft["text"].as_str().unwrap_or_default().trim().is_empty()
        || ["references", "images", "skills"]
            .iter()
            .any(|field| !items(&draft[field]).is_empty())
    {
        let mut replacement = replacement
            .filter(|_| swap)
            .context("Your composer has a draft. Swap it with the queued message.")?;
        ensure!(
            draft["version"] == replacement.draft_version,
            "The draft changed. Review it before swapping."
        );
        require_unsubmitted_draft(turn.as_ref(), &replacement.draft_version)?;
        prepare_item(&tx, session, &mut replacement.submission, &draft)?;
        session_images::set_draft(&tx, session, &replacement.submission.user_item, false)?;
        insert(
            &tx,
            session,
            item.position,
            &item.after_run,
            &replacement.submission,
            &draft,
        )?;
    }
    session_images::set_draft(&tx, session, &item.submission.user_item, true)?;
    save_draft(&tx, session, &item.draft)?;
    delete(&tx, session, &item)?;
    finish(tx, session, json!({}))
}

fn delete(db: &Connection, session: &str, item: &Queued) -> Result<()> {
    db.execute(
        "DELETE FROM session_followups WHERE session=? AND run_id=?",
        (session, &item.submission.run_id),
    )?;
    session_images::delete_if_unused(db, session, &item.submission.user_item)
}

fn is_review_item(reference: &Value) -> bool {
    reference["comment"]
        .as_str()
        .is_some_and(|text| !text.is_empty())
        || reference["suggestion"].is_object()
}

fn unsent_feedback(reference: &Value) -> bool {
    is_review_item(reference) && reference["reused"] != true
}

fn tokens(text: &str) -> impl Iterator<Item = (usize, usize, u64)> + '_ {
    text.match_indices("[@").filter_map(|(start, _)| {
        let end = start + 2 + text[start + 2..].find(']')?;
        Some((start, end + 1, text[start + 2..end].parse().ok()?))
    })
}

fn restore_feedback(draft: &mut Value, refs: &[Value]) -> Vec<Value> {
    let mut retained: HashSet<_> = refs
        .iter()
        .filter(|item| unsent_feedback(item))
        .filter_map(|item| item["number"].as_u64())
        .collect();
    // Unsent comments can link to other references from the queued message.
    while {
        let size = retained.len();
        let linked: Vec<_> = refs
            .iter()
            .filter(|item| {
                item["number"]
                    .as_u64()
                    .is_some_and(|number| retained.contains(&number))
            })
            .flat_map(|item| {
                tokens(item["comment"].as_str().unwrap_or_default()).map(|(_, _, number)| number)
            })
            .collect();
        retained.extend(linked);
        size != retained.len()
    } {}
    let mut current = items(&draft["references"]).to_vec();
    let mut numbers = HashMap::new();
    let mut added = Vec::new();
    for item in refs {
        let Some(old) = item["number"]
            .as_u64()
            .filter(|number| retained.contains(number))
        else {
            continue;
        };
        if let Some(existing) = current.iter().find(|existing| existing["id"] == item["id"]) {
            if let Some(number) = existing["number"].as_u64() {
                numbers.insert(old, number);
            }
            continue;
        }
        let mut item = item.clone();
        let number = current.len() as u64 + 1;
        numbers.insert(old, number);
        item["number"] = json!(number);
        current.push(item);
        added.push(current.len() - 1);
    }
    for &index in &added {
        let item = &mut current[index];
        if let Some(comment) = item["comment"].as_str() {
            let mut rewritten = String::new();
            let mut cursor = 0;
            for (start, end, old) in tokens(comment) {
                if let Some(number) = numbers.get(&old) {
                    rewritten.push_str(&comment[cursor..start]);
                    rewritten.push_str(&format!("[@{number}]"));
                    cursor = end;
                }
            }
            rewritten.push_str(&comment[cursor..]);
            item["comment"] = json!(rewritten);
        }
    }
    let restored = added
        .into_iter()
        .map(|index| current[index].clone())
        .collect();
    draft["references"] = json!(current);
    restored
}

pub fn remove(db: &mut Connection, session: &str, id: Option<&str>) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    let turn = session_store::read(&tx, session)?.turn;
    let queue = ordered(&tx, session)?;
    let removed = if let Some(id) = id {
        vec![editable(queue, id, turn.as_ref())?]
    } else {
        queue
            .into_iter()
            .filter(|item| !item.sending(turn.as_ref()))
            .collect()
    };
    let mut draft = session_store::read_session_draft(&tx, session, None)?;
    let mut feedback = Vec::new();
    for item in &removed {
        feedback.extend(restore_feedback(
            &mut draft,
            items(&item.draft["references"]),
        ));
        delete(&tx, session, item)?;
    }
    if !feedback.is_empty() {
        save_draft(&tx, session, &draft)?;
    }
    finish(
        tx,
        session,
        json!({
            "removedDrafts":removed.into_iter().map(|item| item.draft).collect::<Vec<_>>(),
            "restoredReferences":feedback,
        }),
    )
}
