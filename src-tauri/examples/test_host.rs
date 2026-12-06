// Browser integration tests use the production store in a temporary database.
#[allow(dead_code)]
#[path = "../src/diagram.rs"]
mod diagram;
#[allow(dead_code)]
#[path = "../src/review_queue.rs"]
mod review_queue;
#[allow(dead_code)]
#[path = "../src/store.rs"]
mod store;

use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{io, path::Path};

#[derive(Deserialize)]
#[serde(tag = "cmd", content = "args", rename_all = "snake_case")]
enum Request {
    CreateDocument {
        title: String,
        markdown: String,
        op: String,
    },
    Snapshot {
        #[serde(default, rename = "hasLocalDraft")]
        has_local_draft: bool,
    },
    ListVersions {},
    ListVersionHistory {},
    CompareVersions { from: i64, to: i64 },
    ListChanges {},
    CommitChanges {
        head: i64,
        operation: String,
        picks: Vec<review_queue::Pick>,
        #[serde(rename = "revisionNote")]
        revision_note: Option<String>,
    },
    CommitDiagramEdit {
        base: i64,
        operation: String,
        body: String,
        draft: Option<i64>,
    },
    ReadVersion {
        version: i64,
    },
    ReadCopyVersion {
        version: i64,
    },
    ResolveComment {
        #[serde(rename = "commentId")]
        comment_id: String,
        version: i64,
    },
    ReopenComment {
        #[serde(rename = "commentId")]
        comment_id: String,
        #[serde(rename = "resolvedVersion")]
        resolved_version: i64,
    },
    PostCommentReply {
        #[serde(rename = "docId", alias = "doc_id")]
        doc_id: String,
        #[serde(rename = "commentId", alias = "comment_id")]
        comment_id: String,
        #[serde(rename = "operationId", alias = "operation_id")]
        operation_id: String,
        reply: String,
    },
    RecordComment {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "turnId")]
        turn_id: String,
        reference: Value,
    },
    Dismiss {
        id: i64,
    },
    Apply {
        head: i64,
        ids: Vec<i64>,
    },
    Suggest {
        base: i64,
        op: String,
        edits: Vec<store::Edit>,
        author: Option<String>,
        replaces: Option<i64>,
        draft: Option<i64>,
        #[serde(default)]
        comment_replies: Vec<store::CommentReply>,
    },
}

fn main() -> Result<()> {
    let db_path = std::env::args_os()
        .nth(1)
        .ok_or_else(|| anyhow::anyhow!("Missing test database"))?;
    let mut db = store::open(Path::new(&db_path))?;
    let request: Request = serde_json::from_reader(io::stdin().lock())?;
    let result: Value = match request {
        Request::CreateDocument {
            title,
            markdown,
            op,
        } => store::create_document(&mut db, "codex", &op, &title, &markdown)?,
        Request::ListVersions {} => json!(store::committed_versions(&db)?),
        Request::ListVersionHistory {} => store::version_history_in(&db, store::DEFAULT_DOC)?,
        Request::CompareVersions { from, to } => review_queue::compare_versions(&db, store::DEFAULT_DOC, from, to)?,
        Request::ListChanges {} => review_queue::list(&db)?,
        Request::CommitChanges {
            head,
            operation,
            picks,
            revision_note,
        } => json!(review_queue::commit_doc(&mut db, store::DEFAULT_DOC, head, &operation, picks, revision_note.as_deref())?),
        Request::CommitDiagramEdit {
            base,
            operation,
            body,
            draft,
        } => json!(store::commit_diagram_edit(
            &mut db,
            store::DEFAULT_DOC,
            base,
            &operation,
            body,
            draft,
        )?),
        Request::ReadVersion { version } => store::committed_version(&db, version)?,
        Request::ReadCopyVersion { version } => store::revision_for_copy(&db, version)?,
        Request::ResolveComment {
            comment_id,
            version,
        } => {
            store::resolve_comment(&db, &comment_id, version)?;
            Value::Null
        }
        Request::ReopenComment {
            comment_id,
            resolved_version,
        } => {
            store::reopen_comment(&mut db, &comment_id, resolved_version)?;
            Value::Null
        }
        Request::PostCommentReply {
            doc_id,
            comment_id,
            operation_id,
            reply,
        } => store::post_human_comment_reply(&mut db, &doc_id, &comment_id, &operation_id, &reply)?,
        Request::RecordComment {
            session_id,
            turn_id,
            reference,
        } => {
            let comment_id = reference["id"].as_str()
                .ok_or_else(|| anyhow::anyhow!("Missing comment ID"))?;
            let doc_id = reference["docId"].as_str().unwrap_or(store::DEFAULT_DOC);
            store::record_comment(&db, doc_id, comment_id, &session_id, &turn_id, &reference, None)?;
            Value::Null
        }
        Request::Dismiss { id } => {
            store::dismiss(&db, id)?;
            Value::Null
        }
        Request::Snapshot {
            has_local_draft: true,
        } => store::snapshot_with_draft(&db, true)?,
        Request::Snapshot {
            has_local_draft: false,
        } => store::snapshot(&db)?,
        Request::Apply { head, ids } => json!(store::apply(&mut db, head, &ids)?),
        Request::Suggest {
            base,
            op,
            edits,
            author,
            replaces,
            draft,
            comment_replies,
        } => {
            let author = author.as_deref().unwrap_or("You");
            if let Some(previous) = replaces {
                store::replace_suggestion(&mut db, &op, base, edits, previous)?
            } else if let Some(draft) = draft {
                let (draft, fields) = store::edit_draft(&db, author, &op, base, Some(draft))?
                    .ok_or_else(|| anyhow::anyhow!("The draft is unavailable."))?;
                store::propose_draft(
                    &mut db,
                    author,
                    &op,
                    base,
                    draft,
                    fields,
                    edits,
                    comment_replies,
                )?
            } else if comment_replies.is_empty() {
                store::propose(&mut db, author, &op, base, edits)?
            } else {
                store::propose_with_replies(&mut db, author, &op, base, edits, comment_replies)?
            }
        }
    };
    println!("{}", result);
    Ok(())
}
