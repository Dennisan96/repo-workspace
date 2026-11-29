use anyhow::{anyhow, ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    harness::{self, Session},
    store, trace,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::{
    collections::HashMap,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Default)]
pub struct Workspace {
    repo: Option<PathBuf>,
    db: Option<PathBuf>,
    session: Option<Session>,
}
pub type Shared = Mutex<HashMap<String, Workspace>>;

fn with<T>(
    state: &Shared,
    id: &str,
    f: impl FnOnce(&mut Workspace) -> Result<T>,
) -> Result<T, String> {
    ensure_id(id).map_err(|e| e.to_string())?;
    let mut sessions = state.lock().map_err(|e| e.to_string())?;
    f(sessions.entry(id.to_owned()).or_default()).map_err(|e| e.to_string())
}
fn ensure_id(id: &str) -> Result<()> {
    ensure!(
        id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
        "Invalid session ID"
    );
    Ok(())
}
fn folders(dir: &Path) -> Result<rusqlite::Connection> {
    std::fs::create_dir_all(dir)?;
    let db = rusqlite::Connection::open(dir.join("session-folders.sqlite"))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS chats(session TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bindings(session TEXT PRIMARY KEY, folder TEXT NOT NULL); CREATE TABLE IF NOT EXISTS transcripts(session TEXT PRIMARY KEY, screen TEXT NOT NULL); CREATE TABLE IF NOT EXISTS artifact_paths(session TEXT,folder TEXT,db TEXT NOT NULL,PRIMARY KEY(session,folder))",
    )?;
    Ok(db)
}
fn resolve_folder(path: &Path) -> Result<PathBuf> {
    let expanded = match path.strip_prefix("~") {
        Ok(rest) => {
            PathBuf::from(std::env::var_os("HOME").context("Home folder unavailable")?).join(rest)
        }
        Err(_) => path.to_owned(),
    };
    let folder = expanded
        .canonicalize()
        .with_context(|| format!("Could not open folder {}", path.display()))?;
    ensure!(folder.is_dir(), "{} is not a folder", path.display());
    Ok(folder)
}

fn list_folders(path: &Path) -> Result<Value> {
    let folder = resolve_folder(path)?;
    let mut names = Vec::new();
    for entry in std::fs::read_dir(&folder)? {
        let entry = entry?;
        if let Some(name) = entry.file_name().to_str() {
            if !name.starts_with('.') && entry.path().is_dir() {
                names.push(name.to_owned());
            }
        }
    }
    names.sort_by_cached_key(|name| name.to_lowercase());
    Ok(json!({"path": folder, "parent": folder.parent(), "folders": names}))
}

fn bind_folder(w: &mut Workspace, root: &Path, id: &str, folder: &Path) -> Result<String> {
    ensure!(!w.running()?, "This session is running");
    let repo = resolve_folder(folder)?;
    let mut registry = folders(root)?;
    let path = repo
        .to_str()
        .ok_or_else(|| anyhow!("Folder name is not valid UTF-8"))?
        .to_owned();
    let hash = format!("{:x}", Sha256::digest(repo.as_os_str().as_encoded_bytes()));
    let tx = registry.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let filename = artifact_file(&tx, root, id, &path, &hash)?;
    let db = root.join(filename);
    store::open(&db)?;
    tx.execute("INSERT OR REPLACE INTO bindings VALUES (?,?)", [id, &path])?;
    tx.commit()?;
    w.db = Some(db);
    w.repo = Some(repo);
    Ok(path)
}
// Old releases kept one database per repository. An existing binding retains
// that database; new sessions in the same folder get their own empty store.
fn artifact_file(
    registry: &rusqlite::Transaction,
    root: &Path,
    id: &str,
    path: &str,
    hash: &str,
) -> Result<String> {
    use rusqlite::OptionalExtension;
    let saved: Option<String> = registry
        .query_row(
            "SELECT db FROM artifact_paths WHERE session=? AND folder=?",
            [id, path],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(file) = saved {
        return Ok(file);
    }
    let legacy = format!("{hash}.sqlite");
    let old_binding:bool=registry.query_row("SELECT EXISTS(SELECT 1 FROM bindings WHERE session=? AND folder=?) OR NOT EXISTS(SELECT 1 FROM bindings WHERE folder=? UNION ALL SELECT 1 FROM artifact_paths WHERE folder=?)",[id,path,path,path],|r|r.get(0))?;
    let filename = if old_binding && root.join(&legacy).is_file() {
        legacy
    } else {
        format!("{id}-{hash}.sqlite")
    };
    registry.execute(
        "INSERT INTO artifact_paths VALUES (?,?,?)",
        [id, path, &filename],
    )?;
    Ok(filename)
}
impl Workspace {
    fn db(&self) -> Result<rusqlite::Connection> {
        store::connect(
            self.db
                .as_deref()
                .ok_or_else(|| anyhow!("Open a repository first"))?,
        )
    }
    pub fn running(&mut self) -> Result<bool> {
        if let Some(s) = &mut self.session {
            if s.child.try_wait()?.is_none() {
                return Ok(true);
            }
        }
        self.session = None;
        Ok(false)
    }
}
fn binary(name: &str) -> Result<PathBuf> {
    ensure!(matches!(name, "claude" | "codex"), "Unknown harness");
    let mut dirs: Vec<_> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(Path::new(&home).join(".local/bin"));
    }
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    dirs.into_iter()
        .map(|d| d.join(name))
        .find(|p| p.is_file())
        .ok_or_else(|| anyhow!("Install {name} and make its executable available on PATH."))
}

