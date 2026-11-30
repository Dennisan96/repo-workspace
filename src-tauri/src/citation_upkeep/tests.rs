use super::*;
use serde_json::json;
use std::{
    fs,
    sync::{Arc, Barrier},
};
use tempfile::TempDir;

const FIRST: &str = "00000000-0000-4000-a000-000000000001";
const SECOND: &str = "00000000-0000-4000-a000-000000000002";
const OTHER: &str = "00000000-0000-4000-a000-000000000003";
const DOC: &str = "doc";
const ORIGINAL: &str = "const limit = 3;\n";

struct Fixture {
    _dir: TempDir,
    root: PathBuf,
    repo: PathBuf,
    db: Connection,
    body: String,
}

fn git(repo: &Path, args: &[&str]) -> Result<String> {
    let result = Command::new("git")
        .args([
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .current_dir(repo)
        .output()?;
    ensure!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    Ok(String::from_utf8(result.stdout)?.trim().to_owned())
}

impl Fixture {
    fn new() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let repo = dir.path().canonicalize()?.join("repository");
        let root = dir.path().canonicalize()?.join("data");
        fs::create_dir(&repo)?;
        fs::write(repo.join("retry.rs"), ORIGINAL)?;
        git(&repo, &["init", "-q", "-b", "main"])?;
        git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/example/delivery.git",
            ],
        )?;
        git(&repo, &["add", "retry.rs"])?;
        git(
            &repo,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-qm",
                "Add worker",
            ],
        )?;
        let head = git(&repo, &["rev-parse", "HEAD"])?;
        let body = format!("Retry three times. [Evidence](https://github.com/example/delivery/blob/{head}/retry.rs#L1)");
        let db = session_store::open(&root)?;
        ensure_schema(&db)?;
        let fixture = Self {
            _dir: dir,
            root,
            repo,
            db,
            body,
        };
        fixture.bind(FIRST, &fixture.repo)?;
        fixture.add_document(DOC, 1, &fixture.body)?;
        Ok(fixture)
    }

    fn bind(&self, session: &str, folder: &Path) -> Result<()> {
        let identity = workspace::folder_identity(folder)?;
        self.db.execute(
            "INSERT OR REPLACE INTO bindings VALUES (?,?)",
            params![session, folder.to_str()],
        )?;
        self.db.execute(
            "INSERT OR REPLACE INTO folder_identities VALUES (?,?)",
            params![session, identity],
        )?;
        Ok(())
    }

    fn add_document(&self, doc_id: &str, version: i64, body: &str) -> Result<()> {
        store::ensure_document(
            &self.db,
            doc_id,
            self.repo.to_str().unwrap(),
            "Retry design",
        )?;
        insert_version(&self.db, doc_id, version, body)
    }

    fn scan(&mut self) -> Result<()> {
        scan_batch(&mut self.db, &mut String::new())
    }

    fn write(&self, text: &str) -> Result<()> {
        Ok(fs::write(self.repo.join("retry.rs"), text)?)
    }

    fn pending(&self) -> Result<usize> {
        Ok(self.db.query_row(
            "SELECT count(*) FROM citation_upkeep_jobs WHERE done=0",
            [],
            |row| row.get(0),
        )?)
    }

    fn ready(&self) -> Result<()> {
        self.db
            .execute("UPDATE citation_upkeep_jobs SET ready_at=0", [])?;
        Ok(())
    }

    fn claim(&mut self) -> Result<Job> {
        self.ready()?;
        claim(&mut self.db, &self.root)?.context("Expected a pending job")
    }
}

fn insert_version(db: &Connection, doc_id: &str, version: i64, body: &str) -> Result<()> {
    db.execute(
        "INSERT INTO doc_versions(doc_id,version,doc,is_repo_revision) VALUES (?,?,?,1)",
        params![
            doc_id,
            version,
            json!({"title":"Retry design","body":body}).to_string()
        ],
    )?;
    Ok(())
}

#[test]
fn detects_dirty_cited_paths_and_checkout_switches_without_queueing_fresh_sources() -> Result<()> {
    let mut fixture = Fixture::new()?;
    fixture.scan()?;
    assert_eq!(fixture.pending()?, 0);
    fs::write(fixture.repo.join("unrelated.rs"), "A dirty unrelated file")?;
    fixture.scan()?;
    assert_eq!(fixture.pending()?, 0);

    fixture.write("const limit = 4;\n")?;
    fixture.scan()?;
    assert!(
        claim(&mut fixture.db, &fixture.root)?.is_none(),
        "Debounce before launch"
    );
    let first = fixture.claim()?;
    assert!(verify_source(&fixture.db, &first)?);
    fixture.write("const limit = 5;\n")?;
    assert!(!verify_source(&fixture.db, &first)?);
    fixture.scan()?;
    let second = fixture.claim()?;
    assert_ne!(first.source_fingerprint, second.source_fingerprint);
    assert!(publish::<()>(&first, |_| panic!("Superseded job"))?.is_none());

    // Ref changes are visible even when HEAD and working-tree bytes are equal.
    git(&fixture.repo, &["switch", "-qc", "another-branch"])?;
    assert!(!verify_source(&fixture.db, &second)?);
    fixture.scan()?;
    let switched = fixture.claim()?;
    assert_ne!(second.source_fingerprint, switched.source_fingerprint);
    fixture.write(ORIGINAL)?;
    fixture.scan()?;
    assert_eq!(fixture.pending()?, 0);
    assert!(publish::<()>(&switched, |_| panic!("The source is current"))?.is_none());
    assert_eq!(
        git(&fixture.repo, &["status", "--porcelain"])?,
        "?? unrelated.rs"
    );
    Ok(())
}

