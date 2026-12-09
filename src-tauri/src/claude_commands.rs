use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::Stdio,
    sync::mpsc,
    time::Duration,
};

pub fn list(exe: &Path, folder: &Path) -> Result<Value> {
    let catalog = initialize(exe, folder)?;
    let commands = catalog["commands"]
        .as_array()
        .context("Claude Code did not return a command catalog")?;
    let names: Vec<_> = commands
        .iter()
        .filter_map(|command| {
            let name = command["name"].as_str()?;
            (!name.is_empty() && !name.chars().any(char::is_whitespace))
                .then(|| json!({"name":name}))
        })
        .collect();
    Ok(json!(names))
}

pub fn initialize(exe: &Path, folder: &Path) -> Result<Value> {
    const REQUEST_ID: &str = "workspace-commands";
    const MAX_LINE: u64 = 8 * 1024 * 1024;
    // Claude's SDK initialize response carries the local command catalog. Send
    // only this request and avoid running hooks or starting external MCP servers.
    let mut child = crate::workspace::provider_command(exe)
        .current_dir(folder)
        .args([
            "-p",
            "--verbose",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--mcp-config",
            r#"{"mcpServers":{}}"#,
            "--settings",
            r#"{"disableAllHooks":true}"#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("Could not start Claude Code to load its options")?;
    let result = (|| {
        let mut input = child.stdin.take().expect("piped stdin");
        let output = child.stdout.take().expect("piped stdout");
        let request = json!({"type":"control_request","request_id":REQUEST_ID,"request":{"subtype":"initialize"}});
        writeln!(input, "{request}")?;
        let (send, receive) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let result = (|| {
                let mut output = BufReader::new(output);
                let mut line = Vec::new();
                loop {
                    line.clear();
                    let size = (&mut output)
                        .take(MAX_LINE + 1)
                        .read_until(b'\n', &mut line)?;
                    ensure!(
                        size > 0,
                        "Claude Code closed the options discovery connection"
                    );
                    ensure!(
                        size as u64 <= MAX_LINE,
                        "Claude Code returned too much metadata"
                    );
                    let message: Value = serde_json::from_slice(&line)?;
                    let response = &message["response"];
                    if message["type"] == "control_response" && response["request_id"] == REQUEST_ID
                    {
                        if response["subtype"] == "error" {
                            anyhow::bail!(
                                "{}",
                                response["error"]
                                    .as_str()
                                    .unwrap_or("Claude Code rejected options discovery.")
                            );
                        }
                        return response
                            .get("response")
                            .filter(|value| value.is_object())
                            .cloned()
                            .context("Claude Code did not return options metadata");
                    }
                }
            })();
            let _ = send.send(result);
        });
        // Keep stdin open until Claude returns the initialize response.
        receive
            .recv_timeout(Duration::from_secs(12))
            .context("Claude Code did not respond to options discovery")?
    })();
    let _ = child.kill();
    let _ = child.wait();
    result
}