#[derive(Deserialize)]
#[serde(
    tag = "command",
    content = "args",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    ListFolders {
        path: PathBuf,
    },
    BindFolder {
        path: PathBuf,
    },
    UseFolder {
        source_id: String,
    },
    SaveChat {
        data: String,
    },
    ReadChat {},
    ReadScreen {},
    ListExternalSessions {
        harness: String,
        cursor: Option<String>,
    },
    ReadExternalSession {
        harness: String,
        upstream_id: String,
        cursor: Option<String>,
    },
    Snapshot {
        has_local_draft: Option<bool>,
    },
    ListVersions {},
    ListChanges {},
    CommitChanges {
        head: i64,
        operation: String,
        picks: Vec<crate::review_queue::Pick>,
    },
    ReadVersion {
        version: i64,
    },
    ResolveComment {
        comment_id: String,
        version: i64,
    },
    Suggest {
        base: i64,
        op: String,
        edits: Vec<store::Edit>,
        replaces: Option<i64>,
        draft: Option<i64>,
    },
    Dismiss {
        id: i64,
    },
    Apply {
        head: i64,
        ids: Vec<i64>,
    },
    TraceUi {
        run_id: Option<String>,
        event: String,
        detail: Value,
    },
    Start {
        run_id: String,
        harness: String,
        resume: Option<String>,
    },
    WriteHarness {
        run_id: String,
        message: Value,
    },
    StopHarness {
        run_id: String,
    },
}

pub struct ExternalSessionRequest {
    folder: PathBuf,
    harness: String,
    upstream_id: Option<String>,
    cursor: Option<String>,
}

impl ExternalSessionRequest {
    pub fn run(self) -> Result<Value, String> {
        let folder = &self.folder;
        let cursor = self.cursor.as_deref();
        let result = (|| match (self.harness.as_str(), self.upstream_id.as_deref()) {
            ("codex", None) => crate::codex_sessions::list(&binary("codex")?, folder, cursor),
            ("codex", Some(id)) => {
                crate::codex_sessions::read(&binary("codex")?, folder, id, cursor)
            }
            ("claude", None) => crate::claude_sessions::list(folder, cursor),
            ("claude", Some(id)) => crate::claude_sessions::read(folder, id, cursor),
            _ => Err(anyhow!("Unknown harness")),
        })();
        result.map_err(|err| err.to_string())
    }
}

pub fn external_session_request(
    state: &Shared,
    session_id: &str,
    command: &Command,
) -> Option<Result<ExternalSessionRequest, String>> {
    let (harness, upstream_id, cursor) = match command {
        Command::ListExternalSessions { harness, cursor } => (harness, None, cursor),
        Command::ReadExternalSession {
            harness,
            upstream_id,
            cursor,
        } => (harness, Some(upstream_id.clone()), cursor),
        _ => return None,
    };
    Some(with(state, session_id, |w| {
        let folder = w.repo.as_ref().context("Choose a folder first")?.clone();
        Ok(ExternalSessionRequest {
            folder,
            harness: harness.clone(),
            upstream_id,
            cursor: cursor.clone(),
        })
    }))
}

