//! Read-only compatibility with Claude Code's local CLI transcripts.
//! https://code.claude.com/docs/en/sessions#where-transcripts-are-stored

use crate::{
    native_history::{Entry, Page},
    output_images::Content,
    provider::media,
};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const SESSION_PAGE: usize = 25;
const MESSAGE_PAGE: usize = 24;
const SUMMARY_BYTES: u64 = 64 * 1024;
const MAX_TRANSCRIPT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PROJECT_ENTRIES: usize = 20_000;
const PROJECT_PREFIX_LEN: usize = 200;

struct Project {
    folder: PathBuf,
    directories: Vec<PathBuf>,
}

struct Transcript {
    id: String,
    path: PathBuf,
    updated: u64,
}

pub fn list(folder: &Path, cursor: Option<&str>) -> Result<Value> {
    let project = Project::local(folder)?;
    project.list(cursor)
}

pub fn read(folder: &Path, id: &str, cursor: Option<&str>) -> Result<Page> {
    ensure!(valid_id(id), "Invalid Claude Code session ID.");
    let project = Project::local(folder)?;
    project.read(id, cursor)
}

impl Project {
    fn local(folder: &Path) -> Result<Self> {
        let custom_config = env::var_os("CLAUDE_CONFIG_DIR").filter(|value| !value.is_empty());
        let custom_project = custom_config
            .as_ref()
            .and_then(|_| env::var("CLAUDE_CODE_PROJECT_DIR_NAME").ok());
        let config = match custom_config {
            Some(path) => PathBuf::from(path),
            None => env::var_os("HOME")
                .or_else(|| env::var_os("USERPROFILE"))
                .map(|home| PathBuf::from(home).join(".claude"))
                .context("Could not locate the Claude Code configuration directory.")?,
        };
        Self::new(folder, &config, custom_project.as_deref())
    }

