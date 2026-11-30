use anyhow::{anyhow, bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, ChildStdin, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_RESPONSE_SIZE: usize = 16 * 1024 * 1024;

pub(crate) struct AppServer {
    child: Child,
    input: ChildStdin,
    responses: Receiver<Result<Value>>,
    deadline: Instant,
}

impl AppServer {
    pub(crate) fn launch(exe: &Path, folder: &Path) -> Result<Self> {
        let mut child = crate::workspace::provider_command(exe)
            .arg("app-server")
            .current_dir(folder)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("Could not start the Codex app server")?;
        let input = child.stdin.take().expect("piped stdin");
        let output = child.stdout.take().expect("piped stdout");
        let (send, responses) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let mut output = BufReader::new(output);
            let mut line = Vec::new();
            loop {
                line.clear();
                let result = (&mut output)
                    .take((MAX_RESPONSE_SIZE + 1) as u64)
                    .read_until(b'\n', &mut line)
                    .context("Could not read the Codex session response")
                    .and_then(|size| {
                        ensure!(size > 0, "Codex closed the session browser connection");
                        ensure!(
                            size <= MAX_RESPONSE_SIZE,
                            "Codex returned more session data than the browser can display"
                        );
                        serde_json::from_slice(&line)
                            .context("Codex returned an invalid session response")
                    });
                let end = result.is_err();
                if send.send(result).is_err() || end {
                    break;
                }
            }
        });
        let mut server = Self {
            child,
            input,
            responses,
            deadline: Instant::now() + REQUEST_TIMEOUT,
        };
        server.request(
            1,
            "initialize",
            json!({
                "clientInfo": {"name":"repo_workspace","title":"Repo Workspace","version":env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true}
            }),
        )?;
        server.send(json!({"method":"initialized"}))?;
        Ok(server)
    }

    fn send(&mut self, request: Value) -> Result<()> {
        writeln!(self.input, "{request}")
            .context("Could not send a request to the Codex session browser")
    }

    pub(crate) fn request(&mut self, id: u64, method: &str, params: Value) -> Result<Value> {
        self.send(json!({"id":id,"method":method,"params":params}))?;
        loop {
            let remaining = self.deadline.saturating_duration_since(Instant::now());
            ensure!(!remaining.is_zero(), "Codex took too long to respond");
            let response = match self.responses.recv_timeout(remaining) {
                Ok(result) => result?,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    bail!("Codex took too long to respond")
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    bail!("Codex closed the session browser connection")
                }
            };
            if response.get("method").is_some() || response["id"].as_u64() != Some(id) {
                continue;
            }
            if let Some(error) = response.get("error") {
                let reason = error["message"].as_str().unwrap_or("Unknown Codex error");
                bail!("Codex {method} failed: {reason}");
            }
            return response
                .get("result")
                .cloned()
                .ok_or_else(|| anyhow!("Codex returned an incomplete session response"));
        }
    }
}

impl Drop for AppServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn session(thread: &Value, folder: &Path) -> Option<Value> {
    let id = thread["id"].as_str().filter(|id| !id.is_empty())?;
    let cwd = Path::new(thread["cwd"].as_str()?);
    if !cwd.is_absolute()
        || (cwd != folder && fs::canonicalize(cwd).ok().as_deref() != Some(folder))
        || thread["ephemeral"] == true
    {
        return None;
    }
    let preview = thread["preview"].as_str().unwrap_or_default();
    let title = thread["name"]
        .as_str()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .or_else(|| preview.lines().map(str::trim).find(|line| !line.is_empty()))
        .unwrap_or("Untitled Codex session");
    let mut info = json!({
        "id":id,
        "title":title.chars().take(160).collect::<String>(),
        "preview":preview.chars().take(400).collect::<String>(),
        "folder":folder,
        "updatedAt":thread["updatedAt"].as_i64(),
        "source":thread["source"].as_str().unwrap_or("unknown"),
    });
    if let Some(active) = match thread["status"]["type"].as_str() {
        Some("active") => Some(true),
        Some("idle") => Some(false),
        _ => None,
    } {
        info["active"] = json!(active);
    }
    Some(info)
}