pub fn dispatch(
    root: &Path,
    state: &Shared,
    session_id: &str,
    request: Command,
    emit: impl Fn(Value) -> Result<()> + Send + 'static,
) -> Result<Value, String> {
    with(state, session_id, |w| match request {
        Command::ListExternalSessions { .. } | Command::ReadExternalSession { .. } => Err(anyhow!(
            "Session discovery requires an external session reader"
        )),
        Command::ListFolders { path } => list_folders(&path),
        Command::BindFolder { path } => Ok(json!(bind_folder(w, root, session_id, &path)?)),
        Command::UseFolder { source_id } => {
            let path: String = folders(root)?.query_row(
                "SELECT folder FROM bindings WHERE session=?",
                [source_id],
                |r| r.get(0),
            )?;
            Ok(json!(bind_folder(w, root, session_id, Path::new(&path))?))
        }
        Command::SaveChat { data } => {
            folders(root)?.execute(
                "INSERT OR REPLACE INTO chats VALUES (?,?)",
                [session_id, &data],
            )?;
            Ok(Value::Null)
        }
        Command::ReadChat {} | Command::ReadScreen {} => {
            let query = if matches!(request, Command::ReadChat {}) {
                "SELECT data FROM chats WHERE session=?"
            } else {
                "SELECT screen FROM transcripts WHERE session=?"
            };
            let data: Option<String> = folders(root)?
                .query_row(query, [session_id], |r| r.get(0))
                .optional()?;
            Ok(json!(data))
        }
        Command::Snapshot { has_local_draft } => {
            store::snapshot_with_draft(&w.db()?, has_local_draft.unwrap_or(false))
        }
        Command::ListVersions {} => Ok(json!(store::committed_versions(&w.db()?)?)),
        Command::ListChanges {} => crate::review_queue::list(&w.db()?),
        Command::CommitChanges {
            head,
            operation,
            picks,
        } => Ok(json!(crate::review_queue::commit(
            &mut w.db()?,
            head,
            &operation,
            picks
        )?)),
        Command::ReadVersion { version } => store::committed_version(&w.db()?, version),
        Command::ResolveComment {
            comment_id,
            version,
        } => {
            store::resolve_comment(&w.db()?, &comment_id, version)?;
            Ok(Value::Null)
        }
        Command::Suggest {
            base,
            op,
            edits,
            replaces,
            draft,
        } => {
            let mut db = w.db()?;
            if let Some(previous) = replaces {
                store::replace_suggestion(&mut db, &op, base, edits, previous)
            } else if let Some(draft) = draft {
                let (draft, fields) = store::edit_draft(&db, "You", &op, base, Some(draft))?
                    .ok_or_else(|| anyhow!("The draft is unavailable."))?;
                store::propose_draft(&mut db, "You", &op, base, draft, fields, edits, Vec::new())
            } else {
                store::propose(&mut db, "You", &op, base, edits)
            }
        }
        Command::Dismiss { id } => {
            store::dismiss(&w.db()?, id)?;
            Ok(Value::Null)
        }
        Command::Apply { head, ids } => Ok(json!(store::apply(&mut w.db()?, head, &ids)?)),
        Command::TraceUi {
            run_id,
            event,
            detail,
        } => {
            trace::Trace::new(root, session_id, run_id.as_deref())?.record(&event, detail)?;
            Ok(Value::Null)
        }
        Command::Start {
            run_id,
            harness,
            resume,
        } => {
            ensure_id(&run_id)?;
            if let Some(id) = &resume {
                if harness == "codex" {
                    ensure!(
                        !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control),
                        "Invalid Codex session ID"
                    );
                } else {
                    ensure_id(id)?;
                }
            }
            ensure!(!w.running()?, "Another turn is active in this chat");
            let db =
                w.db.as_ref()
                    .ok_or_else(|| anyhow!("Choose a folder first"))?;
            let app = std::env::current_exe()?;
            let trace = trace::Trace::new(db.parent().unwrap(), session_id, Some(&run_id))?;
            trace.note(
                "harness.start",
                json!({"harness":harness,"resuming":resume.is_some()}),
            );
            w.session = Some(harness::launch(
                &binary(&harness)?,
                w.repo.as_ref().unwrap(),
                &app,
                db,
                &harness,
                resume,
                session_id,
                &run_id,
                move |event| {
                    if let Some(m) = event.get("message") {
                        trace.wire("harness.receive", m)
                    } else {
                        trace.note("harness.exit", json!({"error":event["error"]}))
                    }
                    emit(event)
                },
            )?);

            Ok(Value::Null)
        }
        Command::WriteHarness { run_id, message } => {
            let session = w
                .session
                .as_mut()
                .filter(|s| s.run_id == run_id)
                .ok_or_else(|| anyhow!("Turn has ended"))?;
            if let Some(root) = w.db.as_deref().and_then(Path::parent) {
                if let Ok(t) = trace::Trace::new(root, session_id, Some(&run_id)) {
                    t.wire("harness.send", &message);
                }
            }
            serde_json::to_writer(&mut session.writer, &message)?;
            session.writer.write_all(b"\n")?;
            session.writer.flush()?;

            Ok(Value::Null)
        }
        Command::StopHarness { run_id } => {
            if w.session.as_ref().is_some_and(|s| s.run_id == run_id) {
                w.session.take();
            }
            Ok(Value::Null)
        }
    })
}
