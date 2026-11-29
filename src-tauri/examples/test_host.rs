// Browser integration tests use the production store in a temporary database.
// Its --harness mode exercises the production stdio transport with a test project.
#[allow(dead_code)]
#[path = "../src/diagram.rs"]
mod diagram;
#[path = "../src/harness.rs"]
mod harness;
#[path = "../src/review_queue.rs"]
mod review_queue;
#[path = "../src/store.rs"]
mod store;

use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::Path,
};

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
    ListChanges {},
    CommitChanges {
        head: i64,
        operation: String,
        picks: Vec<review_queue::Pick>,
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
    let args: Vec<_> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--harness") {
        anyhow::ensure!(
            args.len() == 8 || args.len() == 9,
            "Expected executable, folder, app, database, harness and run id"
        );
        let mut session = harness::launch(
            Path::new(&args[2]),
            Path::new(&args[3]),
            Path::new(&args[4]),
            Path::new(&args[5]),
            &args[6],
            args.get(8).cloned(),
            &args[7],
            &args[7],
            |event| {
                writeln!(io::stdout().lock(), "{event}")?;
                Ok(())
            },
        )?;
        anyhow::ensure!(session.run_id == args[7]);
        for line in io::stdin().lock().lines() {
            writeln!(session.writer, "{}", line?)?;
            session.writer.flush()?;
        }
        return Ok(());
    }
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
        Request::ListChanges {} => review_queue::list(&db)?,
        Request::CommitChanges {
            head,
            operation,
            picks,
        } => json!(review_queue::commit(&mut db, head, &operation, picks)?),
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
