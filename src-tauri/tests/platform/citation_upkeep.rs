use super::{stdio_result, wait_for, APP};
use anyhow::{ensure, Context, Result};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    env, fs,
    os::unix::fs::PermissionsExt,
    process::{Child, Command, Stdio},
    time::Duration,
};

struct CitationHost(Child);

impl CitationHost {
    fn start(command: &mut Command) -> Result<Self> {
        Ok(Self(
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()?,
        ))
    }

    fn stop(&mut self) -> Result<()> {
        drop(self.0.stdin.take());
        ensure!(self.0.wait()?.success(), "The citation host failed.");
        Ok(())
    }
}

impl Drop for CitationHost {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}

#[test]
fn citation_upkeep_continues_after_restart_and_publishes_once() -> Result<()> {
    const SESSION: &str = "f0000000-0000-4000-8000-000000000000";
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    let data = root.join("data");
    let repo = root.join("repo");
    let turns = root.join("turns");
    fs::create_dir(&repo)?;
    let git = |args: &[&str]| -> Result<String> {
        let output = Command::new("git")
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .current_dir(&repo)
            .output()?;
        ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout)?.trim().into())
    };
    let sources = ["alpha", "beta", "gamma", "delta", "epsilon", "moved"];
    let original =
        |name| format!("export const {name}Default = 2;\nexport const call = {name}Default;\n");
    for name in sources {
        fs::write(repo.join(format!("{name}.js")), original(name))?;
    }
    git(&["init", "-q"])?;
    git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/example/delivery.git",
    ])?;
    git(&["add", "."])?;
    git(&[
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "Add defaults",
    ])?;
    let head = git(&["rev-parse", "HEAD"])?;
    let link = |name| {
        format!("[Implementation](https://github.com/example/delivery/blob/{head}/{name}.js#L1)")
    };
    let claim = |claim, name| format!("{claim} {}.\n\n", link(name));
    let body = [
        claim("Alpha defaults to two", "alpha"),
        claim("Beta defaults to two", "beta"),
        claim("Gamma defaults to two", "gamma"),
        claim("Delta defaults to two", "delta"),
        claim("Epsilon defaults to two", "epsilon"),
        claim("Gamma runs twice", "gamma"),
        claim("Moved defaults to two", "moved"),
    ]
    .concat();
    let codex = root.join("codex");
    fs::write(
        &codex,
        include_bytes!("../../../tests/fixtures/citation-upkeep.cjs"),
    )?;
    fs::set_permissions(&codex, fs::Permissions::from_mode(0o700))?;
    let path = env::join_paths(
        std::iter::once(root.clone()).chain(env::split_paths(&env::var_os("PATH").unwrap())),
    )?;
    let mut command = Command::new(APP);
    command
        .args(["--web-stdio"])
        .arg(&data)
        .env("PATH", path)
        .env("CITATION_FIXTURE_TURNS", &turns);
    let request = |name, args| {
        json!({
            "id":1,"sessionId":SESSION,"request":{"command":name,"args":args}
        })
    };
    let bound = stdio_result(&mut command, request("bind_folder", json!({"path":repo})))?;
    assert_eq!(bound["result"]["folder"], repo.to_str().unwrap(), "{bound}");
    let mut db = Connection::open(data.join("workspace.sqlite"))?;
    db.busy_timeout(Duration::from_secs(5))?;
    let tx = db.transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO session_catalog(session,folder,harness) VALUES (?,?,'codex')",
        [Some(SESSION), repo.to_str()],
    )?;
    tx.execute(
        "INSERT INTO documents(id,repo_path,title) VALUES ('note',?,'Defaults')",
        [repo.to_str()],
    )?;
    tx.execute(
        "INSERT INTO doc_versions(doc_id,version,doc,is_repo_revision) VALUES ('note',1,?,1)",
        [json!({"title":"Defaults","body":body}).to_string()],
    )?;
    // Hold the next scheduled batch until the restarted host is ready, even
    // when the test runner is descheduled during the quiet period.
    tx.execute_batch(
        "CREATE TRIGGER test_pause_after_yield AFTER UPDATE OF token ON citation_upkeep_jobs
         WHEN old.token IS NOT NULL AND new.token IS NULL AND new.done=0 AND new.attempts=0
         BEGIN UPDATE citation_upkeep_jobs SET ready_at=9223372036854775807 WHERE doc_id=new.doc_id; END;"
    )?;
    tx.commit()?;
    for name in sources {
        let current = if name == "moved" {
            format!("// New heading\n{}", original(name))
        } else {
            let value = if name == "beta" { "3" } else { "1 + 1" };
            original(name).replace("= 2;", &format!("= {value};"))
        };
        fs::write(repo.join(format!("{name}.js")), current)?;
    }

    let mut host = CitationHost::start(&mut command)?;
    wait_for(|| {
        let ready_at: i64 = db
            .query_row(
                "SELECT ready_at FROM citation_upkeep_jobs WHERE doc_id='note'",
                [],
                |row| row.get(0),
            )
            .ok()?;
        (ready_at == i64::MAX).then_some(())
    })
    .context("The first citation cycle did not defer the remaining work")?;
    assert_eq!(fs::read_to_string(&turns)?.lines().count(), 4);
    assert_eq!(
        db.query_row(
            "SELECT max(version) FROM doc_versions WHERE doc_id='note'",
            [],
            |row| row.get::<_, i64>(0)
        )?,
        1
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM doc_proposals WHERE doc_id='note'",
            [],
            |row| row.get::<_, i64>(0)
        )?,
        0
    );
    host.stop()?;

    let mut restarted = CitationHost::start(&mut command)?;
    db.execute_batch(
        "DROP TRIGGER test_pause_after_yield; UPDATE citation_upkeep_jobs SET ready_at=0;",
    )?;
    wait_for(|| {
        let state: (bool, i64) = db
            .query_row(
                "SELECT done,base_version FROM citation_upkeep_jobs WHERE doc_id='note'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok()?;
        (state == (true, 2)).then_some(())
    })
    .context("The restarted host did not finish citation upkeep")?;
    restarted.stop()?;
    assert_eq!(
        fs::read_to_string(&turns)?.lines().collect::<Vec<_>>(),
        [
            "Alpha defaults to two",
            "Beta defaults to two",
            "Gamma defaults to two",
            "Delta defaults to two",
            "Epsilon defaults to two",
            "Gamma runs twice"
        ]
    );
    let published: Value = serde_json::from_str(&db.query_row(
        "SELECT doc FROM doc_versions WHERE doc_id='note' AND version=2",
        [],
        |row| row.get::<_, String>(0),
    )?)?;
    let mut reopened = published["body"].as_str().unwrap().to_owned();
    for name in ["alpha", "epsilon", "moved"] {
        let old_link = link(name);
        let prefix = match name {
            "alpha" => "Alpha defaults to two ",
            "epsilon" => "Epsilon defaults to two ",
            _ => "Moved defaults to two ",
        };
        let start = reopened.find(prefix).unwrap() + prefix.len();
        let end = start + reopened[start..].find(')').unwrap() + 1;
        assert!(reopened[start..end].starts_with("[Implementation](repo-evidence:"));
        reopened.replace_range(start..end, &old_link);
    }
    assert_eq!(reopened, body);
    let history = stdio_result(
        &mut command,
        request(
            "read_citation_upkeep_history",
            json!({"docId":"note","version":2}),
        ),
    )?;
    let entries = history["result"]["entries"]
        .as_array()
        .context("Missing upkeep history")?;
    let statuses = entries
        .iter()
        .rev()
        .map(|entry| entry["status"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        statuses,
        [
            "repaired",
            "proposed",
            "unresolved",
            "unresolved",
            "repaired",
            "unresolved",
            "repaired"
        ]
    );
    assert!(entries
        .iter()
        .any(|entry| entry["reason"] == "Cannot verify Gamma runs twice."));
    assert!(entries
        .iter()
        .any(|entry| entry["reason"] == "Cannot verify Gamma defaults to two."));
    assert!(entries.iter().any(|entry| entry["reason"]
        == "The proposed evidence does not match the code supplied to the provider."));
    let changes = stdio_result(
        &mut command,
        request("list_changes", json!({"docId":"note"})),
    )?;
    assert_eq!(changes["result"]["head"], 2);
    let hunks = changes["result"]["changes"]
        .as_array()
        .context("Missing review hunks")?;
    assert_eq!(hunks.len(), 1);
    assert_eq!(hunks[0]["author"], "citation-upkeep");
    assert!(hunks[0]["after"]
        .as_str()
        .unwrap()
        .contains("Beta defaults to three [Implementation](repo-evidence:"));
    assert_eq!(hunks[0]["proposal"], entries[5]["proposalId"]);
    assert_eq!(
        db.query_row("SELECT count(*) FROM citation_upkeep_progress", [], |row| {
            row.get::<_, i64>(0)
        })?,
        0
    );
    assert_eq!(git(&["status", "--short"])?.lines().count(), sources.len());
    Ok(())
}