#[test]
fn manual_mode_persists_across_clients_and_invalidates_in_flight_work() -> Result<()> {
    let mut fixture = Fixture::new()?;
    fixture.bind(SECOND, &fixture.repo)?;
    let other = fixture.repo.with_file_name("other-repo");
    fs::create_dir(&other)?;
    fixture.bind(OTHER, &other)?;
    assert_eq!(
        workspace_mode(&fixture.root, FIRST, None, None)?,
        Mode::Automatic
    );
    fixture.write("const limit = 5;\n")?;
    fixture.scan()?;
    let in_flight = fixture.claim()?;
    assert_eq!(
        workspace_mode(&fixture.root, SECOND, None, Some(Mode::Manual))?,
        Mode::Manual
    );
    assert_eq!(
        workspace_mode(&fixture.root, FIRST, None, None)?,
        Mode::Manual
    );
    assert_eq!(
        workspace_mode(&fixture.root, OTHER, None, None)?,
        Mode::Automatic
    );
    assert!(!renew(&fixture.db, &in_flight)?);
    fixture.scan()?;
    assert_eq!(fixture.pending()?, 0);
    let checked = audit::check(&fixture.db, repo(&in_flight.binding), DOC, Some(1), None)?;
    assert_eq!(checked["citations"][0]["status"], "changed");

    assert_eq!(
        workspace_mode(&fixture.root, FIRST, None, Some(Mode::Automatic))?,
        Mode::Automatic
    );
    fixture.scan()?;
    let next = fixture.claim()?;
    assert_ne!(next.job_token, in_flight.job_token);
    assert!(publish::<()>(&in_flight, |_| panic!("Manual revoked this token"))?.is_none());

    fixture.add_document(DOC, 2, &fixture.body)?;
    assert!(publish::<()>(&next, |_| panic!("The user committed a newer head"))?.is_none());
    fixture.scan()?;
    let newest = fixture.claim()?;
    assert_eq!(newest.base_version, 2);
    let displayed = binding(&fixture.db, FIRST)?.unwrap();
    fixture.bind(FIRST, &other)?;
    for setting in [None, Some(Mode::Manual)] {
        let error = workspace_mode(&fixture.root, FIRST, Some(&displayed), setting).unwrap_err();
        assert_eq!(error.to_string(), session_store::CHANGED_FOLDER);
    }
    assert_eq!(
        workspace_mode(&fixture.root, OTHER, None, None)?,
        Mode::Automatic
    );
    assert!(publish::<()>(&newest, |_| panic!("The session changed folders"))?.is_none());
    Ok(())
}

#[test]
fn concurrent_hosts_share_one_lease_and_restart_recovers_with_bounded_backoff() -> Result<()> {
    let mut fixture = Fixture::new()?;
    fixture.bind(SECOND, &fixture.repo)?;
    fixture.write("const limit = 5;\n")?;
    fixture.scan()?;
    fixture.ready()?;
    let barrier = Arc::new(Barrier::new(2));
    let claimants: Vec<_> = (0..2)
        .map(|_| {
            let root = fixture.root.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut db = session_store::open(&root)?;
                barrier.wait();
                claim(&mut db, &root)
            })
        })
        .collect();
    let mut winners = Vec::new();
    for claimant in claimants {
        winners.extend(claimant.join().unwrap()?);
    }
    assert_eq!(winners.len(), 1);
    let first = winners.pop().unwrap();

    // Simulate a crashed host whose SQLite lease expired before a new host opened.
    fixture
        .db
        .execute("UPDATE citation_upkeep_jobs SET lease_until=0", [])?;
    fixture.db = session_store::open(&fixture.root)?;
    assert!(claim(&mut fixture.db, &fixture.root)?.is_none());
    let retry = fixture.claim()?;
    assert!(!renew(&fixture.db, &first)?);
    assert_ne!(retry.job_token, first.job_token);
    release(&fixture.db, &retry)?;
    assert!(claim(&mut fixture.db, &fixture.root)?.is_none());
    let last = fixture.claim()?;
    release(&fixture.db, &last)?;
    fixture.scan()?;
    assert_eq!(fixture.pending()?, 0);
    fixture.write("const limit = 6;\n")?;
    fixture.scan()?;
    assert_eq!(fixture.pending()?, 1);
    Ok(())
}