    fn new(folder: &Path, config: &Path, custom_project: Option<&str>) -> Result<Self> {
        let folder = folder
            .canonicalize()
            .context("Could not open the selected folder.")?;
        ensure!(
            folder.is_dir(),
            "Select a directory to browse Claude Code sessions."
        );
        let projects = config.join("projects");
        let mut directories = Vec::new();
        if let Some(custom) = custom_project.filter(|name| valid_project_name(name)) {
            select_directory(projects.join(custom), &mut directories)?;
        }
        let text = folder
            .to_str()
            .context("Unsupported project folder name.")?;
        // The CLI runs on JavaScript, which can encode a non-BMP character
        // as two hyphens. Also recognize the SDK's single-character encoding.
        let cli_name: String = text
            .encode_utf16()
            .map(|unit| {
                char::from_u32(u32::from(unit))
                    .filter(char::is_ascii_alphanumeric)
                    .unwrap_or('-')
            })
            .collect();
        let sdk_name: String = text
            .chars()
            .map(|character| {
                if character.is_ascii_alphanumeric() {
                    character
                } else {
                    '-'
                }
            })
            .collect();
        for name in [cli_name, sdk_name] {
            if name.len() <= PROJECT_PREFIX_LEN {
                select_directory(projects.join(name), &mut directories)?;
                continue;
            }
            // Versions of Claude Code and its SDK use different suffixes.
            // Validate the original cwd in each matching transcript below.
            let prefix = &name[..PROJECT_PREFIX_LEN];
            let entries = match fs::read_dir(&projects) {
                Ok(entries) => entries,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(error).context("Could not read Claude Code's projects directory.")
                }
            };
            for entry in entries.take(MAX_PROJECT_ENTRIES) {
                let entry = entry?;
                let name = entry.file_name();
                if name
                    .to_str()
                    .and_then(|name| name.strip_prefix(prefix))
                    .and_then(|suffix| suffix.strip_prefix('-'))
                    .is_some_and(|hash| {
                        !hash.is_empty() && hash.bytes().all(|b| b.is_ascii_alphanumeric())
                    })
                {
                    select_directory(entry.path(), &mut directories)?;
                }
            }
        }
        Ok(Self {
            folder,
            directories,
        })
    }

    fn list(&self, cursor: Option<&str>) -> Result<Value> {
        let cursor = cursor.map(list_cursor).transpose()?;
        let mut files = Vec::new();
        for directory in &self.directories {
            for entry in fs::read_dir(directory)
                .context("Could not read Claude Code sessions for this folder.")?
                .take(MAX_PROJECT_ENTRIES)
            {
                let entry = entry?;
                if let Some(transcript) = Transcript::try_from_path(entry.path())? {
                    files.push(transcript);
                }
            }
        }
        files.sort_unstable_by(|a, b| b.key().cmp(&a.key()));

        let mut ids = HashSet::new();
        let mut sessions = Vec::new();
        let mut next = None;
        let mut last = None;
        for file in files {
            if cursor.is_some_and(|cursor| file.key() >= cursor) || ids.contains(&file.id) {
                continue;
            }
            if let Some(summary) = file.summary(&self.folder)? {
                if sessions.len() == SESSION_PAGE {
                    next = last;
                    break;
                }
                last = Some(format!("{}:{}", file.updated, file.id));
                ids.insert(file.id);
                sessions.push(summary);
            }
        }
        Ok(json!({"sessions": sessions, "nextCursor": next}))
    }

    fn read(&self, id: &str, cursor: Option<&str>) -> Result<Page> {
        let mut found = None;
        for directory in &self.directories {
            let path = directory.join(format!("{id}.jsonl"));
            if let Some(transcript) = Transcript::try_from_path(path)? {
                if let Some(summary) = transcript.summary(&self.folder)? {
                    ensure!(
                        found.is_none(),
                        "More than one saved Claude Code session matches this ID."
                    );
                    found = Some((transcript, summary));
                }
            }
        }
        let (file, summary) =
            found.context("Claude Code session is unavailable in the selected folder.")?;
        let mut messages = file.messages(&self.folder)?;
        let end = match cursor {
            None => messages.len(),
            Some(id) => messages
                .iter()
                .position(|message| message.id() == id)
                .context("Claude Code session history changed. Reopen the session to reload it.")?,
        };
        let start = end.saturating_sub(MESSAGE_PAGE);
        let next = (start != 0).then(|| messages[start].id().to_owned());
        messages.truncate(end);
        Ok(Page {
            session: summary,
            entries: messages.split_off(start),
            next,
        })
    }
}

