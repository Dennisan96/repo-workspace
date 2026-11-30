// A host-level scheduler. SQLite arbitrates ownership independently of UI sessions
// and keeps the last observed source state across process restarts.
use crate::{
    code_evidence::{audit, EvidenceRepo},
    session_store::{self, FolderBinding},
    store, workspace,
};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const SCAN_INTERVAL: Duration = Duration::from_secs(2);
const HEARTBEAT: Duration = Duration::from_secs(1);
const POLL_INTERVAL: Duration = Duration::from_millis(200);
const WORKER_TIMEOUT: Duration = Duration::from_secs(180);
const SCAN_BATCH: usize = 8;
const MAX_PENDING: usize = 64;
const QUIET_MS: i64 = 900;
const LEASE_MS: i64 = 15_000;
const MAX_ATTEMPTS: i64 = 3;

static WORKER_ENABLED: AtomicBool = AtomicBool::new(false);

#[allow(dead_code)] // Called from the worker integration.
pub fn enable_worker() {
    WORKER_ENABLED.store(true, Ordering::Release);
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Automatic,
    Manual,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub data_root: PathBuf,
    pub session_id: String,
    pub binding: FolderBinding,
    pub doc_id: String,
    pub base_version: i64,
    pub source_fingerprint: String,
    pub job_token: String,
}

fn ensure_schema(db: &Connection) -> Result<()> {
    let installed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='citation_upkeep_progress')",
        [],
        |row| row.get(0),
    )?;
    if installed {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS citation_upkeep_settings(
            folder TEXT NOT NULL,
            identity TEXT NOT NULL,
            PRIMARY KEY(folder, identity)
         );
         CREATE TABLE IF NOT EXISTS citation_upkeep_jobs(
            folder TEXT NOT NULL,
            identity TEXT NOT NULL,
            doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            session_id TEXT NOT NULL,
            base_version INTEGER NOT NULL,
            fingerprint TEXT NOT NULL,
            done INTEGER NOT NULL,
            ready_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            token TEXT,
            lease_until INTEGER,
            PRIMARY KEY(folder, identity, doc_id)
         );
         CREATE INDEX IF NOT EXISTS idx_citation_upkeep_pending
            ON citation_upkeep_jobs(ready_at) WHERE done=0;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_citation_upkeep_token ON citation_upkeep_jobs(token) WHERE token IS NOT NULL;
         CREATE TABLE IF NOT EXISTS citation_upkeep_progress(
            folder TEXT NOT NULL,
            identity TEXT NOT NULL,
            doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            base_version INTEGER NOT NULL,
            fingerprint TEXT NOT NULL,
            outcomes TEXT NOT NULL,
            PRIMARY KEY(folder, identity, doc_id)
         );
         CREATE INDEX IF NOT EXISTS idx_citation_upkeep_bindings_folder ON bindings(folder);",
    )?;
    tx.commit()?;
    Ok(())
}

fn mode(db: &Connection, binding: &FolderBinding) -> Result<Mode> {
    // Only Manual needs a row. A newly bound checkout defaults to Automatic.
    let manual: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM citation_upkeep_settings WHERE folder=? AND identity=?)",
        params![binding.folder, binding.identity],
        |row| row.get(0),
    )?;
    Ok(if manual {
        Mode::Manual
    } else {
        Mode::Automatic
    })
}

fn binding(db: &Connection, session: &str) -> Result<Option<FolderBinding>> {
    Ok(db
        .query_row(
            "SELECT b.folder, f.identity FROM bindings b JOIN folder_identities f USING(session)
             LEFT JOIN session_management sm USING(session)
             WHERE b.session=? AND sm.deleted_at IS NULL",
            [session],
            |row| {
                Ok(FolderBinding {
                    folder: row.get(0)?,
                    identity: row.get(1)?,
                })
            },
        )
        .optional()?)
}

