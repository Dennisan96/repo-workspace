use anyhow::Result;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
};
// The standalone test host exposes this raw transport to protocol fixtures.
#[allow(dead_code)]
pub struct Session {
    _process: Process,
    pub writer: ChildStdin,
    pub run_id: String,
}
pub struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[allow(dead_code)]
pub fn launch(
    exe: &Path,
    folder: &Path,
    app: &Path,
    db: &Path,
    harness: &str,
    resume: Option<String>,
    session_id: &str,
    run_id: &str,
    emit: impl Fn(Value) -> Result<()> + Send + 'static,
) -> Result<Session> {
    let args = json!(["--artifact-mcp", db, harness, session_id, run_id]);
    let mut cmd = Command::new(exe);
    cmd.current_dir(folder);
    if harness == "codex" {
        cmd.arg("app-server")
            .arg("-c")
            .arg(format!(
                "mcp_servers.workspace_artifacts.command={}",
                json!(app)
            ))
            .arg("-c")
            .arg(format!("mcp_servers.workspace_artifacts.args={args}"));
    } else {
        cmd.args([
            "--append-system-prompt",
            include_str!("artifact-instructions.txt"),
        ]);
        cmd.args([
            "-p",
            "--verbose",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
            "--mcp-config",
        ])
        .arg(json!({"mcpServers":{"workspace_artifacts":{"command":app,"args":args}}}).to_string());
        if let Some(id) = resume {
            cmd.arg("--resume").arg(id);
        }
    }
    let (process, writer) = spawn(cmd, emit)?;
    Ok(Session {
        _process: process,
        writer,
        run_id: run_id.to_owned(),
    })
}

pub fn spawn(
    mut cmd: Command,
    emit: impl Fn(Value) -> Result<()> + Send + 'static,
) -> Result<(Process, ChildStdin)> {
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let writer = child.stdin.take().expect("piped stdin");
    let tail = Arc::new(Mutex::new(std::collections::VecDeque::with_capacity(2048)));
    let diagnostics = Arc::clone(&tail);
    std::thread::spawn(move || {
        let mut chunk = [0; 1024];
        while let Ok(length) = stderr.read(&mut chunk) {
            if length == 0 {
                break;
            }
            let mut tail = diagnostics.lock().expect("stderr tail");
            let discard = (tail.len() + length).saturating_sub(2048);
            tail.drain(..discard);
            tail.extend(&chunk[..length]);
        }
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(&line) {
                Ok(message) => {
                    if emit(json!({"message":message})).is_err() {
                        return;
                    }
                }
                Err(_) => {
                    let _ = emit(
                        json!({"ended":true,"error":"The harness returned an unreadable message."}),
                    );
                    return;
                }
            }
        }
        // A child of the harness can keep stderr open after stdout has closed.
        let error = String::from_utf8_lossy(tail.lock().expect("stderr tail").make_contiguous())
            .trim()
            .to_owned();
        let _ = emit(json!({"ended":true,"error":error}));
    });
    Ok((Process(child), writer))
}
