use anyhow::Result;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
};
pub struct Session {
    pub child: Child,
    pub writer: ChildStdin,
    pub run_id: String,
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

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
    cmd.current_dir(folder)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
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
    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let writer = child.stdin.take().unwrap();
    let session = Session {
        child,
        writer,
        run_id: run_id.to_owned(),
    };
    std::thread::spawn(move || {
        // Drain stderr independently even when the harness produces no protocol events.
        let diagnostics = std::thread::spawn(move || {
            let mut tail = std::collections::VecDeque::with_capacity(2048);
            for byte in BufReader::new(stderr).bytes().map_while(Result::ok) {
                if tail.len() == 2048 {
                    tail.pop_front();
                }
                tail.push_back(byte);
            }
            String::from_utf8_lossy(tail.make_contiguous())
                .trim()
                .to_owned()
        });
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
        let _ = emit(json!({"ended":true,"error":diagnostics.join().unwrap_or_default()}));
    });
    Ok(session)
}
