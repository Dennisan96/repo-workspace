use anyhow::{anyhow, ensure, Context, Result};
use serde_json::{json, Value};

use crate::{
    chat_updates::{Body, Cursor, Publisher, Scope},
    citation_upkeep, code_evidence, diagram_preview,
    provider::{Provider, ProviderKind},
    repo_markdown, session_followup,
    session_runtime::{self, Control},
    session_store::{self, FolderBinding, Intent, Submission},
    store, trace,
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::{
    collections::HashMap,
    ffi::OsString,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Workspace {
    repo: Option<PathBuf>,
    folder_identity: Option<String>,
    db: Option<PathBuf>,
    turn: Option<session_runtime::Handle>,
}
pub struct SessionRegistry {
    pub chat_updates: Arc<Publisher>,
    sessions: Mutex<Option<HashMap<String, Arc<Session>>>>,
    harness_settings: HarnessSettingsCache,
}

#[derive(Default)]
struct Session {
    workspace: Mutex<Workspace>,
    desktop_order: Arc<tauri::async_runtime::Mutex<()>>,
}

pub type Shared = Arc<SessionRegistry>;

impl SessionRegistry {
    fn session(&self, id: &str) -> Result<Arc<Session>, String> {
        ensure_id(id).map_err(|e| e.to_string())?;
        let mut registry = self.sessions.lock().map_err(|e| e.to_string())?;
        let sessions = registry.as_mut().ok_or("The workspace is closing.")?;
        Ok(sessions.entry(id.to_owned()).or_default().clone())
    }

    pub fn desktop_order(&self, id: &str) -> Result<Arc<tauri::async_runtime::Mutex<()>>, String> {
        Ok(self.session(id)?.desktop_order.clone())
    }

    pub fn needs_quit_check(&self) -> bool {
        self.sessions.lock().map_or(true, |registry| {
            registry.as_ref().is_some_and(|sessions| {
                sessions
                    .values()
                    .any(|session| session.workspace.try_lock().map_or(true, |w| w.running()))
            })
        })
    }

    pub fn active_sessions(&self) -> usize {
        let registry = self
            .sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let sessions: Vec<_> = registry
            .iter()
            .flat_map(|sessions| sessions.values().cloned())
            .collect();
        drop(registry);
        sessions
            .iter()
            .filter(|session| session.workspace.lock().map_or(true, |w| w.running()))
            .count()
    }

    pub fn shutdown(&self) {
        let sessions = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        for session in sessions.into_iter().flatten().map(|(_, session)| session) {
            let turn = session
                .workspace
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .turn
                .take();
            drop(turn);
        }
    }
}

impl Default for SessionRegistry {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(Some(HashMap::new())),
            chat_updates: Arc::default(),
            harness_settings: HarnessSettingsCache::default(),
        }
    }
}

fn with<T>(
    state: &Shared,
    id: &str,
    f: impl FnOnce(&mut Workspace) -> Result<T>,
) -> Result<T, String> {
    let session = state.session(id)?;
    let mut workspace = session.workspace.lock().map_err(|e| e.to_string())?;
    if state.sessions.lock().map_err(|e| e.to_string())?.is_none() {
        return Err("The workspace is closing.".into());
    }
    f(&mut workspace).map_err(|e| e.to_string())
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
    let state = session_store::list_sessions(&db, root)?;
    let chats: Vec<Value> = state["sessions"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| {
            entry["folder"].as_str().is_some_and(|f| !f.is_empty())
                && (entry["started"] == true || entry["repoDocument"] == true)
        })
        .collect();
    Ok(json!(chats))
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
    let unified = session_store::db_path(root);
    let current_matches: bool = registry.query_row(
        "SELECT EXISTS(SELECT 1 FROM bindings b JOIN folder_identities f USING (session)
         WHERE b.session=? AND b.folder=? AND f.identity=?)",
        [id, path.as_str(), identity.as_str()],
        |row| row.get(0),
    )?;
    if current_matches && unified.is_file() {
        w.db = Some(unified);
        w.repo = Some(repo);
        w.folder_identity = Some(identity.clone());
        return Ok(FolderBinding {
            folder: path,
            identity,
        });
    }
    let _claim = session_store::lock(root, id)?.context("This session is running.")?;
    let tx = registry.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if session_store::read(&tx, id)?.chat["remote"].is_string() {
        let original: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT folder, identity FROM bindings LEFT JOIN folder_identities USING(session) WHERE session=?",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        ensure!(
            original.is_none_or(
                |(folder, saved)| folder == path && saved.is_none_or(|saved| saved == identity)
            ),
            "Open the original folder for this conversation."
        );
    }
    ensure!(
        !session_store::has_document_in_other_folder(&tx, id, &path)?,
        "This chat has a repository document. Start a new chat to select a different folder."
    );
    tx.execute("INSERT OR REPLACE INTO bindings VALUES (?,?)", [id, &path])?;
    tx.execute(
        "INSERT OR REPLACE INTO folder_identities VALUES (?,?)",
        [id, &identity],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO artifact_paths VALUES (?,?,?)",
        [id, &path, session_store::UNIFIED_DB_NAME],
    )?;
    tx.execute(
        "UPDATE session_catalog SET folder = ?, updated_at = ? WHERE session = ?",
        rusqlite::params![&path, store::now_ms(), id],
    )?;
    tx.commit()?;
    w.db = Some(unified);
    w.repo = Some(repo);
    w.folder_identity = Some(identity.clone());
    Ok(FolderBinding {
        folder: path,
        identity,
    })
}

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
    let mut db = folders(root)?;
    session_store::require_binding(&db, session_id, binding)?;
    let folder = &binding.folder;
    let new_doc_id = session_store::new_id(&db)?;
    let result = repo_markdown::open_doc(&mut db, &repo, folder, path, &new_doc_id)?;
    let doc_id = result["docId"]
        .as_str()
        .context("Missing document ID")?
        .to_owned();
    let title = result["title"].as_str().unwrap_or("");
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    session_store::set_active_doc(&tx, session_id, &doc_id)?;
    let existing_chat = session_store::read(&tx, session_id)?;
    if existing_chat.revision == 0 {
        let chat = json!({
            "documentOnly": true,
            "repositoryDocument": true,
            "harness": harness,
            "title": title,
            "items": []
        });
        session_store::save_chat(&tx, session_id, &existing_chat.chat, &chat)?;
        session_store::upsert_session(
            &tx,
            session_id,
            &json!({
                "title": title,
                "folder": folder,
                "harness": harness,
                "repoDocument": true,
                "activeDocId": doc_id,
                "nativeChat": true,
            }),
        )?;
    } else if existing_chat.chat["documentOnly"] == true && existing_chat.chat["remote"].is_null() {
        tx.execute(
            "UPDATE chat_records SET data = json_set(data, '$.title', ?, '$.repositoryDocument', json('true')) WHERE session = ?",
            rusqlite::params![title, session_id],
        )?;
        session_store::upsert_session(
            &tx,
            session_id,
            &json!({
                "title": title,
                "folder": folder,
                "repoDocument": true,
                "activeDocId": doc_id,
            }),
        )?;
    } else {
        session_store::upsert_session(
            &tx,
            session_id,
            &json!({
                "activeDocId": doc_id,
            }),
        )?;
    }
    tx.commit()?;
    Ok(result)
}

fn open_workspace_document(
    root: &Path,
    w: &mut Workspace,
    session_id: &str,
    doc_id: &str,
    harness: Option<&str>,
) -> Result<Value> {
    ensure!(
        !w.running(),
        "Wait for the agent turn to finish before switching documents."
    );
    let folder = w
        .folder()?
        .to_str()
        .context("Folder name is not valid UTF-8")?
        .to_owned();
    let mut db = folders(root)?;
    let meta = store::document_meta(&db, doc_id)?
        .context("This document is unavailable in the workspace.")?;
    ensure!(
        meta.repo_path.is_empty() || meta.repo_path == folder,
        "This document belongs to a different repository."
    );
    let snap = store::snapshot_doc(&db, doc_id, false)?;
    ensure!(!snap.is_null(), "This document is unavailable.");
    let title = store::display_title_in(&db, doc_id)?;
    let version = snap["version"].as_i64().unwrap_or(1);
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    session_store::set_active_doc(&tx, session_id, doc_id)?;
    let existing_chat = session_store::read(&tx, session_id)?;
    if existing_chat.revision == 0 {
        if let Some(harness) = harness {
            ProviderKind::try_from(harness).map_err(|e| anyhow!(e))?;
            let chat = json!({
                "documentOnly": true,
                "repositoryDocument": meta.file_path.is_some(),
                "harness": harness,
                "title": title,
                "items": []
            });
            session_store::save_chat(&tx, session_id, &existing_chat.chat, &chat)?;
            session_store::upsert_session(
                &tx,
                session_id,
                &json!({
                    "title": title,
                    "folder": folder,
                    "harness": harness,
                    "repoDocument": meta.file_path.is_some(),
                    "activeDocId": doc_id,
                    "nativeChat": true,
                }),
            )?;
        }
    } else if existing_chat.chat["documentOnly"] == true && existing_chat.chat["remote"].is_null() {
        tx.execute(
            "UPDATE chat_records SET data = json_set(data, '$.title', ?) WHERE session = ?",
            rusqlite::params![&title, session_id],
        )?;
        session_store::upsert_session(
            &tx,
            session_id,
            &json!({
                "title": title,
                "repoDocument": meta.file_path.is_some(),
                "activeDocId": doc_id,
            }),
        )?;
    } else {
        session_store::upsert_session(&tx, session_id, &json!({ "activeDocId": doc_id }))?;
    }
    tx.commit()?;
    Ok(json!({
        "docId": doc_id,
        "path": meta.file_path,
        "version": version,
        "title": title,
    }))
}