#[test]
fn bounded_scan_advances_through_bursts_and_fills_freed_slots() -> Result<()> {
    let mut fixture = Fixture::new()?;
    fixture.write("const limit = 5;\n")?;
    fixture.scan()?;
    for index in 0..MAX_PENDING - SCAN_BATCH {
        let queued = format!("seed-{index:03}");
        fixture.add_document(&queued, 1, &fixture.body)?;
        fixture.db.execute(
            "INSERT INTO citation_upkeep_jobs(folder,identity,doc_id,session_id,base_version,fingerprint,done,ready_at)
             SELECT folder,identity,?,session_id,base_version,fingerprint,done,ready_at
             FROM citation_upkeep_jobs WHERE doc_id=?",
            params![queued, DOC],
        )?;
    }
    for index in 1..SCAN_BATCH {
        fixture.add_document(&format!("doc-{index:03}"), 1, &fixture.body)?;
    }
    fixture.add_document("overflow", 1, &fixture.body)?;
    let mut cursor = String::new();
    scan_batch(&mut fixture.db, &mut cursor)?;
    assert_eq!(fixture.pending()?, MAX_PENDING);
    assert_eq!(cursor, "doc-007");
    scan_batch(&mut fixture.db, &mut cursor)?;
    assert_eq!(fixture.pending()?, MAX_PENDING);
    let job = fixture.claim()?;
    assert_eq!(publish(&job, |_| Ok(true))?, Some(true));
    cursor.clear();
    scan_batch(&mut fixture.db, &mut cursor)?;
    scan_batch(&mut fixture.db, &mut cursor)?;
    let overflow_queued: bool = fixture.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM citation_upkeep_jobs WHERE doc_id='overflow' AND done=0)",
        [],
        |row| row.get(0),
    )?;
    assert!(overflow_queued);
    assert_eq!(fixture.pending()?, MAX_PENDING);
    Ok(())
}

#[test]
fn publication_rolls_back_on_source_change_and_marks_the_new_head_complete() -> Result<()> {
    let mut fixture = Fixture::new()?;
    fixture.write("const limit = 4;\n")?;
    fixture.scan()?;
    let stale = fixture.claim()?;
    let published = publish(&stale, |tx| {
        insert_version(tx, DOC, 2, &fixture.body)?;
        fixture.write("const limit = 5;\n")
    })?;
    assert_eq!(published, None);
    assert_eq!(store::read_committed_revision(&fixture.db, DOC, None)?.0, 1);

    fixture.scan()?;
    let job = fixture.claim()?;
    assert_eq!(
        publish(&job, |tx| insert_version(tx, DOC, 2, &fixture.body))?,
        Some(())
    );
    // An unresolved sibling still drifts on the new head. The worker already
    // evaluated it for these bytes, so maintenance must not loop.
    fixture.scan()?;
    assert_eq!(fixture.pending()?, 0);
    fixture.write("const limit = 6;\n")?;
    fixture.scan()?;
    assert_eq!(fixture.claim()?.base_version, 2);
    Ok(())
}

#[test]
fn checkpoint_survives_manual_pause_but_is_discarded_for_stale_inputs() -> Result<()> {
    let mut fixture = Fixture::new()?;
    fixture.write("const limit = 4;\n")?;
    fixture.scan()?;
    let first = fixture.claim()?;
    assert!(checkpoint(&first, "first batch", true)?);
    assert!(!checkpoint(&first, "expired lease", false)?);
    assert_eq!(
        progress(&fixture.db, &first)?.as_deref(),
        Some("first batch")
    );

    workspace_mode(
        &fixture.root,
        FIRST,
        Some(&first.binding),
        Some(Mode::Manual),
    )?;
    assert_eq!(fixture.pending()?, 0);
    workspace_mode(
        &fixture.root,
        FIRST,
        Some(&first.binding),
        Some(Mode::Automatic),
    )?;
    fixture.scan()?;
    let resumed = fixture.claim()?;
    assert_eq!(
        progress(&fixture.db, &resumed)?.as_deref(),
        Some("first batch")
    );

    fixture.write("const limit = 5;\n")?;
    assert!(!checkpoint(&resumed, "stale source", false)?);
    fixture.scan()?;
    let modified = fixture.claim()?;
    assert!(progress(&fixture.db, &modified)?.is_none());
    assert!(progress(&fixture.db, &resumed)?.is_none());

    assert!(checkpoint(&modified, "new source", false)?);
    fixture.add_document(DOC, 2, &fixture.body)?;
    assert!(!checkpoint(&modified, "stale version", true)?);
    fixture.scan()?;
    let edited = fixture.claim()?;
    assert_eq!(edited.base_version, 2);
    assert!(progress(&fixture.db, &edited)?.is_none());
    assert!(progress(&fixture.db, &modified)?.is_none());
    Ok(())
}
