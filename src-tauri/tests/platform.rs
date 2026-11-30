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
