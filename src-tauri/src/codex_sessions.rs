use crate::{
    native_history::{Entry, Page},
    output_images::{Source, Unavailable},
    provider::{
        codex_child_parent, codex_history_generation, codex_history_parts, media, ProviderKind,
    },
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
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
        "harness":"codex",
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

fn message(thread: &str, folder: &Path, turn: &str, item: &Value) -> Option<Entry> {
    let id = item["id"].as_str().filter(|id| !id.is_empty())?;
    let kind = item["type"].as_str()?;
    let id = format!("{turn}:{id}");
    match kind {
        "userMessage" => {
            let mut text = Vec::new();
            let mut parts = Vec::new();
            for (slot, part) in item["content"]
                .as_array()?
                .iter()
                .enumerate()
                .take(crate::output_images::MAX_PARTS_PER_ITEM)
            {
                match part["type"].as_str() {
                    Some("text" | "audio" | "localAudio") => {
                        let value = if part["type"] == "text" {
                            part["text"].as_str().unwrap_or_default()
                        } else {
                            "[Audio]"
                        };
                        text.push(value);
                        parts.push(media::part(slot, media::message_text(value)));
                    }
                    Some("localImage" | "image") => {
                        let source = if part["type"] == "localImage" {
                            part["path"].as_str().map_or(
                                Source::Unavailable(Unavailable::ProviderReference),
                                |path| Source::Workspace {
                                    path: path.into(),
                                    sha256: None,
                                },
                            )
                        } else {
                            media::data_url(&part["url"])
                        };
                        parts.push(media::part(
                            slot,
                            media::image(source, Some("Attached image")),
                        ));
                    }
                    _ => {}
                }
            }
            let text = text.join("\n");
            if !parts
                .iter()
                .any(|part| matches!(part.content, crate::output_images::Content::Image { .. }))
            {
                parts.clear();
            }
            (!text.trim().is_empty() || !parts.is_empty())
                .then(|| Entry::new(json!({"id":id,"kind":"user","text":text}), turn, parts))
        }
        "agentMessage" | "plan" => {
            let text = item["text"].as_str().unwrap_or_default();
            (!text.trim().is_empty()).then(|| {
                Entry::new(
                    json!({"id":id,"kind":"assistant","text":text}),
                    turn,
                    Vec::new(),
                )
            })
        }
        "imageGeneration" => None, // Published on the turn's final answer.
        _ => {
            let parts = codex_history_parts(thread, turn, folder, item);
            if parts.is_empty() {
                return None;
            }
            let title = item["tool"]
                .as_str()
                .or_else(|| item["name"].as_str())
                .unwrap_or(if kind == "imageView" {
                    "View image"
                } else {
                    "Tool result"
                });
            let entry = json!({"id":id,"kind":"activity","title":title,"state":if item["status"] == "failed" || !item["error"].is_null() { "Failed" } else { "Done" }});
            Some(Entry::new(entry, turn, parts))
        }
    }
}

fn attach_generation(
    entries: &mut Vec<Entry>,
    thread: &str,
    folder: &Path,
    turn: &str,
    items: &[Value],
) {
    let Some((answer, parts)) = codex_history_generation(thread, turn, folder, items) else {
        return;
    };
    let id = format!("{turn}:{answer}");
    if let Some(entry) = entries.iter_mut().find(|entry| entry.id() == id) {
        entry.parts = parts;
    } else {
        entries.push(Entry::new(json!({"id":id,"kind":"assistant"}), turn, parts));
    }
}

fn spawned(item: &Value) -> Vec<&str> {
    if item["type"] == "collabAgentToolCall"
        && item["tool"] == "spawnAgent"
        && item["status"] != "failed"
    {
        return item["receiverThreadIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
    }
    if item["type"] == "subAgentActivity" && item["kind"] == "started" {
        return item["agentThreadId"].as_str().into_iter().collect();
    }
    Vec::new()
}

fn child_history(
    server: &mut AppServer,
    folder: &Path,
    parent: &str,
    parent_turn: &Value,
    child: &str,
    task: &Value,
) -> Result<Vec<Entry>> {
    let metadata = server.request(
        4,
        "thread/read",
        json!({"threadId":child,"includeTurns":false}),
    )?;
    let thread = &metadata["thread"];
    if session(thread, folder).is_none()
        || thread["id"] != child
        || codex_child_parent(thread) != Some(parent)
    {
        return Ok(Vec::new());
    }
    let owner = format!("child:{child}");
    let turn = parent_turn["id"]
        .as_str()
        .context("Missing parent turn ID")?;
    let mut entries = vec![Entry::new(
        json!({
            "id":owner,"kind":"subagent","task":task["prompt"].as_str(),"name":thread["agentNickname"].as_str(),
            "state":if thread["status"]["type"] == "active" { "Running" } else { "Done" }
        }),
        turn,
        Vec::new(),
    )];
    // Forks can carry inherited turns. Require a timestamp after the parent turn began.
    let forked = thread["forkedFromId"].is_string();
    let mut seen = HashSet::new();
    let mut cursor = None;
    let mut pages = Vec::new();
    for _ in 0..3 {
        let history = turns_page(server, child, cursor.as_deref())?;
        pages.push(
            history["data"]
                .as_array()
                .context("Invalid Codex child history")?
                .clone(),
        );
        cursor = history["nextCursor"].as_str().map(str::to_owned);
        if !cursor
            .as_ref()
            .is_some_and(|cursor| seen.insert(cursor.clone()))
        {
            break;
        }
    }
    for child_turn in pages.iter().rev().flat_map(|page| page.iter().rev()) {
        let Some(child_turn_id) = child_turn["id"].as_str().filter(|id| *id != turn) else {
            continue;
        };
        let started = |turn: &Value| {
            turn["startedAtMs"]
                .as_i64()
                .or_else(|| turn["startedAt"].as_i64()?.checked_mul(1000))
        };
        if forked
            && !started(child_turn)
                .zip(started(parent_turn))
                .is_some_and(|(child, parent)| child > parent)
        {
            continue;
        }
        let items = child_turn["items"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut messages: Vec<_> = items
            .iter()
            .filter_map(|item| message(child, folder, child_turn_id, item))
            .collect();
        attach_generation(&mut messages, child, folder, child_turn_id, items);
        for mut entry in messages {
            entry.item["id"] = json!(format!("{owner}:{}", entry.id()));
            entry.item["childId"] = json!(owner);
            entry.turn = format!("{child}:{child_turn_id}");
            entries.push(entry);
        }
    }
    Ok(entries)
}

fn turns_page(server: &mut AppServer, id: &str, cursor: Option<&str>) -> Result<Value> {
    server.request(
        3,
        "thread/turns/list",
        json!({
            "threadId":id,"limit":20,"cursor":cursor,"sortDirection":"desc","itemsView":"full"
        }),
    )
}

pub fn read(exe: &Path, folder: &Path, id: &str, cursor: Option<&str>) -> Result<Page> {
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
    let history = turns_page(&mut server, id, cursor)?;
    let turns = history["data"]
        .as_array()
        .context("Codex returned an invalid session history")?;
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for turn in turns.iter().rev() {
        let Some(turn_id) = turn["id"].as_str() else {
            continue;
        };
        let items = turn["items"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut messages = Vec::new();
        for item in items {
            messages.extend(message(id, &folder, turn_id, item));
            for child in spawned(item) {
                if child != id
                    && seen.len() < 16
                    && ProviderKind::Codex.valid_resume_id(child)
                    && seen.insert(child)
                {
                    // An expired/deleted child should not hide its parent's transcript.
                    if let Ok(child) = child_history(&mut server, &folder, id, turn, child, item) {
                        messages.extend(child);
                    }
                }
            }
        }
        attach_generation(&mut messages, id, &folder, turn_id, items);
        entries.extend(messages);
    }
    Ok(Page {
        session: info,
        entries,
        next: history["nextCursor"].as_str().map(str::to_owned),
    })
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
        let result = read(&fixture.exe, &fixture.folder, "saved", Some("page-two"))?.preview();
        assert_eq!(result["session"]["active"], false);
        assert_eq!(
            result["messages"],
            json!([
                {"id":"older:item","kind":"user","text":"Initial question","parts":result["messages"][0]["parts"]},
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
        let error = read(&fixture.exe, &fixture.folder, "saved", None)
            .err()
            .unwrap();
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
        let error = read(&fixture.exe, &fixture.folder, "missing", None)
            .err()
            .unwrap();
        assert!(error.to_string().contains("Unknown thread"));
        let requests = fixture.requests()?;
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[2]["method"], "thread/read");
        Ok(())
    }
}
