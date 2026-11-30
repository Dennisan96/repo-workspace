use anyhow::{anyhow, ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    code_evidence, diagram_preview,
    harness::{self, Session},
    repo_markdown, store, trace,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Default)]
pub struct Workspace {
    repo: Option<PathBuf>,
    folder_identity: Option<String>,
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
    db.execute_batch("CREATE TABLE IF NOT EXISTS folder_identities(session TEXT PRIMARY KEY, identity TEXT NOT NULL)")?;
    Ok(db)
}

fn saved_chats(root: &Path) -> Result<Value> {
    let db = folders(root)?;
    let mut query = db.prepare(
        "SELECT c.session, b.folder, json_extract(c.data, '$.harness'),
                json_extract(c.data, '$.remote'), json_extract(c.data, '$.external'),
                coalesce(nullif(json_extract(c.data, '$.title'), ''),
                    (SELECT coalesce(json_extract(item.value, '$.displayText'), json_extract(item.value, '$.text'))
                     FROM json_each(c.data, '$.items') AS item
                     WHERE json_extract(item.value, '$.kind') = 'user' ORDER BY item.key LIMIT 1)),
                json_extract(c.data, '$.documentOnly'), json_extract(c.data, '$.repositoryDocument')
         FROM chats AS c JOIN bindings AS b ON c.session = b.session
         WHERE json_valid(c.data) ORDER BY c.rowid DESC",
    )?;
    let mut rows = query.query([])?;
    let mut chats = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let title: Option<String> = row.get(5)?;
        let Some(title) = title.filter(|title| !title.trim().is_empty()) else {
            continue;
        };
        let harness: Option<String> = row.get(2)?;
        let harness = harness.or_else(|| recorded_harness(root, &id));
        let Some(harness) = harness.filter(|name| matches!(name.as_str(), "codex" | "claude"))
        else {
            continue;
        };
        let folder: String = row.get(1)?;
        let upstream: Option<String> = row.get(3)?;
        let external: Option<bool> = row.get(4)?;
        let document_only: Option<bool> = row.get(6)?;
        let repo_document: Option<bool> = row.get(7)?;
        let title: String = title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(70)
            .collect();
        chats.push(json!({"id":id,"title":title,"folder":folder,"harness":harness,
            "upstreamId":upstream,"external":external.unwrap_or(false),"started":!document_only.unwrap_or(false),
            "repoDocument":repo_document.unwrap_or(false),"nativeChat":true,"draft":""}));
    }
    Ok(json!(chats))
}