impl Transcript {
    fn try_from_path(path: PathBuf) -> Result<Option<Self>> {
        let Some(id) = path
            .file_stem()
            .and_then(|name| name.to_str())
            .filter(|name| valid_id(name))
        else {
            return Ok(None);
        };
        if path.extension().and_then(|extension| extension.to_str()) != Some("jsonl") {
            return Ok(None);
        }
        let metadata = match path.symlink_metadata() {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => return Ok(None),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(error).context("Could not access a local Claude Code transcript.")
            }
        };
        let updated = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|time| time.as_millis() as u64)
            .unwrap_or_default();
        Ok(Some(Self {
            id: id.to_owned(),
            path,
            updated,
        }))
    }

    fn key(&self) -> (u64, &str) {
        (self.updated, &self.id)
    }

    fn summary(&self, folder: &Path) -> Result<Option<Value>> {
        let mut file = match open_transcript(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(error).context("Could not read a local Claude Code transcript.")
            }
        };
        let bytes = file.metadata()?.len();
        let mut prefix = Vec::new();
        Read::by_ref(&mut file)
            .take(SUMMARY_BYTES)
            .read_to_end(&mut prefix)?;
        // Folder names can collide after punctuation is normalized. Only
        // expose metadata after checking the actual session ID and cwd.
        let scoped_record = |entry: &Value| {
            is_conversation(entry) && entry["isSidechain"] != true && entry["cwd"].is_string()
        };
        let mut scoped = entries(&prefix).find(scoped_record);
        if scoped.is_none() && bytes > SUMMARY_BYTES {
            // A first prompt can itself contain a multi-megabyte inline image.
            Read::by_ref(&mut file)
                .take(crate::output_images::MAX_ENCODED as u64 + SUMMARY_BYTES)
                .read_to_end(&mut prefix)?;
            scoped = entries(&prefix).find(scoped_record);
        }
        if !scoped.as_ref().is_some_and(|entry| {
            matches_session(entry, &self.id)
                && entry["cwd"]
                    .as_str()
                    .is_some_and(|cwd| same_folder(cwd, folder))
        }) {
            return Ok(None);
        }
        let first_prompt = entries(&prefix)
            .filter(|entry| entry["type"] == "user" && in_scope(entry, &self.id, folder))
            .filter_map(|entry| text_content(&entry, 150))
            .next();
        let suffix;
        let (tail, head) = if bytes > SUMMARY_BYTES {
            suffix = read_tail(&mut file, bytes, SUMMARY_BYTES)?;
            (suffix.as_slice(), prefix.as_slice())
        } else {
            (prefix.as_slice(), &[][..])
        };
        let heading = |key: &str| {
            entries(tail)
                .rev()
                .chain(entries(head).rev())
                .filter(|entry| in_scope(entry, &self.id, folder))
                .filter_map(|entry| entry[key].as_str().map(|text| short_text(text, 120)))
                .find(|text| !text.is_empty())
        };
        let title = heading("customTitle")
            .or_else(|| heading("aiTitle"))
            .or_else(|| heading("summary"))
            .or_else(|| first_prompt.clone())
            .unwrap_or_else(|| "Claude Code session".to_owned());
        Ok(Some(json!({
            "id": self.id,
            "harness": "claude",
            "title": title,
            "preview": first_prompt.unwrap_or_default(),
            "folder": folder,
            "updatedAt": self.updated / 1000,
            "source": "cli",
        })))
    }

    fn messages(&self, folder: &Path) -> Result<Vec<Entry>> {
        let transcript = transcript_bytes(&self.path)?;
        let chain = conversation_chain(
            entries(&transcript).filter(|entry| in_scope(entry, &self.id, folder)),
        );
        let mut history = self.normalize(folder, chain, None)?;
        // Keep parent links on the visible chain across pagination. Tool
        // results and child entries can sit between two conversation messages.
        let mut parent = None;
        for entry in &mut history {
            if entry.item["childId"].is_string() {
                continue;
            }
            if let Some(parent) = parent {
                entry.item["parentId"] = Value::String(parent);
            }
            parent = Some(entry.id().to_owned());
        }
        Ok(history)
    }

    fn normalize(
        &self,
        folder: &Path,
        chain: Vec<Value>,
        owner: Option<&str>,
    ) -> Result<Vec<Entry>> {
        let mut items = Vec::new();
        let mut tools = HashMap::<String, String>::new();
        let mut children = HashSet::new();
        let mut turn = String::new();
        for entry in chain {
            let Some(id) = entry["uuid"].as_str() else {
                continue;
            };
            if !is_conversation(&entry)
                || entry["isMeta"] == true
                || entry["isCompactSummary"] == true
            {
                continue;
            }
            let kind = entry["type"].as_str().unwrap_or_default();
            let content = &entry["message"]["content"];
            let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
            let mut parts = media::message_blocks(content);
            if parts
                .iter()
                .any(|part| matches!(part.content, Content::Image { .. }))
            {
                parts.retain(|part| match &part.content {
                    Content::Text(text) => visible_text(text),
                    Content::Image { .. } => true,
                });
            } else {
                parts.clear();
            }
            let text = text_content(&entry, 12_000);
            if kind == "user" && (text.is_some() || !parts.is_empty()) || turn.is_empty() {
                turn = id.into();
            }
            if text.is_some() || !parts.is_empty() {
                items.push(Entry::new(
                    json!({"id":id,"kind":kind,"text":text}),
                    &turn,
                    parts,
                ));
            }
            let result_count = blocks
                .iter()
                .filter(|block| block["type"] == "tool_result")
                .count();
            for (slot, block) in blocks
                .iter()
                .enumerate()
                .take(crate::output_images::MAX_PARTS_PER_ITEM)
            {
                if block["type"] == "tool_use" {
                    if let (Some(tool), Some(name)) = (block["id"].as_str(), block["name"].as_str())
                    {
                        tools.insert(tool.into(), name.into());
                    }
                }
                if block["type"] != "tool_result" {
                    continue;
                }
                let Some(tool_id) = block["tool_use_id"].as_str() else {
                    continue;
                };
                let tool = tools
                    .get(tool_id)
                    .map(String::as_str)
                    .unwrap_or("Tool result");
                let preview = matches!(
                    tool,
                    "mcp__workspace_artifacts__preview_diagram"
                        | "mcp__workspace_artifacts__preview_diagram_png"
                );
                let content = &block["content"];
                let parts = if preview && block["is_error"] != true {
                    media::preview_parts(content)
                } else {
                    media::blocks(content)
                };
                if !parts.is_empty() {
                    items.push(Entry::new(
                        json!({
                            "id":format!("{id}:tool:{slot}"),"kind":"activity","title":tool,
                            "state":if block["is_error"] == true { "Failed" } else { "Done" },
                        }),
                        &turn,
                        parts,
                    ));
                }
                if owner.is_none() && result_count == 1 && matches!(tool, "Agent" | "Task") {
                    let agent = entry["toolUseResult"]["agentId"]
                        .as_str()
                        .or_else(|| entry["tool_use_result"]["agentId"].as_str());
                    if let Some(agent) = agent.filter(|id| {
                        valid_agent_id(id) && children.len() < 16 && children.insert(id.to_string())
                    }) {
                        if let Some(child) = self.child(folder, agent)? {
                            items.push(Entry::new(json!({"id":format!("child:{agent}"),"kind":"subagent","name":agent,
                                "state":if block["is_error"] == true { "Failed" } else { "Done" },
                            }), &turn, Vec::new()));
                            items.extend(child);
                        }
                    }
                }
            }
        }
        if let Some(owner) = owner {
            let mut parent = None;
            for item in &mut items {
                item.item["id"] = json!(format!("{owner}:{}", item.id()));
                item.item["childId"] = json!(owner);
                if let Some(parent) = parent {
                    item.item["parentId"] = Value::String(parent);
                }
                parent = Some(item.id().to_owned());
                item.turn = format!("{owner}:{}", item.turn);
            }
        }
        Ok(items)
    }

    fn child(&self, folder: &Path, agent: &str) -> Result<Option<Vec<Entry>>> {
        let directory = self.path.with_extension("").join("subagents");
        let Some(parent) = directory.parent() else {
            return Ok(None);
        };
        if ![parent, directory.as_path()].iter().all(|path| {
            path.symlink_metadata()
                .is_ok_and(|metadata| metadata.is_dir())
        }) {
            return Ok(None);
        }
        let path = directory.join(format!("agent-{agent}.jsonl"));
        let Ok(bytes) = transcript_bytes(&path) else {
            return Ok(None);
        };
        let scoped = |entry: &Value| {
            entry["isSidechain"] == true
                && entry["sessionId"] == self.id
                && entry["agentId"] == agent
                && entry["cwd"]
                    .as_str()
                    .is_none_or(|cwd| same_folder(cwd, folder))
        };
        let chain = conversation_chain(entries(&bytes).filter(scoped));
        if chain.is_empty() {
            return Ok(None);
        }
        Ok(Some(self.normalize(
            folder,
            chain,
            Some(&format!("child:{agent}")),
        )?))
    }
}

