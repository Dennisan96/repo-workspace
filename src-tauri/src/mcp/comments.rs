use crate::{session_store, store};
use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) fn tools() -> [Value; 2] {
    let doc_id = json!({"type":"string","minLength":1,"description":"Exact workspace document ID. Omit to use the document pinned to this turn."});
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

fn resolve_doc(
    db: &Connection,
    session: &str,
    binding: &session_store::FolderBinding,
    requested: Option<&str>,
    pinned: Option<&str>,
) -> Result<String> {
    let id = requested
        .or(pinned)
        .context("This turn has no pinned document. Supply doc_id.")?;
    let doc =
        store::document_meta(db, id)?.context("Document is unavailable in this workspace.")?;
    // Legacy documents with no recorded folder are visible only through the turn or chat attachment.
    ensure!(
        doc.repo_path == binding.folder
            || (doc.repo_path.is_empty()
                && (pinned == Some(id)
                    || session_store::session_doc_ids(db, session)?
                        .iter()
                        .any(|attached| attached == id))),
        "Document is unavailable in this workspace."
    );
    Ok(id.to_owned())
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
    let requested = args
        .get("doc_id")
        .map(|id| {
            id.as_str()
                .filter(|id| !id.trim().is_empty())
                .context("Supply a document ID.")
        })
        .transpose()?;
    let tx = db.transaction_with_behavior(if posting {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    })?;
    session_store::require_binding(&tx, session, binding)?;
    let (pinned, user_item): (Option<String>, String) = tx
        .query_row(
            "SELECT json_extract(t.intent, '$.documentId'), json_extract(t.progress, '$.userItem')
         FROM turn_runs t JOIN chat_heads h ON h.session = t.session AND h.run = t.run
         WHERE t.session = ? AND t.run = ?",
            [session, run],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .context("The agent turn no longer owns this chat.")?;
    let doc_id = resolve_doc(&tx, session, binding, requested, pinned.as_deref())?;
    let user_item: Value = serde_json::from_str(&user_item)?;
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
            target == Some(doc_id.as_str())
                && reference["id"]
                    .as_str()
                    .is_some_and(store::valid_comment_id)
                && reference["comment"]
                    .as_str()
                    .is_some_and(|comment| !comment.trim().is_empty())
        });
    if !posting {
        return list(&tx, &doc_id, (session, run), submitted);
    }
    let comment_id = args
        .get("comment_id")
        .and_then(Value::as_str)
        .filter(|id| store::valid_comment_id(id))
        .context("Supply an exact comment ID.")?;
    let operation_id = args
        .get("operation_id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty() && id.len() <= 120)
        .context("Supply an operation ID of up to 120 bytes.")?;
    let reply = args
        .get("reply")
        .and_then(Value::as_str)
        .filter(|reply| !reply.trim().is_empty() && reply.len() <= 4000)
        .context("Supply a nonempty reply of up to 4000 bytes.")?;
    if let Some(reference) = submitted
        .into_iter()
        .find(|reference| reference["id"] == comment_id)
    {
        store::record_comment(&tx, &doc_id, comment_id, session, run, reference, None)?;
    }
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM doc_comments WHERE doc_id = ? AND comment_id = ?)",
        [&doc_id, comment_id],
        |row| row.get(0),
    )?;
    ensure!(
        exists,
        "Comment is unavailable on this document. Call list_comments for its exact IDs."
    );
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
    use std::path::Path;

    #[test]
    fn comments_use_the_pinned_document_and_upgrade_existing_workspaces() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        session_store::ensure_schema(&db)?;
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
                json!({"documentId":"original"}).to_string(),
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