fn recorded_harness(root: &Path, id: &str) -> Option<String> {
    ensure_id(id).ok()?;
    let path = root.join("session-events").join(format!("{id}.jsonl"));
    let trace = BufReader::new(File::open(path).ok()?);
    trace.lines().map_while(Result::ok).find_map(|line| {
        let entry: Value = serde_json::from_str(&line).ok()?;
        if matches!(
            entry["event"].as_str(),
            Some("harness.start" | "chat.submit")
        ) {
            return entry["detail"]["harness"].as_str().map(str::to_owned);
        }
        None
    })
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

fn folder_identity(path: &Path) -> Result<String> {
    ensure!(
        path.canonicalize()? == path,
        "The session folder has moved."
    );
    let metadata = path.metadata()?;
    ensure!(metadata.is_dir(), "The session folder is unavailable.");
    Ok(format!("{}:{}", metadata.dev(), metadata.ino()))
}

fn require_folder(path: &Path, identity: &str) -> Result<()> {
    ensure!(
        folder_identity(path).is_ok_and(|actual| actual == identity),
        "The session folder is unavailable or has changed."
    );
    Ok(())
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

fn bind_folder(
    w: &mut Workspace,
    root: &Path,
    id: &str,
    folder: &Path,
    expected: Option<&str>,
) -> Result<String> {
    ensure!(!w.running()?, "This session is running");
    let repo = resolve_folder(folder)?;
    let identity = folder_identity(&repo)?;
    ensure!(
        expected.is_none_or(|value| repo == folder && identity == value),
        "The session folder is unavailable or has changed."
    );
    let mut registry = folders(root)?;
    let path = repo
        .to_str()
        .ok_or_else(|| anyhow!("Folder name is not valid UTF-8"))?
        .to_owned();
    let hash = format!("{:x}", Sha256::digest(repo.as_os_str().as_encoded_bytes()));
    let tx = registry.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let previous: Option<String> = tx.query_row(
        "SELECT a.db FROM bindings AS b JOIN artifact_paths AS a ON b.session=a.session AND b.folder=a.folder
         WHERE b.session=? AND b.folder!=?",
        [id, &path], |row| row.get(0),
    ).optional()?;
    if let Some(previous) = previous
        .map(|name| root.join(name))
        .filter(|path| path.is_file())
    {
        ensure!(
            !repo_markdown::is_bound(&store::open(&previous)?)?,
            "This chat has a repository document. Start a new chat to select a different folder."
        );
    }
    let filename = artifact_file(&tx, root, id, &path, &hash)?;
    let db = root.join(filename);
    diagram_preview::initialize(&store::open(&db)?)?;
    tx.execute("INSERT OR REPLACE INTO bindings VALUES (?,?)", [id, &path])?;
    tx.execute(
        "INSERT OR REPLACE INTO folder_identities VALUES (?,?)",
        [id, &identity],
    )?;
    tx.commit()?;
    w.db = Some(db);
    w.repo = Some(repo);
    w.folder_identity = Some(identity);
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
// An empty per-repository store from older releases can still be shared
// by several legacy chats. Migrate only the chat importing a new document.
fn open_repository_document(
    root: &Path,
    w: &mut Workspace,
    session_id: &str,
    path: &str,
    harness: &str,
) -> Result<Value> {
    ensure!(
        !w.running()?,
        "Wait for the agent turn to finish before opening a document."
    );
    ensure!(
        matches!(harness, "codex" | "claude"),
        "Unknown coding agent"
    );
    let repo = w.markdown_repo()?;
    let mut registry = folders(root)?;
    let tx = registry.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let folder: String = tx.query_row(
        "SELECT folder FROM bindings WHERE session=?",
        [session_id],
        |row| row.get(0),
    )?;
    ensure!(
        w.folder()?.to_str() == Some(folder.as_str()),
        "The selected folder changed. Reopen Repository documents."
    );

    let mut db = w.db()?;
    let legacy_name = format!("{:x}.sqlite", Sha256::digest(folder.as_bytes()));
    let legacy = db
        .path()
        .and_then(|path| Path::new(path).file_name())
        .is_some_and(|name| name == legacy_name.as_str());
    let destination = if legacy && store::can_create_artifact(&db)? {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let file = format!("{session_id}-repository-{nonce}.sqlite");
        let copy = root.join(&file);
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&copy)?;
        Some((file, copy))
    } else {
        None
    };
    let import = (|| {
        if let Some((file, copy)) = &destination {
            db.execute(
                "VACUUM INTO ?",
                [copy.to_str().context("App data path is not UTF-8")?],
            )?;
            db = store::open(copy)?;
            tx.execute(
                "UPDATE artifact_paths SET db=? WHERE session=? AND folder=?",
                [file, session_id, &folder],
            )?;
        }
        let result = repo_markdown::open(&mut db, &repo, path)?;
        let chat = json!({"documentOnly":true,"repositoryDocument":true,
            "harness":harness,"title":result["title"],"items":[]});
        tx.execute(
            "INSERT OR IGNORE INTO chats VALUES (?,?)",
            [session_id, &chat.to_string()],
        )?;
        tx.commit()?;
        Ok(result)
    })();
    drop(db);
    if let Some((_, copy)) = destination {
        if import.is_ok() {
            w.db = Some(copy);
        } else {
            let _ = fs::remove_file(copy);
        }
    }
    import
}

impl Workspace {
    fn folder(&self) -> Result<&Path> {
        let folder = self.repo.as_deref().context("Choose a folder first")?;
        let identity = self
            .folder_identity
            .as_deref()
            .context("The session folder is unavailable or has changed.")?;
        require_folder(folder, identity)?;
        Ok(folder)
    }

    fn markdown_repo(&self) -> Result<repo_markdown::Repository> {
        let folder = self.folder()?;
        repo_markdown::Repository::open(folder, self.folder_identity.as_deref().unwrap())
    }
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
    ListRepoDocuments {},
    OpenRepoDocument {
        path: String,
        harness: String,
    },
    RepoDocumentStatus {},
    SaveRepoDocument {
        path: String,
        version: i64,
    },
    ReconcileRepoDocument {
        version: i64,
        observed: Option<String>,
        choice: repo_markdown::Resolution,
    },
    ListCodeFiles {},
    InspectCodeFile {
        path: String,
    },
    CaptureCodeEvidence {
        path: String,
        revision: code_evidence::Revision,
        start_line: Option<usize>,
        end_line: Option<usize>,
        symbol: Option<String>,
    },
    OpenCodeEvidence {
        id: String,
    },
    SaveChat {
        data: String,
    },
    ListSavedChats {},
    ReadChat {},
    ReadScreen {},
    ListClaudeCommands {},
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
    TakeDiagramPreview {
        run_id: String,
    },
    FinishDiagramPreview {
        run_id: String,
        id: String,
        preview: Option<diagram_preview::Preview>,
        error: Option<String>,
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
    ReadCopyVersion {
        version: i64,
    },
    ResolveComment {
        comment_id: String,
        version: i64,
    },
    ReopenComment {
        comment_id: String,
        resolved_version: i64,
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

pub struct ProviderRequest {
    folder: PathBuf,
    identity: String,
    kind: ProviderQuery,
}

enum ProviderQuery {
    ClaudeCommands,
    ExternalSessions {
        harness: String,
        upstream_id: Option<String>,
        cursor: Option<String>,
    },
}

impl ProviderRequest {
    pub fn run(self) -> Result<Value, String> {
        let folder = &self.folder;
        require_folder(folder, &self.identity).map_err(|err| err.to_string())?;
        let result = (|| match self.kind {
            ProviderQuery::ClaudeCommands => {
                crate::claude_commands::list(&binary("claude")?, folder)
            }
            ProviderQuery::ExternalSessions {
                harness,
                upstream_id,
                cursor,
            } => {
                let cursor = cursor.as_deref();
                match (harness.as_str(), upstream_id.as_deref()) {
                    ("codex", None) => {
                        crate::codex_sessions::list(&binary("codex")?, folder, cursor)
                    }
                    ("codex", Some(id)) => {
                        crate::codex_sessions::read(&binary("codex")?, folder, id, cursor)
                    }
                    ("claude", None) => crate::claude_sessions::list(folder, cursor),
                    ("claude", Some(id)) => crate::claude_sessions::read(folder, id, cursor),
                    _ => Err(anyhow!("Unknown harness")),
                }
            }
        })();
        result.map_err(|err| err.to_string())
    }
}

pub fn provider_request(
    state: &Shared,
    session_id: &str,
    command: &Command,
) -> Option<Result<ProviderRequest, String>> {
    let kind = match command {
        Command::ListClaudeCommands {} => ProviderQuery::ClaudeCommands,
        Command::ListExternalSessions { harness, cursor } => ProviderQuery::ExternalSessions {
            harness: harness.clone(),
            upstream_id: None,
            cursor: cursor.clone(),
        },
        Command::ReadExternalSession {
            harness,
            upstream_id,
            cursor,
        } => ProviderQuery::ExternalSessions {
            harness: harness.clone(),
            upstream_id: Some(upstream_id.clone()),
            cursor: cursor.clone(),
        },
        _ => return None,
    };
    Some(with(state, session_id, |w| {
        let folder = w.folder()?.to_owned();
        let identity = w.folder_identity.clone().unwrap();
        Ok(ProviderRequest {
            folder,
            identity,
            kind,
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
        Command::ListExternalSessions { .. }
        | Command::ReadExternalSession { .. }
        | Command::ListClaudeCommands {} => {
            Err(anyhow!("Provider discovery requires a provider reader"))
        }
        Command::ListFolders { path } => list_folders(&path),
        Command::BindFolder { path } => Ok(json!(bind_folder(w, root, session_id, &path, None)?)),
        Command::UseFolder { source_id } => {
            let registry = folders(root)?;
            let (path, identity): (String, Option<String>) = registry.query_row(
                "SELECT folder, identity FROM bindings LEFT JOIN folder_identities USING(session) WHERE session=?",
                [&source_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let folder = Path::new(&path);
            let current = folder_identity(folder)
                .ok()
                .filter(|actual| identity.as_ref().is_none_or(|expected| expected == actual));
            if let Some(current) = current {
                return Ok(json!(bind_folder(
                    w,
                    root,
                    session_id,
                    folder,
                    Some(&current)
                )?));
            }
            ensure!(
                source_id == session_id,
                "The selected folder is unavailable or has changed."
            );
            ensure!(!w.running()?, "This session is running");
            let filename: String = registry
                .query_row(
                    "SELECT db FROM artifact_paths WHERE session=? AND folder=?",
                    [session_id, &path],
                    |row| row.get(0),
                )
                .context("The session folder is unavailable.")?;
            let db = root.join(filename);
            ensure!(
                db.is_file(),
                "The session folder and its saved document are unavailable."
            );
            diagram_preview::initialize(&store::open(&db)?)?;
            w.db = Some(db);
            w.repo = Some(folder.to_owned());
            w.folder_identity = None;
            Ok(json!({"folder":path,"available":false}))
        }
        Command::ListRepoDocuments {} => Ok(json!(repo_markdown::list(&w.markdown_repo()?)?)),
        Command::OpenRepoDocument { path, harness } => {
            open_repository_document(root, w, session_id, &path, &harness)
        }
        Command::RepoDocumentStatus {} => repo_markdown::status(&w.db()?, &w.markdown_repo()?),
        Command::SaveRepoDocument { path, version } => {
            repo_markdown::save(&mut w.db()?, &w.markdown_repo()?, version, &path)
        }
        Command::ReconcileRepoDocument {
            version,
            observed,
            choice,
        } => repo_markdown::reconcile(
            &mut w.db()?,
            &w.markdown_repo()?,
            version,
            observed.as_deref(),
            choice,
        ),
        Command::ListCodeFiles {} => Ok(json!(code_evidence::list_files(w.folder()?)?)),
        Command::InspectCodeFile { path } => Ok(json!(code_evidence::inspect(w.folder()?, &path)?)),
        Command::CaptureCodeEvidence {
            path,
            revision,
            start_line,
            end_line,
            symbol,
        } => code_evidence::capture(
            &w.db()?,
            w.folder()?,
            &path,
            &revision,
            start_line,
            end_line,
            symbol,
        ),
        Command::OpenCodeEvidence { id } => code_evidence::open(&w.db()?, w.folder().ok(), &id),
        Command::SaveChat { data } => {
            folders(root)?.execute(
                "INSERT OR REPLACE INTO chats VALUES (?,?)",
                [session_id, &data],
            )?;
            Ok(Value::Null)
        }
        Command::ListSavedChats {} => saved_chats(root),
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
        Command::TakeDiagramPreview { run_id } => {
            if w.session
                .as_ref()
                .is_some_and(|session| session.run_id == run_id)
            {
                return diagram_preview::take(&w.db()?, session_id, &run_id);
            }
            Ok(Value::Null)
        }
        Command::FinishDiagramPreview {
            run_id,
            id,
            preview,
            error,
        } => {
            if w.session
                .as_ref()
                .is_some_and(|session| session.run_id == run_id)
            {
                diagram_preview::finish(&w.db()?, session_id, &run_id, &id, preview, error)?;
            }
            Ok(Value::Null)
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
        Command::ReadCopyVersion { version } => store::revision_for_copy(&w.db()?, version),
        Command::ResolveComment {
            comment_id,
            version,
        } => {
            store::resolve_comment(&w.db()?, &comment_id, version)?;
            Ok(Value::Null)
        }
        Command::ReopenComment {
            comment_id,
            resolved_version,
        } => {
            store::reopen_comment(&mut w.db()?, &comment_id, resolved_version)?;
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
            let folder = w.folder()?;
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
                folder,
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
                let _ = w
                    .db()
                    .and_then(|db| diagram_preview::discard_run(&db, session_id, &run_id));
            }
            Ok(Value::Null)
        }
    })
}

#[cfg(test)]
mod repo_markdown_tests {
    use super::*;

    #[test]
    fn a_repository_import_isolates_older_shared_artifact_stores() -> Result<()> {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let temporary = std::env::temp_dir().join(format!("workspace-legacy-markdown-{nonce}"));
        fs::create_dir(&temporary)?;
        let result = (|| {
            let root = temporary.join("app-data");
            let repo = temporary.join("repo");
            fs::create_dir_all(repo.join("docs"))?;
            fs::write(repo.join("docs/design.md"), "# Design\n\nDisk text.\n")?;
            let repo = repo.canonicalize()?;
            let repo_text = repo.to_str().unwrap();
            let registry = folders(&root)?;
            let first_id = "a0000000-0000-4000-8000-000000000000";
            let second_id = "b0000000-0000-4000-8000-000000000000";
            for id in [first_id, second_id] {
                registry.execute("INSERT INTO bindings VALUES (?,?)", [id, repo_text])?;
            }
            let legacy = root.join(format!("{:x}.sqlite", Sha256::digest(repo_text.as_bytes())));
            let mut db = store::open(&legacy)?;
            let proposal =
                store::create_document(&mut db, "codex", "discarded", "Old document", "Old text.")?;
            store::dismiss(
                &db,
                proposal["proposal_id"]
                    .as_i64()
                    .context("Expected proposal ID")?,
            )?;
            let mut first = Workspace::default();
            let mut second = Workspace::default();
            bind_folder(&mut first, &root, first_id, &repo, None)?;
            bind_folder(&mut second, &root, second_id, &repo, None)?;
            assert_eq!(first.db.as_deref(), Some(legacy.as_path()));
            assert_eq!(second.db.as_deref(), Some(legacy.as_path()));

            open_repository_document(&root, &mut first, first_id, "docs/design.md", "codex")?;
            assert_ne!(first.db.as_deref(), Some(legacy.as_path()));
            assert_eq!(store::snapshot(&first.db()?)?["fields"]["title"], "Design");
            assert!(store::snapshot(&second.db()?)?.is_null());
            assert!(store::snapshot(&db)?.is_null());
            assert_eq!(saved_chats(&root)?[0]["started"], false);
            assert!(bind_folder(&mut first, &root, first_id, &temporary, None).is_err());
            Ok(())
        })();
        fs::remove_dir_all(&temporary)?;
        result
    }
}