pub fn workspace_mode(
    root: &Path,
    session: &str,
    expected: Option<&FolderBinding>,
    setting: Option<Mode>,
) -> Result<Mode> {
    workspace::ensure_id(session)?;
    let mut db = session_store::open(root)?;
    ensure_schema(&db)?;
    let behavior = if setting.is_some() {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let tx = db.transaction_with_behavior(behavior)?;
    if let Some(expected) = expected {
        session_store::require_binding(&tx, session, expected)?;
    }
    let binding = binding(&tx, session)?.context("Choose a folder first.")?;
    workspace::require_folder(Path::new(&binding.folder), &binding.identity)?;
    let Some(setting) = setting else {
        return mode(&tx, &binding);
    };
    let key = params![binding.folder, binding.identity];
    match setting {
        Mode::Automatic => {
            tx.execute(
                "DELETE FROM citation_upkeep_settings WHERE folder=? AND identity=?",
                key,
            )?;
        }
        Mode::Manual => {
            tx.execute(
                "INSERT OR IGNORE INTO citation_upkeep_settings(folder,identity) VALUES (?,?)",
                key,
            )?;
            // Invalidate outstanding tokens even if the workspace is immediately
            // switched back to Automatic.
            tx.execute(
                "DELETE FROM citation_upkeep_jobs WHERE folder=? AND identity=? AND done=0",
                key,
            )?;
        }
    }
    tx.commit()?;
    Ok(setting)
}

struct RevisionSource {
    version: i64,
    file_path: Option<String>,
    body: String,
}

fn revision_source(
    db: &Connection,
    doc_id: &str,
    binding: &FolderBinding,
) -> Result<Option<RevisionSource>> {
    let Some((file_path, head)) = db
        .query_row(
            "SELECT file_path, (SELECT max(version) FROM doc_versions WHERE doc_id=d.id)
             FROM documents d WHERE id=? AND repo_path=?",
            params![doc_id, binding.folder],
            |row| Ok((row.get(0)?, row.get::<_, Option<i64>>(1)?)),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let Some(version) = head else { return Ok(None) };
    // The working head can also be an uncommitted template. Do no upkeep until
    // the head is a committed version.
    let Ok((_, fields)) = store::read_committed_revision(db, doc_id, Some(version)) else {
        return Ok(None);
    };
    Ok(fields["body"].as_str().map(|body| RevisionSource {
        version,
        file_path,
        body: body.to_owned(),
    }))
}

fn repo(binding: &FolderBinding) -> EvidenceRepo<'_> {
    EvidenceRepo {
        path: Path::new(&binding.folder),
        identity: Some(&binding.identity),
    }
}

fn fingerprint(
    db: &Connection,
    binding: &FolderBinding,
    source: &RevisionSource,
) -> Result<Option<String>> {
    audit::source_fingerprint(db, repo(binding), source.file_path.as_deref(), &source.body)
}

fn valid_scope(db: &Connection, job: &Job) -> Result<bool> {
    Ok(binding(db, &job.session_id)?.as_ref() == Some(&job.binding)
        && mode(db, &job.binding)? == Mode::Automatic
        && workspace::require_folder(Path::new(&job.binding.folder), &job.binding.identity).is_ok())
}

fn current_lease(db: &Connection, job: &Job) -> Result<bool> {
    let valid: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM citation_upkeep_jobs
         WHERE folder=? AND identity=? AND doc_id=? AND session_id=? AND base_version=?
              AND fingerprint=? AND token=? AND done=0 AND lease_until>?)",
        params![
            job.binding.folder,
            job.binding.identity,
            job.doc_id,
            job.session_id,
            job.base_version,
            job.source_fingerprint,
            job.job_token,
            store::now_ms(),
        ],
        |row| row.get(0),
    )?;
    Ok(valid && valid_scope(db, job)?)
}

