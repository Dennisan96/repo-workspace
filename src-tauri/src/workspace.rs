use anyhow::{anyhow, ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    code_evidence, diagram_preview,
    provider::{Provider, ProviderKind},
    session_runtime::{self, Control},
    session_store::{self, FolderBinding, Intent, Submission},
    repo_markdown, store, trace,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader},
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
    turn: Option<session_runtime::Handle>,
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
pub(crate) fn ensure_id(id: &str) -> Result<()> {
    ensure!(
        id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
        "Invalid session ID"
    );
    Ok(())
}
use session_store::open as folders;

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
        let Some(harness) = harness.filter(|name| ProviderKind::try_from(name.as_str()).is_ok())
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

pub(crate) fn recorded_harness(root: &Path, id: &str) -> Option<String> {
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

pub(crate) fn folder_identity(path: &Path) -> Result<String> {
    ensure!(
        path.canonicalize()? == path,
        "The session folder has moved."
    );
    let metadata = path.metadata()?;
    ensure!(metadata.is_dir(), "The session folder is unavailable.");
    Ok(format!("{}:{}", metadata.dev(), metadata.ino()))
}

pub(crate) fn require_folder(path: &Path, identity: &str) -> Result<()> {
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
) -> Result<FolderBinding> {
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
    let current: Option<String> = registry
        .query_row(
            "SELECT a.db FROM bindings b JOIN folder_identities f USING (session)
             JOIN artifact_paths a ON a.session=b.session AND a.folder=b.folder
             WHERE b.session=? AND b.folder=? AND f.identity=?",
            [id, path.as_str(), identity.as_str()],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(db) = current
        .map(|file| root.join(file))
        .filter(|path| path.is_file())
    {
        w.db = Some(db);
        w.repo = Some(repo);
        w.folder_identity = Some(identity.clone());
        return Ok(FolderBinding { folder: path, identity });
    }
    let _claim = session_store::lock(root, id)?.context("This session is running.")?;
    let hash = format!("{:x}", Sha256::digest(repo.as_os_str().as_encoded_bytes()));
    let tx = registry.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if session_store::read(&tx, id)?.chat["remote"].is_string() {
        let original: Option<(String, Option<String>)> = tx.query_row(
            "SELECT folder, identity FROM bindings LEFT JOIN folder_identities USING(session) WHERE session=?",
            [id],
            |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional()?;
        ensure!(
            original.is_none_or(
                |(folder, saved)| folder == path && saved.is_none_or(|saved| saved == identity)
            ),
            "Open the original folder for this conversation."
        );
    }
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
    w.folder_identity = Some(identity.clone());
    Ok(FolderBinding { folder: path, identity })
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
    binding: &FolderBinding,
) -> Result<Value> {
    ensure!(
        !w.running(),
        "Wait for the agent turn to finish before opening a document."
    );
    ProviderKind::try_from(harness).map_err(|e| anyhow!(e))?;
    w.visible_folder(binding)?;
    let repo = w.markdown_repo()?;
    let mut registry = folders(root)?;
    let tx = registry.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    session_store::require_binding(&tx, session_id, binding)?;
    let folder = &binding.folder;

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
                [file, session_id, folder],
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
    pub fn running(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.running())
    }

    fn visible_folder(&self, binding: &FolderBinding) -> Result<&Path> {
        ensure!(
            self.repo.as_deref() == Some(Path::new(&binding.folder))
                && self.folder_identity.as_deref() == Some(binding.identity.as_str()),
            "{}", session_store::CHANGED_FOLDER
        );
        self.folder()
    }

    fn binding_state(&self) -> Result<Value> {
        let folder = self.repo.as_ref().context("Choose a folder first")?;
        if self.folder().is_err() {
            ensure!(
                self.db.as_ref().is_some_and(|db| db.is_file()),
                "The session folder and its saved document are unavailable."
            );
            return Ok(json!({"folder":folder,"available":false}));
        }
        Ok(json!({"folder":folder,"identity":self.folder_identity}))
    }

    fn restore_binding(&mut self, root: &Path, id: &str) -> Result<()> {
        if self.repo.is_none() {
            self.refresh_binding(root, id)?;
        }
        Ok(())
    }

    fn refresh_binding(&mut self, root: &Path, id: &str) -> Result<()> {
        type Binding = (String, Option<String>, Option<String>);
        let binding: Option<Binding> = folders(root)?
            .query_row(
                "SELECT b.folder, f.identity, a.db FROM bindings b
             LEFT JOIN folder_identities f USING (session)
             LEFT JOIN artifact_paths a ON a.session = b.session AND a.folder = b.folder
             WHERE b.session=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((folder, identity, db)) = binding else {
            self.repo = None;
            self.folder_identity = None;
            self.db = None;
            return Ok(());
        };
        let folder = PathBuf::from(folder);
        let db = db.map(|file| root.join(file)).filter(|path| path.is_file());
        if (identity.is_none() || db.is_none())
            && folder_identity(&folder)
                .is_ok_and(|actual| identity.as_ref().is_none_or(|expected| &actual == expected))
        {
            bind_folder(self, root, id, &folder, identity.as_deref())?;
        } else {
            self.repo = Some(folder);
            self.folder_identity = identity;
            self.db = db;
        }
        Ok(())
    }
}
pub(crate) fn binary(kind: ProviderKind) -> Result<PathBuf> {
    let name = kind.as_str();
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
        expected_folder: Option<String>,
    },
    ListRepoDocuments {
        binding: FolderBinding,
    },
    RepoGitStatus {
        binding: FolderBinding,
    },
    CompareRepoDocument {
        path: String,
        version: i64,
        base: repo_markdown::CompareBase,
        binding: FolderBinding,
    },
    SetRepoDocumentRoots {
        roots: Vec<String>,
        binding: FolderBinding,
    },
    SetDocumentHarness {
        harness: String,
        expected_revision: i64,
        binding: FolderBinding,
    },
    OpenRepoDocument {
        path: String,
        harness: String,
        binding: FolderBinding,
    },
    RepoDocumentStatus {
        binding: FolderBinding,
    },
    SaveRepoDocument {
        path: String,
        version: i64,
        binding: FolderBinding,
    },
    ReconcileRepoDocument {
        version: i64,
        observed: Option<String>,
        choice: repo_markdown::Resolution,
        binding: FolderBinding,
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
    OpenCodeCitation {
        href: String,
        label: Option<String>,
    },
    SaveChat {
        data: String,
        expected_revision: Option<i64>,
    },
    TurnSubmit(Submission),
    TurnSnapshot {
        since: Option<i64>,
    },
    TurnAnswer {
        run_id: String,
        request_id: String,
        answer: Value,
    },
    TurnStop {
        run_id: String,
    },
    TurnAcknowledgeUncertain {
        run_id: String,
    },
    ListSavedChats {},
    ReadChat {},
    ReadScreen {},
    ListHarnesses {},
    ListHarnessCommands {
        harness: String,
        binding: FolderBinding,
    },
    ListHarnessSettings {
        harness: String,
        binding: FolderBinding,
    },
    ListExternalSessions {
        harness: String,
        cursor: Option<String>,
        binding: FolderBinding,
    },
    ReadExternalSession {
        harness: String,
        upstream_id: String,
        cursor: Option<String>,
        binding: FolderBinding,
    },
    NativeHandoff {
        action: crate::native_handoff::Action,
        handoff_id: Option<String>,
        binding: FolderBinding,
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
}

pub struct RepositoryRequest {
    repo: repo_markdown::Repository,
    query: RepositoryQuery,
}

enum RepositoryQuery {
    List(Vec<String>),
    GitStatus,
    Compare {
        db: PathBuf,
        path: String,
        version: i64,
        base: repo_markdown::CompareBase,
    },
}

impl RepositoryRequest {
    pub fn run(self) -> Result<Value, String> {
        let result = (|| match self.query {
            RepositoryQuery::List(roots) => {
                Ok(json!({"entries":repo_markdown::list(&self.repo)?, "roots":roots}))
            }
            RepositoryQuery::GitStatus => repo_markdown::git_status(&self.repo),
            RepositoryQuery::Compare {
                db,
                path,
                version,
                base,
            } => repo_markdown::compare(&store::connect(&db)?, &self.repo, &path, version, base),
        })();
        result.map_err(|error: anyhow::Error| error.to_string())
    }
}

pub fn repository_request(
    root: &Path,
    state: &Shared,
    session_id: &str,
    request: &Command,
) -> Option<Result<RepositoryRequest, String>> {
    let binding = match request {
        Command::ListRepoDocuments { binding }
        | Command::RepoGitStatus { binding }
        | Command::CompareRepoDocument { binding, .. } => binding,
        _ => return None,
    };
    Some(with(state, session_id, |workspace| {
        workspace.refresh_binding(root, session_id)?;
        workspace.visible_folder(binding)?;
        let repo = workspace.markdown_repo()?;
        let query = match request {
            Command::ListRepoDocuments { .. } => {
                RepositoryQuery::List(repo_markdown::preferred_roots(
                    &folders(root)?,
                    &binding.folder,
                    &binding.identity,
                )?)
            }
            Command::RepoGitStatus { .. } => RepositoryQuery::GitStatus,
            Command::CompareRepoDocument {
                path,
                version,
                base,
                ..
            } => RepositoryQuery::Compare {
                db: workspace.db.clone().context("Open a workspace first.")?,
                path: path.clone(),
                version: *version,
                base: *base,
            },
            _ => unreachable!(),
        };
        Ok(RepositoryRequest { repo, query })
    }))
}

pub struct ProviderRequest {
    folder: PathBuf,
    identity: String,
    kind: ProviderQuery,
}

enum ProviderQuery {
    Commands(String),
    Settings(String),
    ExternalSessions {
        harness: String,
        upstream_id: Option<String>,
        cursor: Option<String>,
    },
    NativeHandoff {
        root: PathBuf,
        session: String,
        binding: FolderBinding,
        action: crate::native_handoff::Action,
        handoff_id: Option<String>,
    },
}

impl ProviderRequest {
    pub fn run(self) -> Result<Value, String> {
        let folder = &self.folder;
        require_folder(folder, &self.identity).map_err(|err| err.to_string())?;
        let result = (|| match self.kind {
            ProviderQuery::Commands(harness) => {
                let kind =
                    ProviderKind::try_from(harness.as_str()).map_err(|error| anyhow!(error))?;
                kind.discover_commands(folder, binary)
            }
            ProviderQuery::Settings(harness) => {
                let kind = ProviderKind::try_from(harness.as_str()).map_err(|error| anyhow!(error))?;
                kind.discover_settings(folder, binary)
            }
            ProviderQuery::ExternalSessions {
                harness,
                upstream_id,
                cursor,
            } => {
                let kind =
                    ProviderKind::try_from(harness.as_str()).map_err(|error| anyhow!(error))?;
                kind.discover_sessions(folder, upstream_id.as_deref(), cursor.as_deref(), binary)
            }
            ProviderQuery::NativeHandoff {
                root,
                session,
                binding,
                action,
                handoff_id,
            } => crate::native_handoff::request(
                &root,
                &session,
                &binding,
                action,
                handoff_id.as_deref(),
            ),
        })();
        result.map_err(|err| err.to_string())
    }
}

pub fn bound_provider_request(
    root: &Path,
    state: &Shared,
    session_id: &str,
    command: &Command,
) -> Option<Result<ProviderRequest, String>> {
    let (kind, binding) = match command {
        Command::ListHarnessCommands { harness, binding } => {
            (ProviderQuery::Commands(harness.clone()), binding)
        }
        Command::ListHarnessSettings { harness, binding } => {
            (ProviderQuery::Settings(harness.clone()), binding)
        }
        Command::ListExternalSessions { harness, cursor, binding } => (
            ProviderQuery::ExternalSessions {
                harness: harness.clone(),
                upstream_id: None,
                cursor: cursor.clone(),
            },
            binding,
        ),
        Command::ReadExternalSession {
            harness,
            upstream_id,
            cursor,
            binding,
        } => (
            ProviderQuery::ExternalSessions {
                harness: harness.clone(),
                upstream_id: Some(upstream_id.clone()),
                cursor: cursor.clone(),
            },
            binding,
        ),
        Command::NativeHandoff {
            action,
            handoff_id,
            binding,
        } => (
            ProviderQuery::NativeHandoff {
                root: root.to_path_buf(),
                session: session_id.to_owned(),
                binding: binding.clone(),
                action: *action,
                handoff_id: handoff_id.clone(),
            },
            binding,
        ),
        _ => return None,
    };
    Some(with(state, session_id, |w| {
        w.refresh_binding(root, session_id)?;
        let folder = w.visible_folder(binding)?.to_owned();
        let identity = w.folder_identity.clone().unwrap();
        Ok(ProviderRequest {
            folder,
            identity,
            kind,
        })
    }))
}

fn submit(root: &Path, w: &mut Workspace, session: &str, submission: Submission) -> Result<Value> {
    ensure_id(&submission.run_id)?;
    let mut db = folders(root)?;
    if session_store::duplicate(&db, session, &submission)? {
        return Ok(serde_json::to_value(session_store::recover(
            &mut db, root, session,
        )?)?);
    }
    w.refresh_binding(root, session)?;
    let claim =
        session_store::lock(root, session)?.context("Another turn is active in this chat.")?;
    let folder = w.visible_folder(&submission.binding)?.to_owned();
    let current = session_store::recover_locked(&mut db, root, session)?;
    ensure!(
        submission.expected_revision == current.revision,
        "The chat changed. Refresh it before sending."
    );
    ensure!(
        !submission.prompt.trim().is_empty()
            && submission.user_item["id"] == submission.run_id
            && submission.user_item["kind"] == "user"
            && submission.user_item["text"].is_string()
            && submission.commands.is_array(),
        "Invalid agent turn."
    );
    let kind =
        ProviderKind::try_from(submission.harness.as_str()).map_err(|error| anyhow!(error))?;
    let remote = current.chat["remote"].as_str().filter(|id| !id.is_empty());
    if let Some(remote) = remote {
        ensure!(
            submission
                .resume
                .as_deref()
                .is_none_or(|requested| requested == remote),
            "This chat is bound to a different provider conversation."
        );
    }
    if remote.is_some() || current.chat["documentOnly"] == true {
        ensure!(
            current.chat["harness"]
                .as_str()
                .is_none_or(|harness| harness == kind.as_str()),
            "This chat is configured for a different agent. Reopen the chat before sending."
        );
    }
    let resume = remote.or_else(|| submission.resume.as_deref());
    let external = current.chat["external"].as_bool().unwrap_or(false) || submission.external;
    ensure!(
        !external || resume.is_some(),
        "The original conversation ID is required."
    );
    if let Some(id) = resume {
        kind.validate_resume(id).map_err(|error| anyhow!(error))?;
    }
    let native_claim = resume
        .map(|id| crate::native_handoff::claim_turn(root, &db, kind, id))
        .transpose()?;
    let artifact_db = w.db.clone().context("Choose a folder first")?;
    let identity = w
        .folder_identity
        .clone()
        .context("The session folder is unavailable.")?;
    let provider = Provider::new(
        kind,
        folder.clone(),
        resume.map(str::to_owned),
        submission.settings.clone(),
    )
    .map_err(|error| anyhow!(error))?;
    let snapshot = session_store::claim(
        &mut db,
        session,
        &Intent {
            submission: &submission,
            folder: &folder,
            folder_identity: &identity,
            artifact_db: &artifact_db,
            resume,
            external,
        },
    )?;
    let command = binary(kind).and_then(|binary| {
        let app = std::env::current_exe()?;
        Ok(provider.launch(&binary, &app, &artifact_db, session, &submission.run_id))
    });
    let initial = serde_json::to_value(&snapshot)?;
    w.turn = Some(session_runtime::start(session_runtime::Start {
        db,
        root: root.to_owned(),
        artifact_db,
        session: session.to_owned(),
        harness: submission.harness,
        external,
        prompt: submission.prompt,
        provider,
        command,
        snapshot,
        claims: (claim, native_claim),
        folder,
        identity,
    })?);
    Ok(initial)
}

fn control(
    root: &Path,
    state: &Shared,
    session: &str,
    run_id: &str,
    request: Control,
) -> Result<Value, String> {
    ensure_id(run_id).map_err(|error| error.to_string())?;
    let controller = with(state, session, |w| {
        Ok(w.turn
            .as_ref()
            .filter(|turn| turn.run_id == run_id && turn.running())
            .map(|turn| turn.controller()))
    })?;
    let stopping = matches!(request, Control::Stop);
    if let Some(controller) = controller {
        match controller.send(request) {
            Ok(snapshot) => {
                return serde_json::to_value(snapshot).map_err(|error| error.to_string())
            }
            Err(error) if !stopping => return Err(error.to_string()),
            Err(error) => {
                let current = turn_state(root, session, None).map_err(|error| error.to_string())?;
                if current["turn"]["runId"] == run_id
                    && !matches!(
                        current["turn"]["state"].as_str(),
                        Some("starting" | "running" | "awaiting_input")
                    )
                {
                    return Ok(current);
                }
                return Err(error.to_string());
            }
        }
    }
    let current = turn_state(root, session, None).map_err(|error| error.to_string())?;
    if current["turn"]["runId"] == run_id {
        if matches!(
            current["turn"]["state"].as_str(),
            Some("starting" | "running" | "awaiting_input")
        ) {
            return Err("Another workspace process owns this agent turn.".into());
        }
        if stopping {
            return Ok(current);
        }
    }
    Err("This agent turn has ended.".into())
}

fn turn_state(root: &Path, session: &str, since: Option<i64>) -> Result<Value> {
    Ok(serde_json::to_value(session_store::snapshot(
        &mut folders(root)?,
        root,
        session,
        since,
    )?)?)
}

pub fn dispatch(
    root: &Path,
    state: &Shared,
    session_id: &str,
    request: Command,
) -> Result<Value, String> {
    let request = match request {
        Command::TurnAnswer {
            run_id,
            request_id,
            answer,
        } => {
            return control(
                root,
                state,
                session_id,
                &run_id,
                Control::Answer {
                    id: request_id,
                    answer,
                },
            )
        }
        Command::TurnStop { run_id } => {
            return control(root, state, session_id, &run_id, Control::Stop)
        }
        Command::TurnSnapshot { since } => {
            ensure_id(session_id).map_err(|error| error.to_string())?;
            return turn_state(root, session_id, since).map_err(|error| error.to_string());
        }
        Command::TurnAcknowledgeUncertain { run_id } => {
            ensure_id(session_id).map_err(|error| error.to_string())?;
            ensure_id(&run_id).map_err(|error| error.to_string())?;
            let acknowledge = || -> Result<Value> {
                let snapshot =
                    session_store::acknowledge_uncertain(&mut folders(root)?, session_id, &run_id)?;
                Ok(serde_json::to_value(snapshot)?)
            };
            return acknowledge().map_err(|error| error.to_string());
        }
        request => request,
    };
    with(state, session_id, |w| {
        if !matches!(
            request,
            Command::ListFolders { .. }
                | Command::ListSavedChats {}
                | Command::ListHarnesses {}
                | Command::TraceUi { .. }
        ) {
            w.restore_binding(root, session_id)?;
        }
        dispatch_workspace(root, w, session_id, request)
    })
}

fn dispatch_workspace(
    root: &Path,
    w: &mut Workspace,
    session_id: &str,
    request: Command,
) -> Result<Value> {
    match request {
        Command::ListExternalSessions { .. }
        | Command::ReadExternalSession { .. }
        | Command::NativeHandoff { .. }
        | Command::ListHarnessSettings { .. }
        | Command::ListHarnessCommands { .. } => {
            Err(anyhow!("Provider discovery requires a provider reader"))
        }
        Command::ListHarnesses {} => Ok(crate::provider::catalog()),
        Command::ListFolders { path } => list_folders(&path),
        Command::BindFolder { path } => Ok(json!(bind_folder(w, root, session_id, &path, None)?)),
        Command::UseFolder {
            source_id,
            expected_folder,
        } => {
            if source_id == session_id {
                w.refresh_binding(root, session_id)?;
                return w.binding_state();
            }
            let registry = folders(root)?;
            let (path, identity): (String, Option<String>) = registry.query_row(
                "SELECT folder, identity FROM bindings LEFT JOIN folder_identities USING(session) WHERE session=?",
                [&source_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            ensure!(
                expected_folder.is_none_or(|expected| expected == path),
                "The selected folder changed. Choose the folder again."
            );
            Ok(json!(bind_folder(
                w,
                root,
                session_id,
                Path::new(&path),
                identity.as_deref()
            )?))
        }
        Command::ListRepoDocuments { .. }
        | Command::RepoGitStatus { .. }
        | Command::CompareRepoDocument { .. } => Err(anyhow!(
            "Repository discovery requires a repository reader."
        )),
        Command::SetRepoDocumentRoots { roots, binding } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            Ok(json!(repo_markdown::set_preferred_roots(
                &folders(root)?,
                &binding.folder,
                &binding.identity,
                roots
            )?))
        }
        Command::SetDocumentHarness {
            harness,
            expected_revision,
            binding,
        } => {
            ProviderKind::try_from(harness.as_str()).map_err(|e| anyhow!(e))?;
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            Ok(serde_json::to_value(session_store::set_document_harness(
                &mut folders(root)?,
                session_id,
                &harness,
                expected_revision,
                &binding,
            )?)?)
        }
        Command::OpenRepoDocument {
            path,
            harness,
            binding,
        } => {
            w.refresh_binding(root, session_id)?;
            open_repository_document(root, w, session_id, &path, &harness, &binding)
        }
        Command::RepoDocumentStatus { binding } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            let mut status = repo_markdown::status(&w.db()?, &w.markdown_repo()?)?;
            status["roots"] = json!(repo_markdown::preferred_roots(
                &folders(root)?,
                &binding.folder,
                &binding.identity
            )?);
            Ok(status)
        }
        Command::SaveRepoDocument {
            path,
            version,
            binding,
        } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            repo_markdown::save(&mut w.db()?, &w.markdown_repo()?, version, &path)
        }
        Command::ReconcileRepoDocument {
            version,
            observed,
            choice,
            binding,
        } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            repo_markdown::reconcile(
                &mut w.db()?,
                &w.markdown_repo()?,
                version,
                observed.as_deref(),
                choice,
            )
        }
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
        Command::OpenCodeCitation { href, label } => {
            let db = w.db()?;
            let doc_path = repo_markdown::bound_path(&db)?;
            code_evidence::open_citation(
                &db,
                w.folder().ok(),
                doc_path.as_deref(),
                &href,
                label.as_deref(),
            )
        }
        Command::SaveChat {
            data,
            expected_revision,
        } => Ok(serde_json::to_value(session_store::import(
            &mut folders(root)?,
            session_id,
            &data,
            expected_revision,
        )?)?),
        Command::TurnSubmit(submission) => submit(root, w, session_id, submission),
        Command::TurnSnapshot { .. }
        | Command::TurnAnswer { .. }
        | Command::TurnStop { .. }
        | Command::TurnAcknowledgeUncertain { .. } => {
            unreachable!()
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
            if w.turn
                .as_ref()
                .is_some_and(|turn| turn.run_id == run_id && turn.running())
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
            if w.turn
                .as_ref()
                .is_some_and(|turn| turn.run_id == run_id && turn.running())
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
        Command::ReadCopyVersion { version } => {
            let db = w.db()?;
            let mut revision = store::revision_for_copy(&db, version)?;
            if revision["artifact_id"] == "document" {
                if let Some(body) = revision["fields"]["body"].as_str() {
                    let doc_path = repo_markdown::bound_path(&db)?;
                    revision["code_evidence"] = code_evidence::resolve_for_copy(
                        &db,
                        w.folder().ok(),
                        doc_path.as_deref(),
                        body,
                    );
                }
            }
            Ok(revision)
        }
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
    }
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
            let binding = bind_folder(&mut first, &root, first_id, &repo, None)?;
            bind_folder(&mut second, &root, second_id, &repo, None)?;
            assert_eq!(first.db.as_deref(), Some(legacy.as_path()));
            assert_eq!(second.db.as_deref(), Some(legacy.as_path()));

            open_repository_document(
                &root, &mut first, first_id, "docs/design.md", "codex", &binding
            )?;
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

#[cfg(test)]
#[path = "session_tests.rs"]
mod tests;
