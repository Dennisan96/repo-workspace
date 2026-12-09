#![cfg(unix)]

use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const APP: &str = env!("CARGO_BIN_EXE_repo-workspace");

#[path = "platform/citation_upkeep.rs"]
mod citation_upkeep;

#[test]
fn artifact_stdio_flushes_each_reply_while_the_input_stays_open() -> Result<()> {
    let fixture = tempfile::tempdir()?;
    let mut mcp = Command::new(APP)
        .arg("--artifact-mcp")
        .arg(fixture.path().join("artifacts.sqlite"))
        .arg("codex")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = mcp.stdin.take().unwrap();
    let output = mcp.stdout.take().unwrap();
    let (send, receive) = mpsc::channel();
    let reader = thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    let result = (|| -> Result<()> {
        writeln!(
            input,
            "{}",
            json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        )?;
        writeln!(
            input,
            "{}",
            json!({"jsonrpc":"2.0","id":"unknown","method":"unsupported"})
        )?;
        let reply: Value = serde_json::from_str(&receive.recv_timeout(Duration::from_secs(5))??)?;
        assert_eq!(
            reply,
            json!({"jsonrpc":"2.0","id":"unknown","error":{
                "code":-32601,"message":"Unknown method"
            }})
        );
        writeln!(input, "{}", json!({"jsonrpc":"2.0","id":2,"method":"ping"}))?;
        let reply: Value = serde_json::from_str(&receive.recv_timeout(Duration::from_secs(5))??)?;
        assert_eq!(reply, json!({"jsonrpc":"2.0","id":2,"result":{}}));
        Ok(())
    })();
    drop(input);
    if result.is_err() {
        let _ = mcp.kill();
    }
    let status = mcp.wait()?;
    reader.join().unwrap();
    result?;
    ensure!(status.success(), "The artifact server failed.");
    Ok(())
}

#[test]
fn preview_worker_reaps_its_browser_and_cleans_up_if_the_mcp_parent_exits() -> Result<()> {
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    let locks = root.join("turn-locks");
    fs::create_dir(&locks)?;
    // Keep the turn live. Parent termination alone must trigger cleanup.
    let run = "a0000000-0000-4000-8000-000000000000";
    let lease = File::create(locks.join(format!("{run}.tools")))?;
    lease.try_lock()?;
    let payload = root.join("payload");
    fs::write(&payload, "{}")?;
    let browser = root.join("browser");
    fs::write(
        &browser,
        r#"#!/bin/sh
set -eu
for arg do
  case "$arg" in --user-data-dir=*) profile=${arg#*=};; esac
done
mkdir -p "$profile"
sleep 60 &
printf '%s\n%s\n' "$!" "$profile" > "$0.started.tmp"
mv "$0.started.tmp" "$0.started"
wait
"#,
    )?;
    fs::set_permissions(&browser, fs::Permissions::from_mode(0o700))?;
    let mut parent = Command::new("/bin/sh")
        .arg("-c")
        .arg(r#""$1" --diagram-preview-worker "$$" "$2" "$4" < "$3" > /dev/null & wait"#)
        .args(["preview-fixture", APP])
        .arg(&root)
        .arg(&payload)
        .arg(run)
        .env("TMPDIR", &root)
        .env("REPO_WORKSPACE_PREVIEW_BROWSER", &browser)
        .spawn()?;
    let marker = browser.with_extension("started");
    let started = wait_for(|| fs::read_to_string(&marker).ok());
    parent.kill()?;
    parent.wait()?;
    let started = started.context("The preview browser never started.")?;
    let (pid, profile) = started.trim_end().split_once('\n').unwrap();
    wait_for(|| {
        let running = Command::new("ps")
            .args(["-o", "stat=", "-p", pid])
            .output()
            .ok()?;
        let running = String::from_utf8(running.stdout).ok()?;
        (!Path::new(profile).parent()?.exists()
            && (running.trim().is_empty() || running.trim().starts_with('Z')))
        .then_some(())
    })
    .context("The preview profile or its browser descendant survived parent shutdown.")?;
    drop(lease);
    Ok(())
}

fn wait_for<T>(mut ready: impl FnMut() -> Option<T>) -> Option<T> {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Some(value) = ready() {
            return Some(value);
        }
        thread::sleep(Duration::from_millis(30));
    }
    None
}

fn stdio_result(command: &mut Command, request: Value) -> Result<Value> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    writeln!(child.stdin.take().unwrap(), "{request}")?;
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "The stdio process failed: {:?}",
        output.status
    );
    let stdout = String::from_utf8(output.stdout)?;
    let reply = stdout
        .lines()
        .map(serde_json::from_str::<Value>)
        .collect::<serde_json::Result<Vec<_>>>()?
        .into_iter()
        .find(|reply| reply["id"] == request["id"])
        .with_context(|| format!("Missing stdio reply: {stdout}"))?;
    Ok(reply)
}