fn valid_agent_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn open_transcript(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Expected a regular transcript file.",
        ));
    }
    Ok(file)
}

fn transcript_bytes(path: &Path) -> Result<Vec<u8>> {
    let mut file = open_transcript(path).context("Could not read the Claude Code transcript.")?;
    let bytes = file.metadata()?.len();
    read_tail(&mut file, bytes, MAX_TRANSCRIPT_BYTES)
}

fn conversation_chain(entries: impl Iterator<Item = Value>) -> Vec<Value> {
    let nodes = entries
        .filter(|entry| {
            matches!(
                entry["type"].as_str(),
                Some("user" | "assistant" | "progress" | "system" | "attachment")
            ) && entry["uuid"].as_str().is_some_and(valid_id)
        })
        .collect::<Vec<_>>();
    if !nodes.iter().any(|entry| entry["parentUuid"].is_string()) {
        return nodes;
    }
    // A rewind can leave abandoned branches beside the current one.
    let by_id = nodes
        .iter()
        .enumerate()
        .map(|(index, entry)| (entry["uuid"].as_str().unwrap(), index))
        .collect::<HashMap<_, _>>();
    let mut seen = HashSet::new();
    let mut indices = Vec::new();
    let mut index = nodes.iter().rposition(is_conversation);
    while let Some(current) = index.filter(|value| seen.insert(*value)) {
        indices.push(current);
        let parent = nodes[current]["parentUuid"]
            .as_str()
            .or_else(|| nodes[current]["logicalParentUuid"].as_str());
        index = parent.and_then(|parent| by_id.get(parent).copied());
    }
    drop(by_id);
    let mut nodes = nodes.into_iter().map(Some).collect::<Vec<_>>();
    indices
        .into_iter()
        .rev()
        .filter_map(|index| nodes[index].take())
        .collect()
}