pub fn list(exe: &Path, folder: &Path, cursor: Option<&str>) -> Result<Value> {
    ensure!(
        cursor.is_none_or(|cursor| cursor.len() <= 4096),
        "Invalid Codex session cursor"
    );
    let folder = fs::canonicalize(folder).context("The selected project folder is unavailable")?;
    let mut server = AppServer::launch(exe, &folder)?;
    let result = server.request(
        2,
        "thread/list",
        json!({
            "cwd":folder,
            "limit":25,
            "cursor":cursor,
            "sortKey":"updated_at",
            "sortDirection":"desc",
            "sourceKinds":["cli","vscode","appServer"],
            "modelProviders":[],
            "useStateDbOnly":true
        }),
    )?;
    let sessions = result["data"]
        .as_array()
        .context("Codex returned an invalid session list")?
        .iter()
        .filter_map(|thread| session(thread, &folder))
        .collect::<Vec<_>>();
    Ok(json!({"sessions":sessions,"nextCursor":result["nextCursor"].as_str()}))
}

pub fn confirm_resume(exe: &Path, folder: &Path, id: &str) -> Result<()> {
    // Read-only discovery can report a thread as unloaded even when a
    // separate Codex process owns its writer. Resume without starting a turn.
    // Dropping this short-lived app server releases the writer before returning.
    let mut server = AppServer::launch(exe, folder)?;
    let result = server.request(
        2,
        "thread/resume",
        json!({"threadId":id,"excludeTurns":true}),
    )?;
    ensure!(
        result["thread"]["id"] == id,
        "Codex returned a different thread."
    );
    Ok(())
}

fn message(turn: &str, item: &Value) -> Option<Value> {
    let id = item["id"].as_str().filter(|id| !id.is_empty())?;
    let (kind, text) = match item["type"].as_str()? {
        "userMessage" => {
            let content = item["content"].as_array()?;
            let text = content
                .iter()
                .filter_map(|fragment| match fragment["type"].as_str()? {
                    "text" => fragment["text"].as_str(),
                    "image" | "localImage" => Some("[Image]"),
                    "audio" | "localAudio" => Some("[Audio]"),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            ("user", text)
        }
        "agentMessage" | "plan" => ("assistant", item["text"].as_str()?.to_owned()),
        _ => return None,
    };
    if text.trim().is_empty() {
        return None;
    }
    Some(json!({"id":format!("{turn}:{id}"),"kind":kind,"text":text}))
}

pub fn read(exe: &Path, folder: &Path, id: &str, cursor: Option<&str>) -> Result<Value> {
    ensure!(
        !id.is_empty() && id.len() <= 256,
        "Choose a saved Codex session"
    );
    ensure!(
        cursor.is_none_or(|cursor| cursor.len() <= 4096),
        "Invalid Codex history cursor"
    );
    let folder = fs::canonicalize(folder).context("The selected project folder is unavailable")?;
    let mut server = AppServer::launch(exe, &folder)?;
    let metadata = server.request(
        2,
        "thread/read",
        json!({"threadId":id,"includeTurns":false}),
    )?;
    let info = session(&metadata["thread"], &folder)
        .filter(|session| session["id"] == id)
        .context("That Codex session is unavailable in the selected project folder")?;
    let history = server.request(
        3,
        "thread/turns/list",
        json!({
            "threadId":id,
            "limit":20,
            "cursor":cursor,
            "sortDirection":"desc",
            "itemsView":"full"
        }),
    )?;
    let turns = history["data"]
        .as_array()
        .context("Codex returned an invalid session history")?;
    let messages = turns
        .iter()
        .rev()
        .filter_map(|turn| Some((turn["id"].as_str()?, turn["items"].as_array()?)))
        .flat_map(|(turn, items)| items.iter().filter_map(move |item| message(turn, item)))
        .collect::<Vec<_>>();
    Ok(json!({"session":info,"messages":messages,"nextCursor":history["nextCursor"].as_str()}))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        os::unix::fs::PermissionsExt,
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    struct Fixture {
        root: PathBuf,
        folder: PathBuf,
        exe: PathBuf,
    }

    impl Fixture {
        fn new() -> Result<Self> {
            let stamp = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
            let root = std::env::temp_dir()
                .join(format!("codex-session-test-{}-{stamp}", std::process::id()));
            let folder = root.join("project");
            let exe = root.join("codex");
            fs::create_dir_all(&folder)?;
            let fixture = Self {
                folder: fs::canonicalize(folder)?,
                root,
                exe,
            };
            fs::write(
                &fixture.exe,
                r#"#!/bin/sh
set -eu
root=$(dirname "$0")
[ "$1" = "app-server" ]
while IFS= read -r request; do
    printf '%s\n' "$request" >> "$root/requests"
    case "$request" in
        *'"method":"initialize"'*)
            printf '%s\n' '{"id":1,"result":{}}' ;;
        *'"method":"initialized"'*)
            printf '%s\n' '{"method":"thread/updated","params":{}}' ;;
        *'"method":"thread/list"'*)
            cat "$root/list.json" ;;
        *'"method":"thread/read"'*)
            cat "$root/thread.json" ;;
        *'"method":"thread/turns/list"'*)
            cat "$root/turns.json" ;;
        *) exit 1 ;;
    esac