pub fn progress(db: &Connection, job: &Job) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT outcomes FROM citation_upkeep_progress
             WHERE folder=? AND identity=? AND doc_id=? AND base_version=? AND fingerprint=?",
            params![
                job.binding.folder,
                job.binding.identity,
                job.doc_id,
                job.base_version,
                job.source_fingerprint
            ],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn checkpoint(job: &Job, outcomes: &str, deferred: bool) -> Result<bool> {
    let mut db = session_store::open(&job.data_root)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !verify_source(&tx, job)? {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO citation_upkeep_progress(folder,identity,doc_id,base_version,fingerprint,outcomes)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(folder,identity,doc_id) DO UPDATE SET base_version=excluded.base_version,
            fingerprint=excluded.fingerprint, outcomes=excluded.outcomes",
        params![job.binding.folder, job.binding.identity, job.doc_id, job.base_version,
            job.source_fingerprint, outcomes],
    )?;
    if deferred {
        tx.execute(
            "UPDATE citation_upkeep_jobs SET attempts=0, token=NULL, lease_until=NULL, ready_at=?
             WHERE token=?",
            params![store::now_ms() + QUIET_MS, job.job_token],
        )?;
    } else {
        // Count an interrupted lease as a failure, but give the remaining work
        // a fresh retry budget after a decision has been saved.
        tx.execute(
            "UPDATE citation_upkeep_jobs SET attempts=1 WHERE token=? AND attempts>1",
            [&job.job_token],
        )?;
    }
    tx.commit()?;
    Ok(true)
}