fn select_directory(path: PathBuf, result: &mut Vec<PathBuf>) -> Result<()> {
    if result.contains(&path) {
        return Ok(());
    }
    match path.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => result.push(path),
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error).context("Could not access the Claude Code project history.")
        }
    }
    Ok(())
}

fn valid_project_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn list_cursor(cursor: &str) -> Result<(u64, &str)> {
    let (updated, id) = cursor
        .split_once(':')
        .context("Invalid Claude Code session cursor.")?;
    ensure!(valid_id(id), "Invalid Claude Code session cursor.");
    Ok((
        updated
            .parse()
            .context("Invalid Claude Code session cursor.")?,
        id,
    ))
}

fn same_folder(path: &str, folder: &Path) -> bool {
    let path = Path::new(path);
    path == folder || (path.is_absolute() && path.canonicalize().is_ok_and(|path| path == folder))
}

fn read_tail(file: &mut File, bytes: u64, limit: u64) -> Result<Vec<u8>> {
    let start = bytes.saturating_sub(limit);
    file.seek(SeekFrom::Start(start))?;
    let mut tail = Vec::new();
    file.take(bytes - start).read_to_end(&mut tail)?;
    if start != 0 {
        let first_line = tail
            .iter()
            .position(|&byte| byte == b'\n')
            .map(|index| index + 1)
            .unwrap_or(tail.len());
        tail.drain(..first_line);
    }
    Ok(tail)
}

fn entries(bytes: &[u8]) -> impl DoubleEndedIterator<Item = Value> + '_ {
    bytes
        .split(|&byte| byte == b'\n')
        .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
}

fn is_conversation(entry: &Value) -> bool {
    matches!(entry["type"].as_str(), Some("user" | "assistant"))
}

fn matches_session(entry: &Value, id: &str) -> bool {
    entry["sessionId"]
        .as_str()
        .is_none_or(|value| value.eq_ignore_ascii_case(id))
}

fn in_scope(entry: &Value, id: &str, folder: &Path) -> bool {
    matches_session(entry, id)
        && entry["isSidechain"] != true
        && entry["teamName"].is_null()
        && entry["cwd"]
            .as_str()
            .is_none_or(|cwd| same_folder(cwd, folder))
}

fn short_text(text: &str, limit: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(limit)
        .collect()
}