#[test]
fn citation_audit_checks_frozen_revisions_through_workspace_and_mcp_stdio() -> Result<()> {
    use rusqlite::{params, Connection};

    const SESSION: &str = "aa000000-0000-4000-8000-000000000001";
    const RUN: &str = "aa000000-0000-4000-8000-000000000002";
    let fixture = tempfile::tempdir()?;
    let fixture = fixture.path().canonicalize()?;
    let repo = fixture.join("repo");
    let folder = repo.join("service");
    let data = fixture.join("data");
    fs::create_dir_all(folder.join("docs"))?;
    fs::write(folder.join("docs/spec.md"), "# Retry plan\n\nOverview.\n")?;
    fs::write(repo.join("outside.rs"), "outside\n")?;
    for path in [
        "same.rs",
        "moved.rs",
        "changed.rs",
        "repeated.rs",
        "deleted.rs",
        "unsafe.rs",
    ] {
        fs::write(folder.join(path), "before\nretry()\nretry()\nafter\n")?;
    }

    let git = |args: &[&str]| -> Result<String> {
        let output = Command::new("git").current_dir(&repo).args(args).output()?;
        ensure!(
            output.status.success(),
            "Git failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout)?.trim().to_owned())
    };
    git(&["init", "-q"])?;
    git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/acme/delivery.git",
    ])?;
    git(&["add", "."])?;
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "Baseline",
    ])?;
    let commit = git(&["rev-parse", "HEAD"])?;

    let workspace_reply = |root: &Path, name: &str, args: Value| {
        stdio_result(
            Command::new(APP).arg("--web-stdio").arg(root),
            json!({"id":1,"sessionId":SESSION,"request":{"command":name,"args":args}}),
        )
    };
    let workspace = |root: &Path, name: &str, args: Value| -> Result<Value> {
        let reply = workspace_reply(root, name, args)?;
        ensure!(reply["error"].is_null(), "Workspace {name} failed: {reply}");
        Ok(reply["result"].clone())
    };
    let binding = workspace(&data, "bind_folder", json!({"path":folder}))?;
    let open = |root: &Path, binding: &Value, path: &str| {
        workspace(
            root,
            "open_repo_document",
            json!({"path":path,"binding":binding,"harness":"codex"}),
        )
    };
    let doc = open(&data, &binding, "docs/spec.md")?;
    let doc_id = doc["docId"].as_str().unwrap();
    let db_path = data.join("workspace.sqlite");
    let db = Connection::open(&db_path)?;
    db.execute(
        "INSERT INTO turn_runs VALUES (?,?,?,'{}',0)",
        params![
            RUN,
            SESSION,
            json!({"documentId":doc_id,"folder":folder,"folderIdentity":binding["identity"]})
                .to_string()
        ],
    )?;
    fs::create_dir_all(data.join("turn-locks"))?;
    let lease = File::create(data.join("turn-locks").join(format!("{RUN}.tools")))?;
    lease.try_lock()?;

    let mcp = |method: &str, tool: Value| -> Result<Value> {
        let reply = stdio_result(
            Command::new(APP)
                .arg("--artifact-mcp")
                .arg(&db_path)
                .args(["codex", SESSION, RUN])
                .arg(&folder),
            json!({"jsonrpc":"2.0","id":1,"method":method,"params":tool}),
        )?;
        Ok(reply["result"].clone())
    };
    let call = |name: &str, args: Value| mcp("tools/call", json!({"name":name,"arguments":args}));
    let payload = |result: Value| -> Result<Value> {
        let text = result["content"][0]["text"]
            .as_str()
            .context("Missing MCP result")?;
        ensure!(result["isError"] != true, "{text}");
        Ok(serde_json::from_str(text)?)
    };
    let tools = mcp("tools/list", json!({}))?;
    let schema = tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "check_citations")
        .unwrap();
    assert_eq!(schema["annotations"]["readOnlyHint"], true);
    assert_eq!(schema["inputSchema"]["additionalProperties"], false);
    assert_eq!(
        schema["inputSchema"]["properties"]["version"]["type"],
        "integer"
    );

    let mut citations = Vec::new();
    for path in [
        "same.rs",
        "moved.rs",
        "changed.rs",
        "repeated.rs",
        "deleted.rs",
        "unsafe.rs",
    ] {
        let captured = payload(call(
            "capture_code_evidence",
            json!({"path":path,"start_line":2,"end_line":3}),
        )?)?;
        assert_eq!(captured["provenance"], "verified_at_capture");
        citations.push(captured["citation"].as_str().unwrap().to_owned());
    }
    fs::write(folder.join("local.rs"), "before\nlocal retry\n")?;
    let working = payload(call(
        "capture_code_evidence",
        json!({"path":"local.rs","start_line":2,"end_line":2}),
    )?)?;
    assert_eq!(working["provenance"], "working_copy");
    citations.push(working["citation"].as_str().unwrap().to_owned());
    let moved = &citations[1];
    let permalink =
        format!("https://github.com/acme/delivery/blob/{commit}/service/moved.rs#L2-L3");
    let body = format!(
        "{}\n\n[permalink]({permalink}) [related](../same.rs#L2-L3) [bad](repo-evidence:invalid)\n\n\
         [website](https://example.com/help#L23) [branch](https://github.com/acme/delivery/blob/main/readme.md#L23) \
         [foreign](https://github.com/acme/other/blob/{commit}/service/moved.rs#L2-L3) [section](./readme.md#License)\n\n\
         [Verified current behavior · moved.rs:2–3](https://github.com/acme/former-origin/blob/{commit}/service/moved.rs#L2-L3)\n\n\
         `{moved}`\n\n    {moved}\n\n> ```md\n> {moved}\n> ```\n",
        citations.join("\n\n"),
    );
    for (version, body, committed) in [
        (2, body.as_str(), 1),
        (3, "Latest revision.", 1),
        (4, "Uncommitted.", 0),
    ] {
        db.execute(
            "INSERT INTO doc_versions VALUES (?,?,?,?)",
            params![
                doc_id,
                version,
                json!({"title":"Retry plan","body":body,"repo_markdown":true}).to_string(),
                committed
            ],
        )?;
    }
    // Switch to another document while the original turn remains pinned.
    fs::write(folder.join("docs/other.md"), "# Other\n\nOther plan.\n")?;
    open(&data, &binding, "docs/other.md")?;
    fs::write(
        folder.join("same.rs"),
        "before\nretry()\nretry()\nafter\nretry()\nretry()\n",
    )?;
    fs::write(folder.join("moved.rs"), "retry()\nretry()\nafter\n")?;
    fs::write(folder.join("changed.rs"), "before\nretry(5)\n")?;
    fs::write(
        folder.join("repeated.rs"),
        "retry()\nstop\nretry()\nretry()\nretry()\n",
    )?;
    fs::remove_file(folder.join("deleted.rs"))?;
    fs::remove_file(folder.join("unsafe.rs"))?;
    std::os::unix::fs::symlink(repo.join("outside.rs"), folder.join("unsafe.rs"))?;
    fs::write(folder.join("local.rs"), "before\nupdated retry\n")?;
    let dirty = git(&["status", "--porcelain"])?;

    let counts = || -> Result<(i64, i64, i64, i64)> {
        Ok(db.query_row(
            "SELECT revision, (SELECT count(*) FROM doc_versions), (SELECT count(*) FROM code_evidence),
             (SELECT count(*) FROM repo_code_evidence) FROM artifact_revision",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
        )?)
    };
    let before = counts()?;
    let audit = |version| {
        workspace(
            &data,
            "check_citations",
            json!({"docId":doc_id,"version":version}),
        )
    };
    let checked = audit(2)?;
    assert_eq!(checked["docId"], doc_id);
    assert_eq!(checked["version"], 2);
    let items = checked["citations"].as_array().unwrap();
    let statuses: Vec<_> = items
        .iter()
        .map(|citation| citation["status"].as_str().unwrap())
        .collect();
    assert_eq!(
        statuses,
        [
            "current",
            "moved",
            "changed",
            "ambiguous",
            "missing",
            "unavailable",
            "changed",
            "moved",
            "unavailable",
            "unavailable",
            "unavailable"
        ]
    );
    assert_eq!(
        items[1]["current"],
        json!({"startLine":1,"endLine":2,"text":"retry()\nretry()"})
    );
    let selected = workspace(
        &data,
        "check_citations",
        json!({"docId":doc_id,"version":2,"sourceLabel":items[1]["label"]}),
    )?;
    assert_eq!(selected["citations"], json!([items[1]]));
    assert_eq!(
        items[2]["original"],
        json!({"startLine":2,"endLine":3,"text":"retry()\nretry()"})
    );
    assert_eq!(
        items[2]["current"],
        json!({"startLine":2,"endLine":2,"text":"retry(5)"})
    );
    assert!(items[3]["current"].is_null());
    assert_eq!(items[5]["original"]["text"], "retry()\nretry()");
    assert!(items[8]["original"].is_null());
    assert!(items[10]["reason"].as_str().unwrap().contains("remote"));
    assert_eq!(
        payload(call("check_citations", json!({"version":2}))?)?,
        checked
    );
    let latest = payload(call("check_citations", json!({}))?)?;
    assert_eq!(latest, json!({"docId":doc_id,"version":3,"citations":[]}));
    assert_eq!(audit(2)?, checked);
    assert!(audit(4).is_err());
    assert!(audit(999).is_err());
    assert_eq!(
        call("check_citations", json!({"docId":"other"}))?["isError"],
        true
    );
    assert_eq!(counts()?, before);
    assert_eq!(git(&["status", "--porcelain"])?, dirty);

    // Save through the normal Markdown export path, then reopen the portable
    // document with and without the stored working capture.
    let portable_body = format!(
        "[permalink]({permalink})\n\n{}\n\n[Verified current behavior · same.rs:2–3 ({})](../same.rs#L2-L3)\n",
        working["citation"].as_str().unwrap(),
        &commit[..12],
    );
    db.execute(
        "INSERT INTO doc_versions VALUES (?,?,?,1)",
        params![
            doc_id,
            5,
            json!({"title":"Retry plan","body":portable_body,"repo_markdown":true}).to_string()
        ],
    )?;
    workspace(
        &data,
        "save_repo_document",
        json!({
            "docId":doc_id,"version":5,"path":"docs/spec.md","binding":binding
        }),
    )?;
    let saved = fs::read_to_string(folder.join("docs/spec.md"))?;
    assert!(saved.contains("../local.rs#L2"));
    assert!(!saved.contains("repo-evidence:"));
    fs::write(folder.join("docs/portable.md"), saved)?;
    let reopened = open(&data, &binding, "docs/portable.md")?;
    let reopened_audit = |root: &Path, doc: &Value| {
        workspace(
            root,
            "check_citations",
            json!({"docId":doc["docId"],"version":doc["version"]}),
        )
    };
    let same_db = reopened_audit(&data, &reopened)?;
    assert_eq!(same_db["citations"][1]["status"], "changed");
    assert_eq!(same_db["citations"][1]["original"]["text"], "local retry");

    let clean_data = fixture.join("clean-data");
    let other_binding = workspace(&clean_data, "bind_folder", json!({"path":folder}))?;
    let no_captures = open(&clean_data, &other_binding, "docs/portable.md")?;
    let portable = reopened_audit(&clean_data, &no_captures)?;
    assert_eq!(portable["citations"][0]["status"], "moved");
    assert_eq!(portable["citations"][1]["status"], "unavailable");
    assert!(portable["citations"][1]["original"].is_null());
    assert_eq!(portable["citations"][2]["status"], "current");

    // A stale binding may show the captured passage, but cannot read a
    // replacement directory at the same path.
    let moved_folder = repo.join("relocated");
    fs::rename(&folder, &moved_folder)?;
    fs::create_dir(&folder)?;
    fs::write(folder.join("same.rs"), "before\nretry()\nretry()\n")?;
    let unavailable = audit(2)?;
    assert_eq!(unavailable["citations"][0]["status"], "unavailable");
    assert_eq!(
        unavailable["citations"][0]["original"],
        items[0]["original"]
    );
    assert!(unavailable["citations"][0]["current"].is_null());
    assert_eq!(
        payload(call("check_citations", json!({"version":2}))?)?,
        unavailable
    );
    drop(lease);
    assert_eq!(
        call("check_citations", json!({"version":2}))?["isError"],
        true
    );

    let too_many = "[citation](repo-evidence:unknown) ".repeat(513);
    db.execute(
        "INSERT INTO doc_versions VALUES (?,?,?,1)",
        params![doc_id, 6, json!({"body":too_many}).to_string()],
    )?;
    let error = audit(6).unwrap_err();
    assert!(error.to_string().contains("citation check limit"));

    let unrelated = fixture.join("another-repo");
    fs::create_dir(&unrelated)?;
    let other_session = "aa000000-0000-4000-8000-000000000003";
    let other_chat = |name, args| {
        stdio_result(
            Command::new(APP).arg("--web-stdio").arg(&data),
            json!({"id":1,"sessionId":other_session,"request":{"command":name,"args":args}}),
        )
    };
    assert!(other_chat("bind_folder", json!({"path":unrelated}))?["error"].is_null());
    let wrong_scope = other_chat("check_citations", json!({"docId":doc_id,"version":2}))?;
    assert!(wrong_scope["error"]
        .as_str()
        .unwrap()
        .contains("different repository"));
    Ok(())
}