fn resolve_doc_id(
    db: &rusqlite::Connection,
    w: &Workspace,
    session_id: &str,
    explicit: Option<&str>,
) -> Result<Option<String>> {
    if let Some(doc_id) = explicit.filter(|s| !s.is_empty()) {
        if let Some(meta) = store::document_meta(db, doc_id)? {
            if let Some(repo) = w.repo.as_deref().and_then(|p| p.to_str()) {
                ensure!(
                    meta.repo_path.is_empty() || meta.repo_path == repo,
                    "This document belongs to a different repository."
                );
            }
        }
        return Ok(Some(doc_id.to_owned()));
    }
    session_store::active_doc_id(db, session_id)
}

impl Workspace {
    fn evidence_repo(&self) -> Result<code_evidence::EvidenceRepo<'_>> {
        Ok(code_evidence::EvidenceRepo {
            path: self.repo.as_deref().context("Choose a folder first")?,
            identity: self.folder_identity.as_deref(),
        })
    }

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
        let path = self
            .db
            .as_deref()
            .ok_or_else(|| anyhow!("Open a repository first"))?;
        store::open(path)
    }
    pub fn running(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.running())
    }

    fn visible_folder(&self, binding: &FolderBinding) -> Result<&Path> {
        ensure!(
            self.repo.as_deref() == Some(Path::new(&binding.folder))
                && self.folder_identity.as_deref() == Some(binding.identity.as_str()),
            "{}",
            session_store::CHANGED_FOLDER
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
        type Binding = (String, Option<String>);
        let binding: Option<Binding> = folders(root)?
            .query_row(
                "SELECT b.folder, f.identity FROM bindings b
                 LEFT JOIN folder_identities f USING (session)
                 WHERE b.session=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((folder, identity)) = binding else {
            self.repo = None;
            self.folder_identity = None;
            self.db = None;
            return Ok(());
        };
        let folder = PathBuf::from(folder);
        let unified = session_store::db_path(root);
        let db = unified.is_file().then_some(unified);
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
fn nvm_version(path: &Path) -> Option<(u32, u32, u32)> {
    let mut parts = path.file_name()?.to_str()?.strip_prefix('v')?.split('.');
    let version = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(version)
}

fn provider_dirs(
    path: &OsString,
    env: impl Fn(&str) -> Option<OsString>,
) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let absolute = |key| {
        env(key)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    let home = absolute("HOME");
    let explicit = std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .collect();
    let mut fallback = Vec::new();
    if let Some(home) = &home {
        fallback
            .extend([".local/bin", ".claude/local", ".claude/local/bin"].map(|dir| home.join(dir)));
    }
    if let Some(volta) =
        absolute("VOLTA_HOME").or_else(|| home.as_ref().map(|home| home.join(".volta")))
    {
        fallback.push(volta.join("bin"));
    }
    fallback.extend(absolute("NVM_BIN"));
    if let Some(nvm) = absolute("NVM_DIR").or_else(|| home.as_ref().map(|home| home.join(".nvm"))) {
        fallback.push(nvm.join("current/bin"));
        if let Ok(versions) = std::fs::read_dir(nvm.join("versions/node")) {
            let mut versions: Vec<_> = versions
                .flatten()
                .map(|entry| entry.path())
                .filter_map(|path| Some((nvm_version(&path)?, path.join("bin"))))
                .collect();
            versions.sort_unstable_by(|left, right| right.cmp(left));
            fallback.extend(versions.into_iter().map(|(_, path)| path));
        }
    }
    if let Some(prefix) = absolute("NPM_CONFIG_PREFIX").or_else(|| absolute("npm_config_prefix")) {
        fallback.push(prefix.join("bin"));
    }
    if let Some(home) = home {
        fallback.push(home.join(".npm-global/bin"));
    }
    fallback.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    (explicit, fallback)
}

fn executable(path: &Path) -> bool {
    path.metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

fn find_provider(kind: ProviderKind, dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    dirs.into_iter()
        .map(|dir| dir.join(kind.as_str()))
        .find(|path| executable(path))
}

pub(crate) fn binary(kind: ProviderKind) -> Result<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let (explicit, fallback) = provider_dirs(&path, |key| std::env::var_os(key));
    find_provider(kind, explicit.into_iter().chain(fallback)).ok_or_else(|| {
        anyhow!(
            "Install {} and make its executable available on PATH.",
            kind.as_str()
        )
    })
}

pub(crate) fn provider_command(exe: &Path) -> std::process::Command {
    let mut command = std::process::Command::new(exe);
    let path = std::env::var_os("PATH").unwrap_or_default();
    let (explicit, fallback) = provider_dirs(&path, |key| std::env::var_os(key));
    // Scripts installed by npm can use /usr/bin/env node. Give them access to
    // the selected installation and the same user-level Node locations.
    let paths = explicit
        .into_iter()
        .chain(
            exe.parent()
                .filter(|dir| dir.is_absolute())
                .map(Path::to_owned),
        )
        .chain(fallback);
    if let Ok(path) = std::env::join_paths(paths) {
        command.env("PATH", path);
    }
    command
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
        doc_id: Option<String>,
        binding: FolderBinding,
    },
    SetRepoDocumentRoots {
        roots: Vec<String>,
        binding: FolderBinding,
    },
    ListWorkspaceDocuments {},
    OpenDocument {
        doc_id: String,
        harness: Option<String>,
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
        doc_id: Option<String>,
        binding: FolderBinding,
    },
    SaveRepoDocument {
        path: String,
        version: i64,
        doc_id: Option<String>,
        binding: FolderBinding,
    },
    ReconcileRepoDocument {
        version: i64,
        observed: Option<String>,
        choice: repo_markdown::Resolution,
        doc_id: Option<String>,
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
        #[serde(default)]
        summary: Option<String>,
    },
    OpenCodeEvidence {
        id: String,
    },
    OpenCodeCitation {
        href: String,
        label: Option<String>,
        doc_id: Option<String>,
    },
    ReadCitationUpkeep {
        binding: Option<FolderBinding>,
    },
    SetCitationUpkeep {
        binding: Option<FolderBinding>,
        mode: citation_upkeep::Mode,
    },
    ReadCitationUpkeepHistory {
        doc_id: String,
        version: i64,
    },
    CheckCitations {
        doc_id: String,
        version: i64,
        source_label: Option<String>,
    },
    SaveChat {
        data: String,
        expected_revision: Option<i64>,
    },
    TurnSubmit(Submission),
    QueueFollowup(session_followup::Request),
    TurnSteer {
        target_run_id: String,
        draft_version: String,
        submission: Box<Submission>,
    },
    PromoteFollowupToSteer {
        target_run_id: String,
        id: String,
    },
    RestoreFollowup {
        id: String,
        #[serde(default)]
        swap: bool,
        replacement: Option<session_followup::Replacement>,
    },
    EditFollowup {
        id: String,
        text: String,
    },
    RemoveFollowup {
        id: String,
    },
    ReorderFollowup {
        id: String,
        before_id: Option<String>,
    },
    ResumeQueue {},
    ClearQueue {},
    SendFollowup {
        id: Option<String>,
        run_id: String,
    },
    ChatStreamReplay {
        cursor: Option<Cursor>,
        revision: i64,
    },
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
    AcknowledgeCompletion {
        id: i64,
    },
    ListSavedChats {},
    ListSessions {},
    ManageSession {
        operation: crate::session_management::Operation,
    },
    UpsertSession {
        session: Value,
    },
    ReadAgentSettings {
        binding: Option<FolderBinding>,
        harness: String,
        #[serde(default)]
        include_cleared: bool,
    },
    SetAgentSetting {
        binding: Option<FolderBinding>,
        harness: String,
        field: String,
        value: Option<String>,
    },
    SetWorkspacePref {
        key: String,
        value: String,
    },
    MigrateClientState {
        payload: Value,
    },
    ReadSessionDraft {
        since_version: Option<String>,
    },
    SaveSessionDraft {
        text: String,
        text_id: String,
        references: Value,
        version: String,
        #[serde(default)]
        skills: Vec<Value>,
    },
    AddSessionImage {
        image: crate::session_images::Upload,
    },
    RemoveSessionImage {
        id: String,
    },
    ReadSessionImage {
        id: String,
    },
    ReadSessionVisual {
        id: String,
    },
    SavePendingSubmission {
        run_id: String,
        text: String,
        text_id: String,
        references: Value,
    },
    ConsumePendingSubmission {
        run_id: String,
    },
    DeletePendingSubmission {
        run_id: String,
    },
    ReadDocReviewState {
        doc_id: Option<String>,
    },
    SaveDocReviewState {
        doc_id: Option<String>,
        patch: Value,
    },
    ReadChat {},
    ReadScreen {},
    ListHarnesses {},
    ListHarnessCommands {
        harness: String,
        binding: FolderBinding,
    },
    ListHarnessSettings {
        harness: String,
        binding: Option<FolderBinding>,
        #[serde(default)]
        force: bool,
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
    ReadExternalSessionImage {
        harness: String,
        upstream_id: String,
        cursor: Option<String>,
        image_id: String,
        binding: FolderBinding,
    },
    AttachExternalSession {
        harness: String,
        upstream_id: String,
        pages: Vec<crate::native_history::PageRef>,
        binding: FolderBinding,
    },
    NativeHandoff {
        action: crate::native_handoff::Action,
        handoff_id: Option<String>,
        binding: FolderBinding,
    },
    Snapshot {
        has_local_draft: Option<bool>,
        doc_id: Option<String>,
    },
    RecordDiagramPreviewWidth {
        width: u32,
        source: diagram_preview::WidthSource,
        doc_id: Option<String>,
        binding: FolderBinding,
    },
    ListVersions {
        doc_id: Option<String>,
    },
    ListVersionHistory {
        doc_id: Option<String>,
    },
    CompareVersions {
        from: i64,
        to: i64,
        doc_id: Option<String>,
    },
    ListChanges {
        doc_id: Option<String>,
    },
    CommitChanges {
        head: i64,
        operation: String,
        picks: Vec<crate::review_queue::Pick>,
        revision_note: Option<String>,
        doc_id: Option<String>,
    },
    CommitDiagramEdit {
        base: i64,
        operation: String,
        body: String,
        draft: Option<i64>,
        doc_id: Option<String>,
    },
    ReadVersion {
        version: i64,
        doc_id: Option<String>,
    },
    ReadCopyVersion {
        version: i64,
        doc_id: Option<String>,
    },
    ResolveComment {
        comment_id: String,
        version: i64,
        doc_id: Option<String>,
    },
    ReopenComment {
        comment_id: String,
        resolved_version: i64,
        doc_id: Option<String>,
    },
    PostCommentReply {
        doc_id: String,
        comment_id: String,
        operation_id: String,
        reply: String,
    },
    Suggest {
        base: i64,
        op: String,
        edits: Vec<store::Edit>,
        replaces: Option<i64>,
        draft: Option<i64>,
        doc_id: Option<String>,
    },
    Dismiss {
        id: i64,
        doc_id: Option<String>,
    },
    Apply {
        head: i64,
        ids: Vec<i64>,
        doc_id: Option<String>,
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
        doc_id: String,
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
                doc_id,
                path,
                version,
                base,
            } => repo_markdown::compare(
                &store::connect(&db)?,
                &doc_id,
                &self.repo,
                &path,
                version,
                base,
            ),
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
                doc_id,
                ..
            } => {
                let db = workspace.db()?;
                let doc_id = resolve_doc_id(&db, workspace, session_id, doc_id.as_deref())?
                    .context("Commit the document before comparing it with the repository.")?;
                RepositoryQuery::Compare {
                    db: workspace.db.clone().context("Open a workspace first.")?,
                    doc_id,
                    path: path.clone(),
                    version: *version,
                    base: *base,
                }
            }
            _ => unreachable!(),
        };
        Ok(RepositoryRequest { repo, query })
    }))
}