#[allow(dead_code)] // Called by the separate worker executable mode.
pub fn publish<T>(
    job: &Job,
    write: impl FnOnce(&Transaction<'_>) -> Result<T>,
) -> Result<Option<T>> {
    ensure!(
        job.data_root.canonicalize()? == job.data_root,
        "The workspace data root changed."
    );
    let mut db = session_store::open(&job.data_root)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !current_lease(&tx, job)? {
        return Ok(None);
    }
    let Some(base) = revision_source(&tx, &job.doc_id, &job.binding)? else {
        return Ok(None);
    };
    if base.version != job.base_version
        || fingerprint(&tx, &job.binding, &base)?.as_ref() != Some(&job.source_fingerprint)
    {
        return Ok(None);
    }

    let result = write(&tx)?;
    let Some(head) = revision_source(&tx, &job.doc_id, &job.binding)? else {
        return Ok(None);
    };
    let source = if head.version == base.version {
        job.source_fingerprint.clone()
    } else {
        fingerprint(&tx, &job.binding, &head)?.unwrap_or_default()
    };
    // Check the original scope again after worker-side validation and writes.
    // If a cited file changed during the callback, roll the whole transaction back.
    if fingerprint(&tx, &job.binding, &base)?.as_ref() != Some(&job.source_fingerprint)
        || !current_lease(&tx, job)?
    {
        return Ok(None);
    }
    tx.execute(
        "UPDATE citation_upkeep_jobs SET base_version=?, fingerprint=?, done=1, token=NULL,
            lease_until=NULL WHERE token=?",
        params![head.version, source, job.job_token],
    )?;
    tx.execute(
        "DELETE FROM citation_upkeep_progress WHERE folder=? AND identity=? AND doc_id=?",
        params![job.binding.folder, job.binding.identity, job.doc_id],
    )?;
    tx.commit()?;
    Ok(Some(result))
}

struct Candidate {
    doc_id: String,
    session_id: String,
    binding: FolderBinding,
}

fn scan_batch(db: &mut Connection, cursor: &mut String) -> Result<()> {
    // Use a rotating cursor so older documents get attention even during bursts.
    let documents = {
        let mut stmt = db.prepare(
            "SELECT id, repo_path FROM documents d
             WHERE id>? AND EXISTS(SELECT 1 FROM bindings WHERE folder=d.repo_path)
             ORDER BY id LIMIT ?",
        )?;
        let rows = stmt.query_map(params![cursor.as_str(), SCAN_BATCH], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if let Some((doc_id, _)) = documents.last() {
        *cursor = doc_id.clone();
    }
    if documents.len() < SCAN_BATCH {
        cursor.clear();
    }
    discard_obsolete_jobs(db)?;
    for (doc_id, folder) in documents {
        // A malformed or unavailable source should not stop other documents.
        if let Err(error) = scan_document(db, &doc_id, folder) {
            eprintln!("Citation upkeep could not scan {doc_id}: {error}");
        }
    }
    Ok(())
}

fn scan_document(db: &mut Connection, doc_id: &str, folder: String) -> Result<()> {
    let identity = workspace::folder_identity(Path::new(&folder)).ok();
    let obsolete: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM citation_upkeep_jobs
         WHERE doc_id=? AND folder=? AND identity IS NOT ? AND done=0)",
        params![doc_id, folder, identity],
        |row| row.get(0),
    )?;
    if obsolete {
        db.execute(
            "DELETE FROM citation_upkeep_jobs
             WHERE doc_id=? AND folder=? AND identity IS NOT ? AND done=0",
            params![doc_id, folder, identity],
        )?;
    }
    let Some(identity) = identity else {
        return Ok(());
    };
    let scope = FolderBinding { folder, identity };
    if mode(db, &scope)? == Mode::Manual {
        return Ok(());
    }
    // A previous binding can still point to the same path after the checkout
    // directory was replaced. Only consider sessions with the live identity.
    let session_id = db
        .query_row(
            "SELECT b.session FROM bindings b JOIN folder_identities f USING(session)
         LEFT JOIN session_management sm USING(session)
         LEFT JOIN session_documents sd ON sd.session_id=b.session AND sd.doc_id=?
         WHERE b.folder=? AND f.identity=? AND sm.deleted_at IS NULL
         ORDER BY sd.last_opened_at DESC NULLS LAST, b.session LIMIT 1",
            params![doc_id, scope.folder, scope.identity],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(session_id) = session_id {
        observe(
            db,
            &Candidate {
                doc_id: doc_id.to_owned(),
                session_id,
                binding: scope,
            },
        )?;
    }
    Ok(())
}

fn discard_obsolete_jobs(db: &Connection) -> Result<()> {
    db.execute(
        "DELETE FROM citation_upkeep_jobs AS j WHERE done=0 AND (
            NOT EXISTS (SELECT 1 FROM bindings b JOIN folder_identities f USING(session)
                        LEFT JOIN session_management sm USING(session)
                        WHERE b.session=j.session_id AND b.folder=j.folder AND f.identity=j.identity
                             AND sm.deleted_at IS NULL)
            OR NOT EXISTS (SELECT 1 FROM documents d WHERE d.id=j.doc_id AND d.repo_path=j.folder)
            OR base_version IS NOT (SELECT max(version) FROM doc_versions WHERE doc_id=j.doc_id)
         )",
        [],
    )?;
    Ok(())
}

fn observed_state(db: &Connection, candidate: &Candidate) -> Result<Option<(i64, String)>> {
    Ok(db
        .query_row(
            "SELECT base_version,fingerprint FROM citation_upkeep_jobs
             WHERE folder=? AND identity=? AND doc_id=?",
            params![
                candidate.binding.folder,
                candidate.binding.identity,
                candidate.doc_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

fn observe(db: &mut Connection, candidate: &Candidate) -> Result<()> {
    let Candidate {
        doc_id,
        session_id,
        binding: scope,
    } = candidate;
    let read = db.transaction()?;
    let Some(source) = revision_source(&read, doc_id, scope)? else {
        return Ok(());
    };
    if workspace::require_folder(Path::new(&scope.folder), &scope.identity).is_err() {
        return Ok(());
    }
    let before = observed_state(&read, candidate)?;
    let Some(hash) = fingerprint(&read, scope, &source)? else {
        return Ok(());
    };
    let observed = (source.version, hash);
    if before.as_ref() == Some(&observed) {
        return Ok(());
    }
    let checked = audit::check(&read, repo(scope), doc_id, Some(source.version), None)?;
    if fingerprint(&read, scope, &source)?.as_ref() != Some(&observed.1) {
        return Ok(());
    }
    let drifted = checked["citations"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|row| row["status"] != "current"));
    read.commit()?;

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if mode(&tx, scope)? != Mode::Automatic
        || binding(&tx, session_id)?.as_ref() != Some(scope)
        || observed_state(&tx, candidate)? != before
        || revision_source(&tx, doc_id, scope)?.map(|source| source.version) != Some(observed.0)
    {
        return Ok(());
    }
    let pending: usize = tx.query_row(
        "SELECT count(*) FROM citation_upkeep_jobs WHERE done=0",
        [],
        |row| row.get(0),
    )?;
    let replacing_pending: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM citation_upkeep_jobs WHERE folder=? AND identity=? AND doc_id=? AND done=0)",
        params![scope.folder, scope.identity, doc_id],
        |row| row.get(0),
    )?;
    if !drifted || pending < MAX_PENDING || replacing_pending {
        tx.execute(
            "DELETE FROM citation_upkeep_progress WHERE doc_id=? AND
             (folder!=? OR identity!=? OR base_version!=? OR fingerprint!=? OR ?)",
            params![
                doc_id,
                scope.folder,
                scope.identity,
                observed.0,
                observed.1,
                !drifted
            ],
        )?;
        tx.execute(
            "INSERT INTO citation_upkeep_jobs(folder,identity,doc_id,session_id,base_version,fingerprint,done,ready_at)
             VALUES (?,?,?,?,?,?,?,?)
             ON CONFLICT(folder,identity,doc_id) DO UPDATE SET session_id=excluded.session_id,
                base_version=excluded.base_version, fingerprint=excluded.fingerprint,
                done=excluded.done, ready_at=excluded.ready_at, attempts=0, token=NULL, lease_until=NULL",
            params![scope.folder, scope.identity, doc_id, session_id, observed.0, observed.1, !drifted,
                store::now_ms() + QUIET_MS],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn claim(db: &mut Connection, data_root: &Path) -> Result<Option<Job>> {
    let now = store::now_ms();
    // An idle scheduler should not take a write lock on every poll.
    let due: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM citation_upkeep_jobs WHERE done=0 AND ready_at<=?1)
           AND NOT EXISTS(SELECT 1 FROM citation_upkeep_jobs WHERE token IS NOT NULL AND lease_until>?1)",
        [now],
        |row| row.get(0),
    )?;
    if !due {
        return Ok(None);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE citation_upkeep_jobs SET token=NULL, lease_until=NULL, done=(attempts>=?),
             ready_at=? + (5000 << (2 * (attempts-1)))
         WHERE done=0 AND lease_until<=?",
        params![MAX_ATTEMPTS, now, now],
    )?;
    let queue_item = tx
        .query_row(
            "SELECT folder,identity,doc_id,session_id,base_version,fingerprint
             FROM citation_upkeep_jobs
             WHERE done=0 AND token IS NULL AND ready_at<=?
               AND NOT EXISTS (SELECT 1 FROM citation_upkeep_jobs WHERE done=0 AND token IS NOT NULL)
             ORDER BY ready_at, doc_id LIMIT 1",
            [now],
            |row| {
                Ok((
                    FolderBinding { folder: row.get(0)?, identity: row.get(1)? },
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let Some((binding, doc_id, session_id, base_version, source_fingerprint)) = queue_item else {
        tx.commit()?;
        return Ok(None);
    };
    let job = Job {
        data_root: data_root.to_owned(),
        session_id,
        binding,
        doc_id,
        base_version,
        source_fingerprint,
        job_token: session_store::new_id(&tx)?,
    };
    tx.execute(
        "UPDATE citation_upkeep_jobs SET attempts=attempts+1, token=?, lease_until=?
         WHERE folder=? AND identity=? AND doc_id=?",
        params![
            job.job_token,
            now + LEASE_MS,
            job.binding.folder,
            job.binding.identity,
            job.doc_id
        ],
    )?;
    tx.commit()?;
    Ok(Some(job))
}

fn renew(db: &Connection, job: &Job) -> Result<bool> {
    if !verify_source(db, job)? {
        return Ok(false);
    }
    let now = store::now_ms();
    Ok(db.execute(
        "UPDATE citation_upkeep_jobs SET lease_until=? WHERE token=? AND lease_until>?",
        params![now + LEASE_MS, job.job_token, now],
    )? == 1)
}

fn release(db: &Connection, job: &Job) -> Result<()> {
    db.execute(
        "UPDATE citation_upkeep_jobs SET token=NULL, lease_until=NULL, done=(attempts>=?),
            ready_at=? + (5000 << (2 * (attempts-1)))
         WHERE token=?",
        params![MAX_ATTEMPTS, store::now_ms(), job.job_token],
    )?;
    Ok(())
}

fn verify_source(db: &Connection, job: &Job) -> Result<bool> {
    if !current_lease(db, job)? {
        return Ok(false);
    }
    let Some(source) = revision_source(db, &job.doc_id, &job.binding)? else {
        return Ok(false);
    };
    Ok(source.version == job.base_version
        && fingerprint(db, &job.binding, &source)?.as_ref() == Some(&job.source_fingerprint))
}

struct Running {
    child: Child,
    job: Job,
    deadline: Instant,
    heartbeat: Instant,
    exited: bool,
}

impl Running {
    fn spawn(job: Job) -> Result<Self> {
        let mut process = Self {
            child: Command::new(std::env::current_exe()?)
                .arg("--citation-upkeep-worker")
                .process_group(0)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()?,
            job,
            deadline: Instant::now() + WORKER_TIMEOUT,
            heartbeat: Instant::now() + HEARTBEAT,
            exited: false,
        };
        serde_json::to_writer(
            process.child.stdin.take().context("Missing worker input")?,
            &process.job,
        )?;
        Ok(process)
    }

    fn active(&mut self, db: &Connection) -> Result<bool> {
        if let Some(status) = self.child.try_wait()? {
            self.exited = true;
            if !status.success() {
                eprintln!("Citation upkeep worker stopped with {status}");
            }
            return Ok(false);
        }
        let now = Instant::now();
        if now >= self.deadline {
            return Ok(false);
        }
        if now >= self.heartbeat {
            self.heartbeat = now + HEARTBEAT;
            return renew(db, &self.job);
        }
        Ok(true)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if !self.exited {
            // The worker owns this process group. Never signal a user harness.
            unsafe { libc::kill(-(self.child.id() as libc::pid_t), libc::SIGKILL) };
            let _ = self.child.wait();
        }
    }
}

pub struct Scheduler {
    stop: Sender<()>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Scheduler {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub fn start(root: &Path) -> Result<Scheduler> {
    let (stop, stopped) = mpsc::channel();
    let root = root.to_owned();
    let thread = thread::Builder::new()
        .name("citation-upkeep".into())
        .spawn(move || {
            let mut cursor = String::new();
            let mut last_scan = None;
            let mut running: Option<Running> = None;
            let mut connection = None;
            loop {
                let mut step = || -> Result<()> {
                    if connection.is_none() {
                        let db = session_store::open(&root)?;
                        ensure_schema(&db)?;
                        connection = Some((root.canonicalize()?, db));
                    }
                    let (root, db) = connection.as_mut().unwrap();
                    if let Some(worker) = &mut running {
                        if !worker.active(db)? {
                            let job = worker.job.clone();
                            drop(running.take());
                            release(db, &job)?;
                        }
                    }
                    let now = Instant::now();
                    if last_scan.is_none_or(|previous| now - previous >= SCAN_INTERVAL) {
                        last_scan = Some(now);
                        scan_batch(db, &mut cursor)?;
                    }
                    if running.is_none() && WORKER_ENABLED.load(Ordering::Acquire) {
                        if let Some(job) = claim(db, root)? {
                            match verify_source(db, &job).and_then(|valid| {
                                valid.then(|| Running::spawn(job.clone())).transpose()
                            }) {
                                Ok(Some(worker)) => running = Some(worker),
                                Ok(None) => release(db, &job)?,
                                Err(error) => {
                                    release(db, &job)?;
                                    return Err(error);
                                }
                            }
                        }
                    }
                    Ok(())
                };
                let delay = match step() {
                    Ok(()) => POLL_INTERVAL,
                    Err(error) => {
                        eprintln!("Citation upkeep scheduler: {error}");
                        SCAN_INTERVAL
                    }
                };
                if !matches!(stopped.recv_timeout(delay), Err(RecvTimeoutError::Timeout)) {
                    if let Some(worker) = running.take() {
                        let job = worker.job.clone();
                        drop(worker);
                        if let Some((_, db)) = &connection {
                            let _ = release(db, &job);
                        }
                    }
                    break;
                }
            }
        })?;
    Ok(Scheduler {
        stop,
        thread: Some(thread),
    })
}

#[cfg(test)]
mod tests;
