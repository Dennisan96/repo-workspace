use crate::{session_store, store};
use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) fn tools() -> [Value; 2] {
    let doc_id = super::document_id_schema();
    [
        json!({
            "name":"list_comments",
            "description":"Read review comments on a workspace document, including exact IDs, original questions and anchors, thread origins, resolution state and prior replies.",
            "annotations":{"readOnlyHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","additionalProperties":false,"properties":{"doc_id":doc_id}}
        }),
        json!({
            "name":"reply_to_comment",
            "description":"Post an attributable reply immediately to one review comment without changing the document or its resolution state. For a reply that depends on a proposed edit, attach it to the proposal instead.",
            "annotations":{"readOnlyHint":false,"idempotentHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","required":["comment_id","reply","operation_id"],"additionalProperties":false,"properties":{
                "doc_id":doc_id,
                "comment_id":{"type":"string","description":"Exact comment ID from list_comments or the user's reference."},
                "reply":{"type":"string","minLength":1,"maxLength":4000,"description":"The answer to this comment, in Markdown."},
                "operation_id":{"type":"string","minLength":1,"maxLength":120,"description":"Use a distinct value for each reply in this chat. Reuse the same value only when retrying the same reply."}
            }}
        }),
    ]
}

pub(super) fn call(
    db: &mut Connection,
    author: &str,
    params: &Value,
    (session, run): (&str, &str),
    binding: &session_store::FolderBinding,
) -> Result<Value> {
    let posting = params["name"] == "reply_to_comment";
    let empty = json!({});
    let args = params
        .get("arguments")
        .unwrap_or(&empty)
        .as_object()
        .context("Pass comment tool arguments as an object.")?;
    ensure!(
        args.keys().all(|key| key == "doc_id"
            || (posting && matches!(key.as_str(), "comment_id" | "reply" | "operation_id"))),
        "Unexpected comment tool argument."
    );
    let tx = db.transaction_with_behavior(if posting {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    session_store::require_binding(&tx, session, binding)?;
    let (pinned, progress): (Option<String>, String) = tx
        .query_row(
            "SELECT json_extract(t.intent, '$.documentId'), t.progress
         FROM turn_runs t JOIN chat_heads h ON h.session = t.session AND h.run = t.run
         WHERE t.session = ? AND t.run = ?",
            [session, run],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .context("The agent turn no longer owns this chat.")?;
    let doc_id = super::resolve_document(&tx, &params["arguments"], Some((session, run)))?
        .context("This turn has no pinned document. Supply doc_id.")?;
    // A pinned legacy document may predate repository bindings.
    if !args.contains_key("doc_id") {
        ensure!(
            store::document_meta(&tx, &doc_id)?
                .is_some_and(|doc| doc.repo_path.is_empty() || doc.repo_path == binding.folder),
            "Document is unavailable in this workspace."
        );
    }
    let progress: Value = serde_json::from_str(&progress)?;
    let user_item = &progress["userItem"];
    // The provider can call a tool before its turn-start acknowledgment arrives.
    let submitted = user_item["references"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|reference| {
            let target = reference["docId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .or(pinned.as_deref());
            reference.get("replyToCommentId").is_none()
                && target == Some(doc_id.as_str())
                && reference["id"]
                    .as_str()
                    .is_some_and(store::valid_comment_id)
                && reference["comment"]
                    .as_str()
                    .is_some_and(|comment| !comment.trim().is_empty())
        });
    if !posting {
        return list(&tx, &doc_id, (session, run), submitted, &progress);
    }
    let comment_id = args
        .get("comment_id")
        .and_then(Value::as_str)
        .filter(|id| store::valid_comment_id(id))
        .context("Supply an exact comment ID.")?;
    let operation_id = args
        .get("operation_id")
        .and_then(Value::as_str)
        .context("Supply an operation ID of up to 120 bytes.")?;
    let reply = args
        .get("reply")
        .and_then(Value::as_str)
        .context("Supply a nonempty reply of up to 4000 bytes.")?;
    if let Some(reference) = submitted
        .into_iter()
        .find(|reference| reference["id"] == comment_id)
    {
        store::record_comment(&tx, &doc_id, comment_id, session, run, reference, None)?;
    }
    let receipt = store::post_comment_reply(
        &tx,
        &doc_id,
        (session, run),
        author,
        operation_id,
        comment_id,
        reply,
    )?;
    tx.commit()?;
    Ok(receipt)
}

fn list<'a>(
    db: &Connection,
    doc_id: &str,
    (session, run): (&str, &str),
    submitted: impl Iterator<Item = &'a Value>,
    progress: &Value,
) -> Result<Value> {
    let mut threads = store::document_comments(db, doc_id)?;
    for reference in submitted {
        if !threads
            .iter()
            .any(|thread| thread["reference"]["id"] == reference["id"])
        {
            threads.push(json!({"reference":reference,"sessionId":session,"turnId":run}));
        }
    }
    let reopened = store::reopened_comments_in(db, doc_id)?;
    let mut addresses: HashMap<String, Vec<Value>> = HashMap::new();
    for entry in store::addressed_comments_in(db, doc_id)? {
        if let Some(id) = entry["comment_id"].as_str() {
            addresses.entry(id.to_owned()).or_default().push(entry);
        }
    }
    // A tool call can arrive before the provider's acknowledgment is recorded.
    // Show only the in-flight message to this turn and leave shared replies untouched.
    let pending = &progress["pendingSteer"];
    let messages = [
        (
            (progress["accepted"] != true).then_some(run),
            &progress["userItem"]["references"],
        ),
        (pending["id"].as_str(), &pending["commentFollowups"]),
    ];
    for (turn, references) in messages {
        let Some(turn) = turn else { continue };
        for followup in references
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(store::CommentFollowup::from_reference)
            .filter(|followup| followup.doc_id == doc_id)
        {
            if let Some(entry) = followup.pending_reply(db, session, turn)? {
                let replies = addresses.entry(followup.root_id.to_owned()).or_default();
                let position = followup.after_reply_id.and_then(|after| {
                    replies
                        .iter()
                        .position(|reply| reply["reply_id"].as_i64().is_some_and(|id| id > after))
                });
                replies.insert(position.unwrap_or(replies.len()), entry);
            }
        }
    }
    let comments: Vec<_> = threads
        .into_iter()
        .filter_map(|thread| {
            let id = thread["reference"]["id"].as_str()?;
            let mut entries = addresses.remove(id).unwrap_or_default();
            let resolution = entries
                .iter()
                .find(|entry| entry["reply"].is_null())
                .map(|entry| entry["version"].clone());
            entries.retain(|entry| !entry["reply"].is_null());
            let reopened_version = &reopened[id];
            let state = if resolution.is_some() {
                "resolved"
            } else if !reopened_version.is_null() {
                "reopened"
            } else {
                "open"
            };
            Some(json!({
                "comment_id":id, "reference":thread["reference"], "session_id":thread["sessionId"],
                "turn_id":thread["turnId"], "state":state, "resolved_version":resolution,
                "reopened_version":reopened_version, "replies":entries, "fallback_reply":thread["reply"]
            }))
        })
        .collect();
    Ok(json!({"doc_id":doc_id,"comments":comments}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submitted_followups_are_visible_to_mcp_before_acknowledgment() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut db = session_store::open(root.path())?;
        for doc_id in ["pinned", "original"] {
            store::create_document_in(
                &mut db, doc_id, "/project", "codex", "create", doc_id, "Text",
            )?;
            store::record_comment(
                &db,
                doc_id,
                "root",
                "other-chat",
                "first-turn",
                &json!({"id":"root","docId":doc_id,"comment":"Original question?"}),
                None,
            )?;
        }
        db.execute_batch(
            "INSERT INTO bindings VALUES ('chat', '/project');
             INSERT INTO folder_identities VALUES ('chat', 'identity');
             INSERT INTO chat_heads VALUES ('chat', 1, 'run');",
        )?;
        store::post_human_comment_reply(
            &mut db,
            "original",
            "root",
            "first-answer",
            "Earlier reply",
        )?;
        let mut user_item = json!({"references":[{
            "id":"follow-up","docId":"original","replyToCommentId":"root","comment":"What about this?"
        }]});
        let binding = session_store::FolderBinding {
            folder: "/project".into(),
            identity: "identity".into(),
        };
        session_store::prepare_comment_followups(&db, &mut user_item, &binding, Some("pinned"))?;
        let reference = &user_item["references"][0];
        db.execute(
            "INSERT INTO turn_runs VALUES ('run', 'chat', ?, ?, 1)",
            [
                json!({"documentId":"pinned","folder":"/project"}).to_string(),
                json!({"accepted":false,"userItem":user_item}).to_string(),
            ],
        )?;
        let invoke = |db: &mut Connection, name, arguments| {
            call(
                db,
                "codex",
                &json!({"name":name,"arguments":arguments}),
                ("chat", "run"),
                &binding,
            )
        };
        assert_eq!(
            invoke(&mut db, "list_comments", json!({}))?["comments"][0]["replies"],
            json!([])
        );
        let comments = invoke(&mut db, "list_comments", json!({"doc_id":"original"}))?;
        assert_eq!(comments["comments"].as_array().unwrap().len(), 1);
        let thread = &comments["comments"][0];
        assert_eq!(thread["comment_id"], "root");
        assert_eq!(thread["reference"]["comment"], "Original question?");
        assert_eq!(thread["replies"][0]["reply"], "Earlier reply");
        assert_eq!(thread["replies"][1]["reply"], "What about this?");
        assert_eq!(thread["replies"][1]["pending"], true);
        assert_eq!(store::addressed_comments_in(&db, "original")?.len(), 1);
        assert!(invoke(&mut db, "reply_to_comment", json!({
            "doc_id":"original","comment_id":"follow-up","reply":"Wrong target","operation_id":"wrong"
        })).is_err());
        let answer = invoke(
            &mut db,
            "reply_to_comment",
            json!({
                "doc_id":"original","comment_id":"root","reply":"Agent answer","operation_id":"answer"
            }),
        )?;
        assert_eq!(answer["comment_id"], "root");

        let comments = invoke(&mut db, "list_comments", json!({"doc_id":"original"}))?;
        assert_eq!(comments["comments"][0]["replies"][1]["pending"], true);
        assert_eq!(
            comments["comments"][0]["replies"][2]["reply"],
            "Agent answer"
        );
        // A steer can also be visible while its acknowledgment is pending.
        db.execute(
            "UPDATE turn_runs SET progress = ?",
            [json!({"accepted":true,"userItem":{},
                "pendingSteer":{"id":"steer","commentFollowups":[reference]}})
            .to_string()],
        )?;
        let comments = invoke(&mut db, "list_comments", json!({"doc_id":"original"}))?;
        assert_eq!(comments["comments"][0]["replies"][1]["turn_id"], "steer");
        assert_eq!(store::addressed_comments_in(&db, "original")?.len(), 2);
        store::record_comment(
            &db,
            "original",
            "follow-up",
            "chat",
            "steer",
            reference,
            None,
        )?;
        // The same reference can be present in a resubmitted message.
        let comments = invoke(&mut db, "list_comments", json!({"doc_id":"original"}))?;
        let replies = comments["comments"][0]["replies"].as_array().unwrap();
        assert_eq!(replies.len(), 3);
        assert_eq!(replies[1]["author_kind"], "human");
        assert!(replies[1]["pending"].is_null());
        assert_eq!(replies[2]["reply"], "Agent answer");
        Ok(())
    }

    #[test]
    fn comments_use_the_pinned_document_and_upgrade_existing_workspaces() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut db = session_store::open(root.path())?;
        assert!(session_store::downgrade(root.path())?);
        db.execute_batch("DROP TABLE doc_comment_replies; PRAGMA user_version = 3;")?;
        store::create_document_in(
            &mut db, "original", "/project", "codex", "draft", "Original", "Text",
        )?;
        store::ensure_document(&db, "selected", "/project", "Selected")?;
        store::ensure_document(&db, "foreign", "/elsewhere", "Foreign")?;
        db.execute_batch(
            "INSERT INTO bindings VALUES ('chat', '/project');
             INSERT INTO folder_identities VALUES ('chat', 'identity');
             INSERT INTO chat_heads VALUES ('chat', 1, 'run');",
        )?;
        session_store::set_active_doc(&db, "chat", "selected")?;
        db.execute(
            "INSERT INTO turn_runs VALUES ('run', 'chat', ?, ?, 0)",
            [
                json!({"documentId":"original","folder":"/project"}).to_string(),
                json!({"userItem":{"references":[{"id":"q1","docId":"original","comment":"Why?"}]}}).to_string(),
            ],
        )?;
        session_store::ensure_schema(&db)?;
        let binding = session_store::FolderBinding {
            folder: "/project".into(),
            identity: "identity".into(),
        };
        let mut invoke = |name, arguments| {
            call(
                &mut db,
                "codex",
                &json!({"name":name,"arguments":arguments}),
                ("chat", "run"),
                &binding,
            )
        };
        let list = invoke("list_comments", json!({}))?;
        assert_eq!(list["doc_id"], "original");
        assert_eq!(list["comments"][0]["comment_id"], "q1");
        assert!(invoke("list_comments", json!({"doc_id":"foreign"})).is_err());
        assert_eq!(
            invoke("list_comments", json!({"doc_id":"selected"}))?["comments"],
            json!([])
        );
        let payload = json!({"comment_id":"q1","reply":"Because.","operation_id":"reply"});
        let posted = invoke("reply_to_comment", payload.clone())?;
        assert_eq!(posted["turn_id"], "run");
        assert_eq!(invoke("reply_to_comment", payload)?, posted);
        assert_eq!(
            invoke("list_comments", json!({}))?["comments"][0]["replies"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            session_store::active_doc_id(&db, "chat")?.as_deref(),
            Some("selected")
        );
        db.execute(
            "UPDATE chat_heads SET run = 'new-run' WHERE session = 'chat'",
            [],
        )?;
        assert!(call(
            &mut db,
            "codex",
            &json!({"name":"list_comments"}),
            ("chat", "run"),
            &binding
        )
        .is_err());
        Ok(())
    }
}