const HARNESS_SETTINGS_TTL: Duration = Duration::from_secs(300);
type HarnessSettingsKey = (ProviderKind, Option<FolderBinding>);

#[derive(Default)]
struct HarnessSettingsCache(Mutex<HashMap<HarnessSettingsKey, (Instant, Value)>>);

impl HarnessSettingsCache {
    fn get(&self, key: &HarnessSettingsKey) -> Option<Value> {
        let cache = self.0.lock().unwrap_or_else(|err| err.into_inner());
        cache
            .get(key)
            .filter(|(time, _)| time.elapsed() < HARNESS_SETTINGS_TTL)
            .map(|(_, value)| value.clone())
    }

    fn insert(&self, key: HarnessSettingsKey, value: Value) {
        let mut cache = self.0.lock().unwrap_or_else(|err| err.into_inner());
        cache.retain(|_, (time, _)| time.elapsed() < HARNESS_SETTINGS_TTL);
        if cache.len() >= 128 && !cache.contains_key(&key) {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, (time, _))| *time)
                .map(|(key, _)| key.clone())
            {
                cache.remove(&oldest);
            }
        }
        cache.insert(key, (Instant::now(), value));
    }
}

pub enum ProviderRequest {
    Settings(SettingsRequest),
    Bound(BoundProviderRequest),
}

pub struct SettingsRequest {
    state: Shared,
    key: HarnessSettingsKey,
    force: bool,
}

impl ProviderRequest {
    pub fn cached_settings(&self) -> Option<Value> {
        match self {
            Self::Settings(request) if !request.force => {
                request.state.harness_settings.get(&request.key)
            }
            _ => None,
        }
    }

    pub fn run(self) -> Result<Value, String> {
        if let Some(cached) = self.cached_settings() {
            return Ok(cached);
        }
        match self {
            Self::Settings(request) => request.discover().map_err(|err| err.to_string()),
            Self::Bound(request) => request.run(),
        }
    }
}

impl SettingsRequest {
    fn discover(self) -> Result<Value> {
        let (kind, binding) = &self.key;
        let folder = if let Some(binding) = binding {
            let folder = PathBuf::from(&binding.folder);
            require_folder(&folder, &binding.identity)?;
            folder
        } else {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_dir())
                .unwrap_or_else(std::env::temp_dir)
        };
        let value = kind.discover_settings(&folder, binary)?;
        if value["modelOptions"].is_array() {
            self.state.harness_settings.insert(self.key, value.clone());
        }
        Ok(value)
    }
}

pub struct BoundProviderRequest {
    root: PathBuf,
    session: String,
    binding: FolderBinding,
    updates: Arc<Publisher>,
    kind: ProviderQuery,
}

enum ProviderQuery {
    Commands(String),
    ExternalSessions {
        harness: String,
        upstream_id: Option<String>,
        cursor: Option<String>,
        image_id: Option<String>,
    },
    AttachExternalSession {
        harness: String,
        upstream_id: String,
        pages: Vec<crate::native_history::PageRef>,
    },
    NativeHandoff {
        action: crate::native_handoff::Action,
        handoff_id: Option<String>,
    },
}