done
"#,
            )?;
            fs::set_permissions(&fixture.exe, fs::Permissions::from_mode(0o700))?;
            Ok(fixture)
        }

        fn respond(&self, name: &str, value: Value) -> Result<()> {
            fs::write(self.root.join(name), format!("{value}\n"))?;
            Ok(())
        }

        fn requests(&self) -> Result<Vec<Value>> {
            Ok(fs::read_to_string(self.root.join("requests"))?
                .lines()
                .map(serde_json::from_str)
                .collect::<std::result::Result<_, _>>()?)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn lists_only_durable_threads_in_the_selected_folder() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.respond("list.json", json!({"id":2,"result":{"data":[
            {"id":"desktop","cwd":fixture.folder,"name":"Review delivery","preview":"First question","updatedAt":32,"source":"appServer","status":{"type":"notLoaded"}},
            {"id":"terminal","cwd":fixture.folder,"preview":"Initial request\nAdditional detail","updatedAt":31,"source":"cli","status":{"type":"active"}},
            {"id":"outside","cwd":fixture.root,"source":"cli"},
            {"id":"temporary","cwd":fixture.folder,"ephemeral":true}
        ],"nextCursor":"older"}}))?;
        let result = list(&fixture.exe, &fixture.folder, Some("current"))?;
        let sessions = result["sessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0]["title"], "Review delivery");
        assert_eq!(sessions[0]["source"], "appServer");
        assert_eq!(sessions[0].get("active"), None);
        assert_eq!(sessions[1]["title"], "Initial request");
        assert_eq!(sessions[1]["active"], true);
        assert_eq!(result["nextCursor"], "older");
        let requests = fixture.requests()?;
        assert_eq!(requests[2]["params"]["cwd"], json!(fixture.folder));
        assert_eq!(requests[2]["params"]["cursor"], "current");
        assert_eq!(
            requests[2]["params"]["sourceKinds"],
            json!(["cli", "vscode", "appServer"])
        );
        assert_eq!(requests[2]["params"]["useStateDbOnly"], true);
        Ok(())
    }

    #[test]
    fn verifies_folder_before_fetching_paginated_history() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.respond("thread.json", json!({"id":2,"result":{"thread":{
            "id":"saved","cwd":fixture.folder,"name":"Delivery notes","source":"cli","status":{"type":"idle"}
        }}}))?;
        fixture.respond("turns.json", json!({"id":3,"result":{"data":[
            {"id":"recent","items":[{"type":"agentMessage","id":"item","text":"Recent answer"}]},
            {"id":"older","items":[
                {"type":"userMessage","id":"item","content":[{"type":"text","text":"Initial question"},{"type":"localImage","path":"/fixture/private/image.png"}]},
                {"type":"reasoning","id":"internal","text":"Internal details"},
                {"type":"agentMessage","id":"response","text":"First answer"}
            ]}
        ],"nextCursor":"older-page"}}))?;
        let result = read(&fixture.exe, &fixture.folder, "saved", Some("page-two"))?;
        assert_eq!(result["session"]["active"], false);
        assert_eq!(
            result["messages"],
            json!([
                {"id":"older:item","kind":"user","text":"Initial question\n[Image]"},
                {"id":"older:response","kind":"assistant","text":"First answer"},
                {"id":"recent:item","kind":"assistant","text":"Recent answer"}
            ])
        );
        assert_eq!(result["nextCursor"], "older-page");
        assert_eq!(fixture.requests()?[3]["params"]["cursor"], "page-two");

        fixture.respond(
            "thread.json",
            json!({"id":2,"result":{"thread":{"id":"saved","cwd":fixture.root}}}),
        )?;
        let error = read(&fixture.exe, &fixture.folder, "saved", None).unwrap_err();
        assert!(error.to_string().contains("selected project folder"));
        assert_eq!(fixture.requests()?.len(), 7);
        Ok(())
    }

    #[test]
    fn surfaces_a_provider_error_without_resuming_the_thread() -> Result<()> {
        let fixture = Fixture::new()?;
        fixture.respond(
            "thread.json",
            json!({"id":2,"error":{"code":-32602,"message":"Unknown thread"}}),
        )?;
        let error = read(&fixture.exe, &fixture.folder, "missing", None).unwrap_err();
        assert!(error.to_string().contains("Unknown thread"));
        let requests = fixture.requests()?;
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[2]["method"], "thread/read");
        Ok(())
    }
}