fn visible_text(block: &str) -> bool {
    let trimmed = block.trim();
    !trimmed.is_empty()
        && !["<local-command-", "<command-name>", "<system-reminder>"]
            .iter()
            .any(|prefix| trimmed.starts_with(prefix))
}

fn text_content(entry: &Value, limit: usize) -> Option<String> {
    if entry["isMeta"] == true || entry["isCompactSummary"] == true {
        return None;
    }
    let value = &entry["message"]["content"];
    let blocks = match value {
        Value::String(text) => vec![text.as_str()],
        Value::Array(items) => items
            .iter()
            .filter(|item| item["type"] == "text")
            .filter_map(|item| item["text"].as_str())
            .collect(),
        _ => return None,
    };
    let mut output = String::new();
    for block in blocks {
        if !visible_text(block) {
            continue;
        }
        if !output.is_empty() {
            output.push('\n');
        }
        let clean = crate::output_images::redact_inline_markdown(block);
        let block = clean.as_deref().unwrap_or(block);
        let mut end = block.len().min(limit.saturating_sub(output.len()));
        while !block.is_char_boundary(end) {
            end -= 1;
        }
        output.push_str(&block[..end]);
        if end != block.len() {
            output.push('…');
            break;
        }
    }
    (!output.is_empty()).then_some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Write,
        sync::atomic::{AtomicUsize, Ordering},
    };

    struct Fixture {
        root: PathBuf,
        config: PathBuf,
        folder: PathBuf,
        bucket: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let root = env::temp_dir().join(format!(
                "repo-workspace-claude-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let folder = root.join("example-project");
            fs::create_dir_all(&folder).unwrap();
            let folder = folder.canonicalize().unwrap();
            let config = root.join("config");
            let name: String = folder
                .to_str()
                .unwrap()
                .chars()
                .map(|character| {
                    if character.is_ascii_alphanumeric() {
                        character
                    } else {
                        '-'
                    }
                })
                .collect();
            let bucket = config.join("projects").join(name);
            fs::create_dir_all(&bucket).unwrap();
            Self {
                root,
                config,
                folder,
                bucket,
            }
        }

        fn project(&self) -> Project {
            Project::new(&self.folder, &self.config, None).unwrap()
        }

        fn transcript(&self, id: &str, values: &[Value]) {
            write_transcript(&self.bucket.join(format!("{id}.jsonl")), values);
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn id(number: usize) -> String {
        format!("12345678-1234-4123-8123-{number:012x}")
    }

    fn write_transcript(path: &Path, values: &[Value]) {
        let mut file = File::create(path).unwrap();
        for value in values {
            writeln!(file, "{value}").unwrap();
        }
    }

    fn message(
        session: &str,
        cwd: &Path,
        node: usize,
        parent: Option<usize>,
        kind: &str,
        text: Value,
    ) -> Value {
        json!({
            "type": kind, "cwd": cwd, "sessionId": session,
            "uuid": id(node), "parentUuid": parent.map(id),
            "message": {"role": kind, "content": text}
        })
    }

    #[test]
    fn listing_checks_the_transcript_worktree_and_session_id() {
        let fixture = Fixture::new();
        let other = fixture.root.join("example_project");
        fs::create_dir(&other).unwrap();
        let chosen = id(1);
        let foreign = id(2);
        let mismatch = id(3);
        fixture.transcript(
            &chosen,
            &[
                message(
                    &chosen,
                    &fixture.folder,
                    100,
                    None,
                    "user",
                    json!("Describe the setup."),
                ),
                json!({"type":"custom-title","sessionId":chosen,"customTitle":"Example setup"}),
            ],
        );
        // These names share one on-disk bucket after encoding punctuation.
        fixture.transcript(
            &foreign,
            &[message(
                &foreign,
                &other,
                200,
                None,
                "user",
                json!("A different project's prompt."),
            )],
        );
        fixture.transcript(
            &mismatch,
            &[message(
                &foreign,
                &fixture.folder,
                300,
                None,
                "user",
                json!("A copied transcript."),
            )],
        );
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            fixture.bucket.join(format!("{chosen}.jsonl")),
            fixture.bucket.join(format!("{}.jsonl", id(4))),
        )
        .unwrap();

        let project = fixture.project();
        let list = project.list(None).unwrap();
        assert_eq!(list["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(list["sessions"][0]["id"], chosen);
        assert_eq!(list["sessions"][0]["title"], "Example setup");
        assert_eq!(list["sessions"][0]["preview"], "Describe the setup.");
        assert!(project.read(&foreign, None).is_err());
        assert!(project.read(&mismatch, None).is_err());
        assert!(!valid_id("../../another-session.jsonl"));
    }

    #[test]
    fn history_pages_the_current_branch_and_ignores_tool_results() {
        let fixture = Fixture::new();
        let session = id(1);
        let mut messages = vec![
            message(
                &session,
                &fixture.folder,
                1,
                None,
                "user",
                json!("First prompt"),
            ),
            message(
                &session,
                &fixture.folder,
                40,
                Some(1),
                "assistant",
                json!("Abandoned answer"),
            ),
            message(
                &session,
                &fixture.folder,
                41,
                Some(40),
                "user",
                json!("Abandoned follow-up"),
            ),
        ];
        for node in 2..=34 {
            messages.push(message(
                &session,
                &fixture.folder,
                node,
                Some(node - 1),
                if node % 2 == 0 { "assistant" } else { "user" },
                json!([{"type":"text","text":format!("Message {node}")}]),
            ));
        }
        messages.push(message(
            &session,
            &fixture.folder,
            35,
            Some(34),
            "user",
            json!([{"type":"tool_result","content":"Tool result"}]),
        ));
        fixture.transcript(&session, &messages);
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(fixture.bucket.join(format!("{session}.jsonl")))
            .unwrap();
        writeln!(file, "malformed record").unwrap();

        let project = fixture.project();
        let latest = project.read(&session, None).unwrap().preview();
        let rows = latest["messages"].as_array().unwrap();
        assert_eq!(rows.len(), MESSAGE_PAGE);
        assert_eq!(rows[0]["text"], "Message 11");
        assert_eq!(rows[MESSAGE_PAGE - 1]["text"], "Message 34");
        let cursor = latest["nextCursor"].as_str().unwrap();
        let older = project.read(&session, Some(cursor)).unwrap().preview();
        let rows = older["messages"].as_array().unwrap();
        assert_eq!(rows.len(), 10);
        assert_eq!(rows[0]["text"], "First prompt");
        assert_eq!(rows[9]["text"], "Message 10");
        assert!(older["nextCursor"].is_null());
    }

    #[test]
    fn discovery_pages_local_files_and_honors_a_configured_bucket() {
        let fixture = Fixture::new();
        let custom = fixture.config.join("projects/configured_project");
        fs::create_dir(&custom).unwrap();
        for number in 1..=SESSION_PAGE + 1 {
            let session = id(number);
            write_transcript(
                &custom.join(format!("{session}.jsonl")),
                &[message(
                    &session,
                    &fixture.folder,
                    1,
                    None,
                    "user",
                    json!("Local conversation"),
                )],
            );
        }
        assert!(fixture.project().list(None).unwrap()["sessions"]
            .as_array()
            .unwrap()
            .is_empty());
        let project =
            Project::new(&fixture.folder, &fixture.config, Some("configured_project")).unwrap();
        let latest = project.list(None).unwrap();
        let rows = latest["sessions"].as_array().unwrap();
        assert_eq!(rows.len(), SESSION_PAGE);
        let older = project.list(latest["nextCursor"].as_str()).unwrap();
        assert_eq!(older["sessions"].as_array().unwrap().len(), 1);
        assert!(!rows
            .iter()
            .any(|row| row["id"] == older["sessions"][0]["id"]));
        assert!(older["nextCursor"].is_null());
        assert!(project.list(Some("malformed")).is_err());
    }
}