impl BoundProviderRequest {
    fn run(self) -> Result<Value, String> {
        let folder = Path::new(&self.binding.folder);
        let identity = &self.binding.identity;
        require_folder(folder, identity).map_err(|err| err.to_string())?;
        let result = (|| match self.kind {
            ProviderQuery::Commands(harness) => {
                let kind =
                    ProviderKind::try_from(harness.as_str()).map_err(|error| anyhow!(error))?;
                kind.discover_commands(folder, binary)
            }
            ProviderQuery::ExternalSessions {
                harness,
                upstream_id,
                cursor,
                image_id,
            } => {
                let kind =
                    ProviderKind::try_from(harness.as_str()).map_err(|error| anyhow!(error))?;
                let Some(upstream) = upstream_id else {
                    return kind.list_sessions(folder, cursor.as_deref(), binary);
                };
                let page = kind.read_session(folder, &upstream, cursor.as_deref(), binary)?;
                let result = match image_id {
                    Some(id) => page.image(&id, (folder, identity))?,
                    None => page.preview(),
                };
                require_folder(folder, identity)?;
                session_store::require_binding(
                    &folders(&self.root)?,
                    &self.session,
                    &self.binding,
                )?;
                Ok(result)
            }
            ProviderQuery::AttachExternalSession {
                harness,
                upstream_id,
                pages,
            } => {
                let kind = ProviderKind::try_from(harness.as_str()).map_err(anyhow::Error::msg)?;
                let saved = crate::native_history::attach(
                    &self.root,
                    &self.session,
                    &self.binding,
                    kind,
                    &upstream_id,
                    pages,
                )?;
                if let Some(id) = saved["id"].as_str() {
                    invalidate(&self.updates, &self.root, id, Scope::Catalog);
                }
                Ok(saved)
            }
            ProviderQuery::NativeHandoff { action, handoff_id } => {
                let result = crate::native_handoff::request(
                    &self.root,
                    &self.session,
                    &self.binding,
                    action,
                    handoff_id.as_deref(),
                )?;
                if let Ok(revision) = folders(&self.root)
                    .and_then(|db| session_store::chat_revision(&db, &self.session))
                {
                    self.updates
                        .invalidate(&self.session, revision, Scope::Snapshot);
                    self.updates
                        .invalidate(&self.session, revision, Scope::Catalog);
                }
                Ok(result)
            }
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
    if let Command::ListHarnessSettings {
        harness,
        binding,
        force,
    } = command
    {
        return Some((|| {
            ensure_id(session_id).map_err(|err| err.to_string())?;
            let kind = ProviderKind::try_from(harness.as_str())?;
            if let Some(binding) = binding {
                with(state, session_id, |workspace| {
                    workspace.refresh_binding(root, session_id)?;
                    workspace.visible_folder(binding)?;
                    Ok(())
                })?;
            }
            Ok(ProviderRequest::Settings(SettingsRequest {
                state: state.clone(),
                key: (kind, binding.clone()),
                force: *force,
            }))
        })());
    }
    let (kind, binding) = match command {
        Command::ListHarnessCommands { harness, binding } => {
            (ProviderQuery::Commands(harness.clone()), binding)
        }
        Command::ListExternalSessions {
            harness,
            cursor,
            binding,
        } => (
            ProviderQuery::ExternalSessions {
                harness: harness.clone(),
                upstream_id: None,
                cursor: cursor.clone(),
                image_id: None,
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
                image_id: None,
            },
            binding,
        ),
        Command::ReadExternalSessionImage {
            harness,
            upstream_id,
            cursor,
            image_id,
            binding,
        } => (
            ProviderQuery::ExternalSessions {
                harness: harness.clone(),
                upstream_id: Some(upstream_id.clone()),
                cursor: cursor.clone(),
                image_id: Some(image_id.clone()),
            },
            binding,
        ),
        Command::AttachExternalSession {
            harness,
            upstream_id,
            pages,
            binding,
        } => (
            ProviderQuery::AttachExternalSession {
                harness: harness.clone(),
                upstream_id: upstream_id.clone(),
                pages: pages.clone(),
            },
            binding,
        ),
        Command::NativeHandoff {
            action,
            handoff_id,
            binding,
        } if !matches!(action, crate::native_handoff::Action::Inspect) => (
            ProviderQuery::NativeHandoff {
                action: *action,
                handoff_id: handoff_id.clone(),
            },
            binding,
        ),
        _ => return None,
    };
    Some(with(state, session_id, |w| {
        w.refresh_binding(root, session_id)?;
        w.visible_folder(binding)?;
        Ok(ProviderRequest::Bound(BoundProviderRequest {
            root: root.to_path_buf(),
            session: session_id.to_owned(),
            binding: binding.clone(),
            updates: state.chat_updates.clone(),
            kind,
        }))
    }))
}

fn submit(
    root: &Path,
    state: &Shared,
    w: &mut Workspace,
    session: &str,
    mut submission: Submission,
    followup: Option<&session_followup::Claim<'_>>,
) -> Result<Value> {
    ensure_id(&submission.run_id)?;
    let mut db = folders(root)?;
    let images = crate::session_images::submission_images(&db, session, &mut submission.user_item)?;
    if session_store::duplicate(&db, session, &submission)? {
        return Ok(serde_json::to_value(session_store::recover(
            &mut db, root, session,
        )?)?);
    }
    w.refresh_binding(root, session)?;
    let claim =
        session_store::lock(root, session)?.context("Another turn is active in this chat.")?;
    crate::session_management::require_open(&db, session)?;
    let folder = w.visible_folder(&submission.binding)?.to_owned();
    let current = session_store::recover_locked(&mut db, root, session)?;
    ensure!(
        submission.expected_revision == current.revision,
        "The chat changed. Refresh it before sending."
    );
    if followup.is_none()
        && current
            .turn
            .as_ref()
            .is_some_and(|turn| turn.state == session_store::Status::Completed || turn.steered_stop)
    {
        ensure!(
            session_followup::paused_reason(&db, session)?.is_some()
                || session_followup::queued(&db, session, None)?.is_none(),
            "This chat is sending its queued messages."
        );
    }
    session_followup::validate_item(&submission)?;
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
    let resume = remote.or(submission.resume.as_deref());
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
    let provider = provider
        .with_images(images)
        .with_skills(submission.skills.clone());
    let cursor = state.chat_updates.cursor(&submission.run_id, 1);
    let (snapshot, ops) = session_store::claim(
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
        followup,
        Some(cursor.clone()),
    )?;
    state.chat_updates.publish(
        session,
        &cursor,
        snapshot.revision,
        Body::Checkpoint {
            base_revision: current.revision,
            through_seq: cursor.through_seq,
            ops,
            turn: Some(serde_json::to_value(&snapshot.turn)?),
            unread_completion: None,
            chat: Default::default(),
        },
    );
    state
        .chat_updates
        .invalidate(session, snapshot.revision, Scope::Catalog);
    if followup.is_some() {
        state
            .chat_updates
            .queue_updated(&db, session, snapshot.revision);
    }
    let command = binary(kind).and_then(|binary| {
        let app = std::env::current_exe()?;
        Ok(provider.launch(&binary, &app, &artifact_db, session, &submission.run_id))
    });
    let initial = serde_json::to_value(&snapshot)?;
    let after_turn = {
        let state = Arc::downgrade(state);
        let root = root.to_path_buf();
        let session = session.to_owned();
        move || {
            if let Some(state) = state.upgrade() {
                continue_followup(&root, &state, &session);
            }
        }
    };
    let after_accept = if !external
        && resume.is_none()
        && !current.chat["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["kind"] == "user"))
        && current.turn.as_ref().is_none_or(|turn| !turn.accepted)
        && current.chat["documentOnly"] != true
        && session_store::auto_thread_titles(&db).unwrap_or(false)
        && matches!(kind, ProviderKind::Claude | ProviderKind::Codex)
    {
        let item = &submission.user_item;
        let message = item["displayText"]
            .as_str()
            .or_else(|| item["text"].as_str())
            .unwrap_or_default();
        let message: String = message.trim().chars().take(1200).collect();
        (!message.is_empty())
            .then(|| title_on_accept(root, state, session, kind, &submission.binding, message))
    } else {
        None
    };
    w.turn = Some(session_runtime::start_with_accept(
        session_runtime::Start {
            db,
            updates: state.chat_updates.clone(),
            root: root.to_owned(),
            session: session.to_owned(),
            harness: submission.harness,
            external,
            prompt: submission.prompt,
            provider,
            command,
            snapshot,
            claims: (claim, native_claim),
            after_turn: Some(Box::new(after_turn)),
            folder,
            identity,
        },
        after_accept,
    )?);
    Ok(initial)
}

fn title_on_accept(
    root: &Path,
    state: &Shared,
    session: &str,
    kind: ProviderKind,
    binding: &FolderBinding,
    message: String,
) -> Box<dyn FnOnce() + Send> {
    let root = root.to_owned();
    let state = Arc::downgrade(state);
    let session = session.to_owned();
    let binding = binding.clone();
    Box::new(move || {
        crate::provider::title_gen::enqueue(Box::new(move || {
            let run = || -> Result<()> {
                let Some(state) = state.upgrade() else {
                    return Ok(());
                };
                let mut db = folders(&root)?;
                if !session_store::can_generate_title(&db, &session)? {
                    return Ok(());
                }
                let folder = Path::new(&binding.folder);
                require_folder(folder, &binding.identity)?;
                let models = state
                    .harness_settings
                    .get(&(kind, Some(binding.clone())))
                    .or_else(|| state.harness_settings.get(&(kind, None)))
                    .unwrap_or(Value::Null);
                let exe = binary(kind)?;
                let Some(title) =
                    crate::provider::title_gen::generate(kind, &exe, folder, &models, &message)
                else {
                    return Ok(());
                };
                let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let saved = session_store::can_generate_title(&tx, &session)?
                    && session_store::set_generated_title(&tx, &session, &title)?;
                let revision = session_store::chat_revision(&tx, &session)?;
                tx.commit()?;
                if saved {
                    state
                        .chat_updates
                        .invalidate(&session, revision, Scope::Catalog);
                }
                Ok(())
            };
            let _ = run();
        }));
    })
}

fn continue_followup(root: &Path, state: &Shared, session: &str) {
    if let Err(error) = with(state, session, |w| {
        let mut db = folders(root)?;
        if session_followup::paused_reason(&db, session)?.is_some()
            || crate::session_management::require_open(&db, session).is_err()
        {
            return Ok(());
        }
        let Some(queued) = session_followup::queued(&db, session, None)? else {
            return Ok(());
        };
        let snapshot = session_store::recover(&mut db, root, session)?;
        let Some(turn) = &snapshot.turn else {
            return Ok(());
        };
        let resume_steer = turn.steered_stop
            && turn.state == session_store::Status::Interrupted
            && queued.steer_for_run.as_deref() == Some(&turn.run_id);
        if let Some(reason) = session_followup::failure_reason(turn.state).filter(|_| !resume_steer)
        {
            // Includes legacy queues whose preceding turn ended before pause state was introduced.
            session_followup::pause(&db, session, reason)?;
            state
                .chat_updates
                .queue_updated(&db, session, snapshot.revision);
            return Ok(());
        }
        if (!resume_steer && turn.state != session_store::Status::Completed)
            || session_followup::paused_reason(&db, session)?.is_some()
        {
            return Ok(());
        }
        let next_run = if queued.attempt_run.is_some() {
            queue_run_id(&db)?
        } else {
            queued.submission.run_id.clone()
        };
        let result = if snapshot.native_handoff {
            Err(anyhow!("Return from the terminal to resume the queue."))
        } else {
            dispatch_followup(
                root,
                state,
                w,
                session,
                &queued,
                snapshot.revision,
                &next_run,
                session_followup::Dispatch::Automatic,
            )
        };
        if let Err(error) = result {
            // A different host may own the chat or have already changed the queue.
            if let Some(_lock) = session_store::lock(root, session)? {
                session_followup::block(
                    &mut db,
                    session,
                    &queued,
                    snapshot.revision,
                    &error.to_string(),
                )?;
                state
                    .chat_updates
                    .queue_updated(&db, session, snapshot.revision);
            }
        }
        Ok(())
    }) {
        eprintln!("Could not continue a queued message: {error}");
    }
}

pub fn recover_followups(root: &Path, state: &Shared) {
    let root = root.to_path_buf();
    let state = Arc::downgrade(state);
    std::thread::spawn(move || match session_followup::automatic_sessions(&root) {
        Ok(sessions) => {
            for session in sessions {
                let Some(state) = state.upgrade() else { break };
                continue_followup(&root, &state, &session);
            }
        }
        Err(error) => eprintln!("Could not recover queued messages: {error}"),
    });
}

fn send_followup(
    root: &Path,
    state: &Shared,
    w: &mut Workspace,
    session: &str,
    id: Option<&str>,
    run_id: Option<&str>,
) -> Result<Value> {
    let mut db = folders(root)?;
    crate::session_management::require_open(&db, session)?;
    let queued =
        session_followup::queued(&db, session, id)?.context("The queued message changed.")?;
    let snapshot = session_store::recover(&mut db, root, session)?;
    if let Some(run_id) = run_id {
        return dispatch_followup(
            root,
            state,
            w,
            session,
            &queued,
            snapshot.revision,
            run_id,
            session_followup::Dispatch::Send,
        );
    }
    if snapshot.active() && session_followup::unpause_active(&mut db, session, snapshot.revision)? {
        state
            .chat_updates
            .queue_updated(&db, session, snapshot.revision);
        return Ok(serde_json::to_value(snapshot)?);
    }
    let snapshot = session_store::recover(&mut db, root, session)?;
    let queued =
        session_followup::queued(&db, session, None)?.context("The queued message changed.")?;
    let next_run = queue_run_id(&db)?;
    dispatch_followup(
        root,
        state,
        w,
        session,
        &queued,
        snapshot.revision,
        &next_run,
        session_followup::Dispatch::Resume,
    )
}

fn queue_run_id(db: &rusqlite::Connection) -> Result<String> {
    Ok(db.query_row(
        "SELECT lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-'||hex(randomblob(2))||'-'||hex(randomblob(2))||'-'||hex(randomblob(6)))",
        [], |row| row.get(0),
    )?)
}

#[allow(clippy::too_many_arguments)]
fn dispatch_followup(
    root: &Path,
    state: &Shared,
    w: &mut Workspace,
    session: &str,
    queued: &session_followup::Queued,
    revision: i64,
    run_id: &str,
    mode: session_followup::Dispatch,
) -> Result<Value> {
    let mut submission = queued.submission.clone();
    submission.expected_revision = revision;
    submission.run_id = run_id.to_owned();
    submission.user_item["id"] = json!(run_id);
    submit(
        root,
        state,
        w,
        session,
        submission,
        Some(&queued.claim(run_id, mode)),
    )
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
                let current =
                    turn_state(root, state, session, None).map_err(|error| error.to_string())?;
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
    let current = turn_state(root, state, session, None).map_err(|error| error.to_string())?;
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

fn invalidate(updates: &Publisher, root: &Path, session: &str, scope: Scope) {
    // Notification failures must not turn a successful mutation into a retry.
    match folders(root).and_then(|db| session_store::chat_revision(&db, session)) {
        Ok(revision) => updates.invalidate(session, revision, scope),
        Err(error) => eprintln!("Could not read chat revision for notification: {error}"),
    }
}

fn turn_state(root: &Path, state: &Shared, session: &str, since: Option<i64>) -> Result<Value> {
    let mut db = folders(root)?;
    let (snapshot, recovered) = session_store::snapshot(&mut db, root, session, since)?;
    if let Some(snapshot) = snapshot.as_ref().filter(|_| recovered) {
        if let Some(turn) = &snapshot.turn {
            state.chat_updates.forget(session, Some(&turn.run_id));
        }
        state
            .chat_updates
            .invalidate(session, snapshot.revision, Scope::Snapshot);
        state
            .chat_updates
            .invalidate(session, snapshot.revision, Scope::Catalog);
        state
            .chat_updates
            .queue_updated(&db, session, snapshot.revision);
    }
    let foreign_run = snapshot.as_ref().is_some_and(|snapshot| {
        snapshot.active()
            && snapshot
                .stream_cursor
                .as_ref()
                .is_none_or(|cursor| cursor.host_epoch != state.chat_updates.epoch())
    });
    let mut value = serde_json::to_value(snapshot)?;
    if foreign_run {
        value["streamAvailable"] = Value::Bool(false);
    }
    session_followup::add_to_snapshot(&db, session, &mut value)?;
    Ok(value)
}

pub fn dispatch(
    root: &Path,
    state: &Shared,
    session_id: &str,
    request: Command,
) -> Result<Value, String> {
    let request = match request {
        Command::ReadCitationUpkeep { ref binding }
        | Command::SetCitationUpkeep { ref binding, .. } => {
            let setting = match request {
                Command::SetCitationUpkeep { mode, .. } => Some(mode),
                _ => None,
            };
            return citation_upkeep::workspace_mode(root, session_id, binding.as_ref(), setting)
                .map(|mode| json!({"mode":mode}))
                .map_err(|error| error.to_string());
        }
        Command::CheckCitations {
            doc_id,
            version,
            source_label,
        } => {
            return check_citations(root, session_id, &doc_id, version, source_label.as_deref())
                .map_err(|error| error.to_string());
        }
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
        Command::TurnSteer {
            target_run_id,
            draft_version,
            submission,
        } => {
            return control(
                root,
                state,
                session_id,
                &target_run_id,
                Control::Steer {
                    target_run_id: target_run_id.clone(),
                    source: session_followup::SteerSource::Draft {
                        version: draft_version,
                        submission,
                    },
                },
            );
        }
        Command::PromoteFollowupToSteer { target_run_id, id } => {
            return control(
                root,
                state,
                session_id,
                &target_run_id,
                Control::Steer {
                    target_run_id: target_run_id.clone(),
                    source: session_followup::SteerSource::Queued(id),
                },
            );
        }
        Command::TurnStop { run_id } => {
            return control(root, state, session_id, &run_id, Control::Stop)
        }
        Command::ChatStreamReplay { cursor, revision } => {
            ensure_id(session_id).map_err(|error| error.to_string())?;
            let mut frames = state
                .chat_updates
                .replay(session_id, cursor.as_ref(), revision);
            if frames
                .first()
                .is_some_and(|frame| matches!(frame.body, Body::Invalidate { .. }))
            {
                // A fresh terminal snapshot is sufficient if its run aged out of
                // replay or belongs to an earlier host. Active runs still need
                // explicit resync when in-memory frames are unavailable.
                if let Ok((head, Some(status))) =
                    folders(root).and_then(|db| session_store::chat_head(&db, session_id))
                {
                    if head == revision
                        && matches!(
                            status.as_str(),
                            "completed" | "failed" | "interrupted" | "uncertain"
                        )
                    {
                        frames.clear();
                    }
                }
            }
            return Ok(json!({
                "hostEpoch": state.chat_updates.epoch(),
                "frames": frames.iter().map(AsRef::as_ref).collect::<Vec<_>>(),
            }));
        }
        Command::TurnSnapshot { since } => {
            ensure_id(session_id).map_err(|error| error.to_string())?;
            return turn_state(root, state, session_id, since).map_err(|error| error.to_string());
        }
        Command::TurnAcknowledgeUncertain { run_id } => {
            ensure_id(session_id).map_err(|error| error.to_string())?;
            ensure_id(&run_id).map_err(|error| error.to_string())?;
            let acknowledge = || -> Result<Value> {
                let snapshot =
                    session_store::acknowledge_uncertain(&mut folders(root)?, session_id, &run_id)?;
                state
                    .chat_updates
                    .invalidate(session_id, snapshot.revision, Scope::Snapshot);
                state
                    .chat_updates
                    .invalidate(session_id, snapshot.revision, Scope::Catalog);
                Ok(serde_json::to_value(snapshot)?)
            };
            return acknowledge().map_err(|error| error.to_string());
        }
        Command::AcknowledgeCompletion { id } => {
            let acknowledge = || -> Result<Value> {
                ensure_id(session_id)?;
                let db = folders(root)?;
                let removed = session_store::acknowledge_completion(&db, session_id, id)?;
                if removed {
                    state.chat_updates.invalidate(
                        session_id,
                        session_store::chat_revision(&db, session_id)?,
                        Scope::Catalog,
                    );
                }
                Ok(json!(removed))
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
                | Command::ListSessions {}
                | Command::ManageSession { .. }
                | Command::UpsertSession { .. }
                | Command::ReadAgentSettings { .. }
                | Command::SetAgentSetting { .. }
                | Command::SetWorkspacePref { .. }
                | Command::MigrateClientState { .. }
                | Command::AddSessionImage { .. }
                | Command::RemoveSessionImage { .. }
                | Command::ReadSessionImage { .. }
                | Command::ReadSessionVisual { .. }
                | Command::RestoreFollowup { .. }
                | Command::ReadSessionDraft { .. }
                | Command::SaveSessionDraft { .. }
                | Command::SavePendingSubmission { .. }
                | Command::ConsumePendingSubmission { .. }
                | Command::DeletePendingSubmission { .. }
                | Command::ReadDocReviewState { .. }
                | Command::SaveDocReviewState { .. }
                | Command::ListHarnesses {}
                | Command::TraceUi { .. }
        ) {
            w.restore_binding(root, session_id)?;
        }
        let catalog = matches!(
            &request,
            Command::BindFolder { .. }
                | Command::UseFolder { .. }
                | Command::OpenDocument { .. }
                | Command::OpenRepoDocument { .. }
                | Command::SetDocumentHarness { .. }
                | Command::ManageSession { .. }
                | Command::UpsertSession { .. }
                | Command::SaveChat { .. }
                | Command::MigrateClientState { .. }
                | Command::SetWorkspacePref { .. }
                | Command::SetAgentSetting { .. }
        );
        let upsert_harness = matches!(
            &request,
            Command::UpsertSession { session }
                if session.get("harness").and_then(Value::as_str).is_some()
        );
        let snapshot = matches!(
            &request,
            Command::SetDocumentHarness { .. }
                | Command::SaveChat { .. }
                | Command::ManageSession { .. }
                | Command::OpenRepoDocument { .. }
        );
        let queue_changed = matches!(
            &request,
            Command::QueueFollowup(_)
                | Command::RestoreFollowup { .. }
                | Command::EditFollowup { .. }
                | Command::RemoveFollowup { .. }
                | Command::ReorderFollowup { .. }
                | Command::ClearQueue {}
                | Command::ManageSession {
                    operation: crate::session_management::Operation::Archive
                }
        );
        let result = dispatch_workspace(root, state, w, session_id, request)?;
        let snapshot = snapshot || (upsert_harness && result["started"] != true);
        if queue_changed {
            match folders(root).and_then(|db| {
                let revision = session_store::chat_revision(&db, session_id)?;
                state.chat_updates.queue_updated(&db, session_id, revision);
                Ok(())
            }) {
                Ok(()) => {}
                Err(error) => eprintln!("Could not notify chat about queued messages: {error}"),
            }
            if let Some(version) = result["draft"]["version"].as_str() {
                invalidate(
                    &state.chat_updates,
                    root,
                    session_id,
                    Scope::Draft {
                        draft_version: version.into(),
                    },
                );
            }
        }
        if catalog {
            invalidate(&state.chat_updates, root, session_id, Scope::Catalog);
        }
        if snapshot {
            invalidate(&state.chat_updates, root, session_id, Scope::Snapshot);
        }
        Ok(result)
    })
}

fn check_citations(
    root: &Path,
    session_id: &str,
    doc_id: &str,
    version: i64,
    source_label: Option<&str>,
) -> Result<Value> {
    ensure_id(session_id)?;
    let db = store::connect_read_only(&session_store::db_path(root))?;
    let tx = db.unchecked_transaction()?;
    let (folder, identity): (String, Option<String>) = tx
        .query_row(
            "SELECT b.folder, f.identity FROM bindings b
             LEFT JOIN folder_identities f USING (session)
             WHERE b.session=?",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .context("Choose a folder first")?;
    let repo = code_evidence::EvidenceRepo {
        path: Path::new(&folder),
        identity: identity.as_deref(),
    };
    code_evidence::audit::check(&tx, repo, doc_id, Some(version), source_label)
}

fn dispatch_workspace(
    root: &Path,
    state: &Shared,
    w: &mut Workspace,
    session_id: &str,
    request: Command,
) -> Result<Value> {
    match request {
        Command::NativeHandoff {
            action: crate::native_handoff::Action::Inspect,
            binding,
            ..
        } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            crate::native_handoff::request(
                root,
                session_id,
                &binding,
                crate::native_handoff::Action::Inspect,
                None,
            )
        }
        Command::ListExternalSessions { .. }
        | Command::ReadExternalSession { .. }
        | Command::ReadExternalSessionImage { .. }
        | Command::AttachExternalSession { .. }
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
        Command::ListWorkspaceDocuments {} => {
            let folder = w
                .folder()?
                .to_str()
                .context("Folder name is not valid UTF-8")?
                .to_owned();
            session_store::list_workspace_documents(&folders(root)?, session_id, &folder)
        }
        Command::OpenDocument { doc_id, harness } => {
            w.refresh_binding(root, session_id)?;
            open_workspace_document(root, w, session_id, &doc_id, harness.as_deref())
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
        Command::RepoDocumentStatus { binding, doc_id } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            let db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("Commit the document before saving to the repository.")?;
            let mut status = repo_markdown::status_doc(&db, &id, &w.markdown_repo()?)?;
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
            doc_id,
            binding,
        } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            let mut db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("Commit the document before saving to the repository.")?;
            let folder = w
                .folder()?
                .to_str()
                .context("Folder name is not valid UTF-8")?
                .to_owned();
            repo_markdown::save_doc(&mut db, &id, &folder, &w.markdown_repo()?, version, &path)
        }
        Command::ReconcileRepoDocument {
            version,
            observed,
            choice,
            doc_id,
            binding,
        } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            let mut db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("This document has no repository path.")?;
            repo_markdown::reconcile_doc(
                &mut db,
                &id,
                &w.markdown_repo()?,
                version,
                observed.as_deref(),
                choice,
            )
        }
        Command::ListCodeFiles {} => Ok(json!(code_evidence::list_files(w.folder()?)?)),
        Command::InspectCodeFile { path } => {
            Ok(json!(code_evidence::inspect(w.evidence_repo()?, &path)?))
        }
        Command::CaptureCodeEvidence {
            path,
            revision,
            start_line,
            end_line,
            symbol,
            summary,
        } => code_evidence::capture(
            &w.db()?,
            w.evidence_repo()?,
            &path,
            &revision,
            start_line,
            end_line,
            symbol,
            summary,
        ),
        Command::ReadCitationUpkeepHistory { doc_id, version } => {
            let db = w.db()?;
            let repo = w.evidence_repo()?;
            let doc =
                store::document_meta(&db, &doc_id)?.context("This document is unavailable.")?;
            ensure!(
                repo.path.to_str() == Some(doc.repo_path.as_str()),
                "This document belongs to a different repository."
            );
            code_evidence::upkeep::history(&db, &doc_id, version)
        }
        Command::OpenCodeEvidence { id } => code_evidence::open(&w.db()?, w.evidence_repo()?, &id),
        Command::OpenCodeCitation {
            href,
            label,
            doc_id,
        } => {
            let db = w.db()?;
            let doc_path = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .map(|id| repo_markdown::bound_path(&db, &id))
                .transpose()?
                .flatten();
            code_evidence::open_citation(
                &db,
                w.evidence_repo()?,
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
        Command::TurnSubmit(submission) => submit(root, state, w, session_id, submission, None),
        Command::QueueFollowup(request) => {
            session_followup::enqueue(&mut folders(root)?, session_id, request)
        }
        Command::RestoreFollowup {
            id,
            swap,
            replacement,
        } => {
            session_followup::restore_draft(&mut folders(root)?, session_id, &id, swap, replacement)
        }
        Command::EditFollowup { id, text } => {
            session_followup::edit(&mut folders(root)?, session_id, &id, &text)
        }
        Command::RemoveFollowup { id } => {
            session_followup::remove(&mut folders(root)?, session_id, Some(&id))
        }
        Command::ReorderFollowup { id, before_id } => {
            session_followup::reorder(&mut folders(root)?, session_id, &id, before_id.as_deref())
        }
        Command::ClearQueue {} => session_followup::remove(&mut folders(root)?, session_id, None),
        Command::ResumeQueue {} => send_followup(root, state, w, session_id, None, None),
        Command::SendFollowup { id, run_id } => {
            send_followup(root, state, w, session_id, id.as_deref(), Some(&run_id))
        }
        Command::TurnSnapshot { .. }
        | Command::ChatStreamReplay { .. }
        | Command::CheckCitations { .. }
        | Command::ReadCitationUpkeep { .. }
        | Command::SetCitationUpkeep { .. }
        | Command::TurnAnswer { .. }
        | Command::TurnSteer { .. }
        | Command::PromoteFollowupToSteer { .. }
        | Command::TurnStop { .. }
        | Command::TurnAcknowledgeUncertain { .. }
        | Command::AcknowledgeCompletion { .. } => {
            unreachable!()
        }
        Command::ListSavedChats {} => saved_chats(root),
        Command::ListSessions {} => {
            let mut catalog = session_store::list_sessions(&folders(root)?, root)?;
            catalog["dataDirectory"] = json!(std::path::absolute(root)?.to_str());
            Ok(catalog)
        }
        Command::ManageSession { operation } => {
            let result = crate::session_management::manage(root, session_id, operation)?;
            if result["deleted"] == true {
                state.chat_updates.forget(session_id, None);
                *w = Workspace::default();
            }
            Ok(result)
        }
        Command::UpsertSession { session } => {
            let mut db = folders(root)?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let record = session_store::upsert_session(&tx, session_id, &session)?;
            tx.commit()?;
            Ok(record)
        }
        Command::ReadAgentSettings {
            binding,
            harness,
            include_cleared,
        } => {
            let db = folders(root)?;
            if include_cleared {
                session_store::read_agent_setting_overrides(
                    &db,
                    session_id,
                    binding.as_ref(),
                    &harness,
                )
            } else {
                session_store::read_agent_settings(&db, session_id, binding.as_ref(), &harness)
            }
        }
        Command::SetAgentSetting {
            binding,
            harness,
            field,
            value,
        } => {
            session_store::set_agent_setting(
                &mut folders(root)?,
                session_id,
                binding.as_ref(),
                &harness,
                &field,
                value.as_deref(),
            )?;
            Ok(Value::Null)
        }
        Command::SetWorkspacePref { key, value } => {
            session_store::set_workspace_pref(&folders(root)?, &key, &value)?;
            Ok(Value::Null)
        }
        Command::MigrateClientState { payload } => {
            session_store::migrate_client_state(&mut folders(root)?, &payload)
        }
        Command::ReadSessionDraft { since_version } => {
            session_store::read_session_draft(&folders(root)?, session_id, since_version.as_deref())
        }
        Command::SaveSessionDraft {
            text,
            text_id,
            references,
            version,
            skills,
        } => {
            session_store::save_session_draft(
                &folders(root)?,
                session_id,
                &text,
                &text_id,
                &references,
                &version,
                &skills,
            )?;
            invalidate(
                &state.chat_updates,
                root,
                session_id,
                Scope::Draft {
                    draft_version: version,
                },
            );
            Ok(Value::Null)
        }
        Command::AddSessionImage { image } => {
            crate::session_images::add(&mut folders(root)?, session_id, image)
        }
        Command::RemoveSessionImage { id } => {
            crate::session_images::remove(&mut folders(root)?, session_id, &id)
        }
        Command::ReadSessionImage { id } => {
            crate::session_images::read(&folders(root)?, session_id, &id)
        }
        Command::ReadSessionVisual { id } => {
            crate::chat_visuals::read(&folders(root)?, session_id, &id)
        }
        Command::SavePendingSubmission {
            run_id,
            text,
            text_id,
            references,
        } => {
            session_store::save_pending_submission(
                &folders(root)?,
                session_id,
                &run_id,
                &text,
                &text_id,
                &references,
            )?;
            Ok(Value::Null)
        }
        Command::ConsumePendingSubmission { run_id } => {
            session_store::consume_pending_submission(&mut folders(root)?, session_id, &run_id)
        }
        Command::DeletePendingSubmission { run_id } => {
            session_store::delete_pending_submission(&folders(root)?, session_id, &run_id)?;
            Ok(Value::Null)
        }
        Command::ReadDocReviewState { doc_id } => {
            let db = folders(root)?;
            let id = doc_id
                .filter(|s| !s.is_empty())
                .or(session_store::active_doc_id(&db, session_id)?)
                .unwrap_or_else(|| store::DEFAULT_DOC.to_owned());
            session_store::read_doc_review_state(&db, session_id, &id)
        }
        Command::SaveDocReviewState { doc_id, patch } => {
            let mut db = folders(root)?;
            let id = doc_id
                .filter(|s| !s.is_empty())
                .or(session_store::active_doc_id(&db, session_id)?)
                .unwrap_or_else(|| store::DEFAULT_DOC.to_owned());
            session_store::save_doc_review_state(&mut db, session_id, &id, &patch)
        }
        Command::ReadChat {} => Ok(json!(session_store::read_chat_data(
            &folders(root)?,
            session_id
        )?)),
        Command::ReadScreen {} => {
            let data: Option<String> = folders(root)?
                .query_row(
                    "SELECT screen FROM transcripts WHERE session=?",
                    [session_id],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(json!(data))
        }
        Command::Snapshot {
            has_local_draft,
            doc_id,
        } => {
            let db = w.db()?;
            let Some(id) = resolve_doc_id(&db, w, session_id, doc_id.as_deref())? else {
                return Ok(Value::Null);
            };
            let mut snap = store::snapshot_doc(&db, &id, has_local_draft.unwrap_or(false))?;
            if !snap.is_null() {
                snap["attached_sessions"] = json!(session_store::attached_sessions(&db, &id)?);
            }
            Ok(snap)
        }
        Command::RecordDiagramPreviewWidth {
            width,
            source,
            doc_id,
            binding,
        } => {
            w.refresh_binding(root, session_id)?;
            w.visible_folder(&binding)?;
            let db = w.db()?;
            let doc_id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?;
            diagram_preview::record_width(&db, session_id, doc_id.as_deref(), width, source)?;
            Ok(Value::Null)
        }
        Command::ListVersions { doc_id } => {
            let db = w.db()?;
            let Some(id) = resolve_doc_id(&db, w, session_id, doc_id.as_deref())? else {
                return Ok(json!([]));
            };
            Ok(json!(store::committed_versions_in(&db, &id)?))
        }
        Command::ListVersionHistory { doc_id } => {
            let db = w.db()?;
            let Some(id) = resolve_doc_id(&db, w, session_id, doc_id.as_deref())? else {
                return Ok(json!([]));
            };
            store::version_history_in(&db, &id)
        }
        Command::CompareVersions { from, to, doc_id } => {
            let db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            crate::review_queue::compare_versions(&db, &id, from, to)
        }
        Command::ListChanges { doc_id } => {
            let db = w.db()?;
            let Some(id) = resolve_doc_id(&db, w, session_id, doc_id.as_deref())? else {
                return Ok(json!({"head": null, "changes": []}));
            };
            crate::review_queue::list_doc(&db, &id)
        }
        Command::CommitChanges {
            head,
            operation,
            picks,
            revision_note,
            doc_id,
        } => {
            let mut db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            Ok(json!(crate::review_queue::commit_doc(
                &mut db,
                &id,
                head,
                &operation,
                picks,
                revision_note.as_deref()
            )?))
        }
        Command::CommitDiagramEdit {
            base,
            operation,
            body,
            draft,
            doc_id,
        } => {
            let mut db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            Ok(json!(store::commit_diagram_edit(
                &mut db, &id, base, &operation, body, draft,
            )?))
        }
        Command::ReadVersion { version, doc_id } => {
            let db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            store::committed_version_in(&db, &id, version)
        }
        Command::ReadCopyVersion { version, doc_id } => {
            let db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            let mut revision = store::revision_for_copy_in(&db, &id, version)?;
            if revision["artifact_id"] == "document" {
                if let Some(body) = revision["fields"]["body"].as_str() {
                    let doc_path = repo_markdown::bound_path(&db, &id)?;
                    revision["code_evidence"] = code_evidence::resolve_for_copy(
                        &db,
                        w.evidence_repo()?,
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
            doc_id,
        } => {
            let db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            store::resolve_comment_in(&db, &id, &comment_id, version)?;
            Ok(Value::Null)
        }
        Command::ReopenComment {
            comment_id,
            resolved_version,
            doc_id,
        } => {
            let mut db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            store::reopen_comment_in(&mut db, &id, &comment_id, resolved_version)?;
            Ok(Value::Null)
        }
        Command::PostCommentReply {
            doc_id,
            comment_id,
            operation_id,
            reply,
        } => {
            w.folder()?;
            ensure!(!doc_id.is_empty(), "Supply the document ID.");
            let mut db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, Some(&doc_id))?
                .context("No active document.")?;
            store::post_human_comment_reply(&mut db, &id, &comment_id, &operation_id, &reply)
        }
        Command::Suggest {
            base,
            op,
            edits,
            replaces,
            draft,
            doc_id,
        } => {
            let mut db = w.db()?;
            let repo_path = w
                .repo
                .as_deref()
                .and_then(|p| p.to_str())
                .unwrap_or("")
                .to_owned();
            let id = match resolve_doc_id(&db, w, session_id, doc_id.as_deref())? {
                Some(id) => id,
                None if base == 0 => {
                    let id = session_store::new_id(&db)?;
                    session_store::set_active_doc(&db, session_id, &id)?;
                    id
                }
                None => return Err(anyhow!("No active document.")),
            };
            if let Some(previous) = replaces {
                store::replace_suggestion_in(&mut db, &id, &op, base, edits, previous)
            } else if let Some(draft) = draft {
                let (draft, fields) =
                    store::edit_draft_in(&db, &id, "You", &op, base, Some(draft))?
                        .ok_or_else(|| anyhow!("The draft is unavailable."))?;
                store::propose_draft_in(
                    &mut db,
                    &id,
                    "You",
                    &op,
                    base,
                    draft,
                    fields,
                    edits,
                    Vec::new(),
                )
            } else {
                store::propose_in(&mut db, &id, &repo_path, "You", &op, base, edits)
            }
        }
        Command::Dismiss { id, doc_id } => {
            let db = w.db()?;
            let doc = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            store::dismiss_in(&db, &doc, id)?;
            Ok(Value::Null)
        }
        Command::Apply { head, ids, doc_id } => {
            let mut db = w.db()?;
            let id = resolve_doc_id(&db, w, session_id, doc_id.as_deref())?
                .context("No active document.")?;
            Ok(json!(store::apply_in(&mut db, &id, head, &ids)?))
        }
        Command::TraceUi {
            run_id,
            event,
            detail,
        } => {
            if !crate::session_management::is_deleted(&folders(root)?, session_id)? {
                trace::Trace::new(root, session_id, run_id.as_deref())?.record(&event, detail)?;
            }
            Ok(Value::Null)
        }
    }
}

#[cfg(test)]
mod repo_markdown_tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn provider_discovery_prefers_explicit_executables_then_user_installations() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let home = fixture.path();
        let make = |rel: &str, mode| -> Result<PathBuf> {
            let path = home.join(rel);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(&path, "#!/bin/sh\nexit 0\n")?;
            fs::set_permissions(&path, fs::Permissions::from_mode(mode))?;
            Ok(path)
        };
        let explicit = make("explicit/codex", 0o600)?;
        fs::create_dir(home.join("explicit/claude"))?;
        let old_nvm = make(".nvm/versions/node/v9.12.1/bin/codex", 0o700)?;
        let new_nvm = make(".nvm/versions/node/v22.0.1/bin/codex", 0o700)?;
        make(".nvm/versions/node/v23.0.1/bin/codex", 0o600)?;
        let global = make(".npm-global/bin/codex", 0o700)?;
        let volta = make(".volta/bin/claude", 0o700)?;
        let local = make(".claude/local/claude", 0o700)?;
        let path = std::env::join_paths([Path::new("relative"), &home.join("explicit")])?;
        let (explicit_dirs, fallback) = provider_dirs(&path, |key| {
            (key == "HOME").then(|| home.as_os_str().to_owned())
        });
        assert_eq!(explicit_dirs, [home.join("explicit")]);
        let candidate = |kind| find_provider(kind, explicit_dirs.iter().chain(&fallback).cloned());
        assert_eq!(candidate(ProviderKind::Codex), Some(new_nvm.clone()));
        fs::remove_file(new_nvm)?;
        assert_eq!(candidate(ProviderKind::Codex), Some(old_nvm.clone()));
        fs::remove_file(old_nvm)?;
        assert_eq!(candidate(ProviderKind::Codex), Some(global));
        fs::set_permissions(&explicit, fs::Permissions::from_mode(0o700))?;
        assert_eq!(candidate(ProviderKind::Codex), Some(explicit));
        assert_eq!(candidate(ProviderKind::Claude), Some(local.clone()));
        fs::remove_file(local)?;
        assert_eq!(candidate(ProviderKind::Claude), Some(volta));
        Ok(())
    }

    #[test]
    fn legacy_per_session_and_shared_dbs_migrate_cleanly_into_unified_wal_store() -> Result<()> {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let temporary = std::env::temp_dir().join(format!("workspace-legacy-markdown-{nonce}"));
        fs::create_dir(&temporary)?;
        let result = (|| {
            let root = temporary.join("app-data");
            let repo = temporary.join("repo");
            fs::create_dir_all(&root)?;
            fs::create_dir_all(repo.join("docs"))?;
            fs::write(repo.join("docs/design.md"), "# Design\n\nDisk text.\n")?;
            fs::write(repo.join("docs/other.md"), "# Other\n\nOther text.\n")?;
            let repo = repo.canonicalize()?;
            let repo_text = repo.to_str().unwrap();

            // Construct legacy session-folders.sqlite + shared <hash>.sqlite with a dismissed draft.
            let first_id = "a0000000-0000-4000-8000-000000000000";
            let second_id = "b0000000-0000-4000-8000-000000000000";
            let legacy_sessions = rusqlite::Connection::open(root.join("session-folders.sqlite"))?;
            legacy_sessions.execute_batch(
                "CREATE TABLE chats(session TEXT PRIMARY KEY, data TEXT NOT NULL);
                 CREATE TABLE bindings(session TEXT PRIMARY KEY, folder TEXT NOT NULL);",
            )?;
            for id in [first_id, second_id] {
                legacy_sessions.execute("INSERT INTO bindings VALUES (?,?)", [id, repo_text])?;
            }
            drop(legacy_sessions);

            let legacy = root.join(format!("{:x}.sqlite", Sha256::digest(repo_text.as_bytes())));
            let legacy_art = rusqlite::Connection::open(&legacy)?;
            legacy_art.execute_batch(
                "CREATE TABLE versions(id INTEGER PRIMARY KEY, doc TEXT NOT NULL);
                 CREATE TABLE proposals(id INTEGER PRIMARY KEY, author TEXT, op TEXT, base INTEGER, edits TEXT, committed INTEGER, UNIQUE(author,op));
                 CREATE TABLE dismissed(proposal_id INTEGER PRIMARY KEY);
                 INSERT INTO versions(id, doc) VALUES (1, '{\"title\":\"\",\"body\":\"\"}');
                 INSERT INTO proposals(id, author, op, base, edits, committed) VALUES (1, 'codex', 'discarded', 1, '[{\"target\":\"title\",\"value\":\"Old\"},{\"target\":\"body\",\"value\":\"Old text.\"}]', NULL);
                 INSERT INTO dismissed(proposal_id) VALUES (1);",
            )?;
            drop(legacy_art);

            let mut first = Workspace::default();
            let mut second = Workspace::default();
            let binding = bind_folder(&mut first, &root, first_id, &repo, None)?;
            let second_binding = bind_folder(&mut second, &root, second_id, &repo, None)?;
            assert_eq!(
                first.db.as_deref(),
                Some(session_store::db_path(&root).as_path())
            );
            assert_eq!(
                second.db.as_deref(),
                Some(session_store::db_path(&root).as_path())
            );

            let opened = open_repository_document(
                &root,
                &mut first,
                first_id,
                "docs/design.md",
                "codex",
                &binding,
            )?;
            let doc_id = opened["docId"].as_str().unwrap().to_owned();
            assert_eq!(
                store::snapshot_doc(&first.db()?, &doc_id, false)?["fields"]["title"],
                "Design"
            );
            // Second chat has not opened a document yet.
            assert!(session_store::active_doc_id(&folders(&root)?, second_id)?.is_none());
            assert_eq!(saved_chats(&root)?[0]["started"], false);
            assert!(bind_folder(&mut first, &root, first_id, &temporary, None).is_err());

            // Second chat (with a different harness!) opens the SAME repo doc -> shares the exact doc_id!
            let shared = open_repository_document(
                &root,
                &mut second,
                second_id,
                "docs/design.md",
                "claude",
                &second_binding,
            )?;
            assert_eq!(shared["docId"], doc_id);
            assert_eq!(shared["existing"], true);

            // First chat can open a SECOND repo doc in the same repo without failing!
            let other = open_repository_document(
                &root,
                &mut first,
                first_id,
                "docs/other.md",
                "codex",
                &binding,
            )?;
            assert_ne!(other["docId"], doc_id);
            assert_eq!(other["title"], "Other");

            // First chat can switch back to the first document.
            let back = open_workspace_document(&root, &mut first, first_id, &doc_id, None)?;
            assert_eq!(back["docId"], doc_id);
            Ok(())
        })();
        fs::remove_dir_all(&temporary)?;
        result
    }
}

#[cfg(test)]
#[path = "session_tests.rs"]
mod tests;
