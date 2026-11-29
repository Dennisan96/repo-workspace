use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const MAX_SOURCE_BYTES: usize = 256 * 1024;
const MAX_SOURCE_LINES: usize = 5000;
const MAX_LINE_BYTES: usize = 8000;

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    commit: Option<String>,
    digest: String,
    committed: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    path: String,
    revision: Revision,
    text: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    source: Source,
    start_line: usize,
    end_line: usize,
    symbol: Option<String>,
}

fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|part| !matches!(part, "" | "." | "..") && !part.eq_ignore_ascii_case(".git"))
}

fn worktree_file(folder: &Path, path: &str) -> Result<PathBuf> {
    ensure!(
        valid_path(path),
        "Enter a file path relative to the session folder."
    );
    let mut file = folder.to_owned();
    ensure!(
        folder.canonicalize()? == folder,
        "The session folder has moved."
    );
    for component in path.split('/') {
        file.push(component);
        let metadata = fs::symlink_metadata(&file)
            .context("This file is unavailable in the session folder.")?;
        ensure!(
            !metadata.is_symlink(),
            "Choose a file inside the session folder without symbolic links."
        );
    }
    ensure!(
        file.is_file(),
        "Choose a regular file inside the session folder."
    );
    Ok(file)
}

fn read_limited(reader: impl Read, max_bytes: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn git(folder: &Path, args: &[&str], max_bytes: usize) -> Result<Vec<u8>> {
    let mut command = Command::new("git");
    for (key, _) in std::env::vars_os().filter(|(key, _)| key.to_string_lossy().starts_with("GIT_"))
    {
        command.env_remove(key);
    }
    let mut process = command
        .args(["--no-replace-objects", "--no-optional-locks"])
        .args(["-c", "core.fsmonitor=false", "-c", "protocol.allow=never"])
        .args(args)
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .current_dir(folder)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let output = read_limited(process.stdout.take().unwrap(), max_bytes);
    if !matches!(&output, Ok(bytes) if bytes.len() <= max_bytes) {
        let _ = process.kill();
        process.wait()?;
        return output;
    }
    ensure!(
        process.wait()?.success(),
        "The requested Git source is unavailable."
    );
    output
}

fn commit_id(commit: &str) -> bool {
    matches!(commit.len(), 40 | 64) && commit.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn git_line(folder: &Path, args: &[&str]) -> Result<String> {
    let line = String::from_utf8(git(folder, args, 4096)?)?;
    Ok(line.strip_suffix('\n').unwrap_or(&line).to_owned())
}

fn committed_file(folder: &Path, path: &str, commit: &str) -> Result<Vec<u8>> {
    ensure!(valid_path(path) && commit_id(commit), "Invalid Git source.");
    ensure!(
        folder.canonicalize()? == folder,
        "The session folder has moved."
    );
    let prefix = git_line(folder, &["rev-parse", "--show-prefix"])?;
    let entry = format!("{commit}:{prefix}{path}");
    git(folder, &["cat-file", "blob", &entry], MAX_SOURCE_BYTES)
}

pub fn list_files(folder: &Path) -> Result<Vec<String>> {
    ensure!(
        folder.canonicalize()? == folder,
        "The session folder has moved."
    );
    let bytes = git(
        folder,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        MAX_SOURCE_BYTES,
    )
    .unwrap_or_default();
    let mut paths: Vec<_> = bytes
        .split_inclusive(|byte| *byte == 0)
        .filter_map(|entry| std::str::from_utf8(entry.strip_suffix(&[0])?).ok())
        .filter(|path| valid_path(path))
        .take(2500)
        .map(str::to_owned)
        .collect();
    paths.sort_unstable();
    paths.dedup();
    Ok(paths)
}

pub fn inspect(folder: &Path, path: &str) -> Result<Source> {
    let bytes = read_limited(File::open(worktree_file(folder, path)?)?, MAX_SOURCE_BYTES)?;
    ensure!(
        bytes.len() <= MAX_SOURCE_BYTES && !bytes.contains(&0),
        "Choose a UTF-8 text file up to 256 KiB."
    );
    let text = String::from_utf8(bytes).context("Choose a UTF-8 text file.")?;
    ensure!(
        !text.is_empty()
            && text.lines().count() <= MAX_SOURCE_LINES
            && text.lines().all(|line| line.len() <= MAX_LINE_BYTES),
        "Choose a nonempty source file with up to 5,000 lines and 8,000 bytes per line."
    );
    let commit = git_line(folder, &["rev-parse", "--verify", "HEAD^{commit}"])
        .ok()
        .filter(|id| commit_id(id));
    let committed = commit.as_ref().is_some_and(|id| {
        committed_file(folder, path, id).is_ok_and(|original| original == text.as_bytes())
    });
    let digest = digest(text.as_bytes());
    Ok(Source {
        path: path.into(),
        revision: Revision {
            commit,
            digest,
            committed,
        },
        text,
    })
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn identifier(c: char) -> bool {
    c == '_' || c.is_alphanumeric()
}

fn has_symbol(line: &str, symbol: &str) -> bool {
    line.match_indices(symbol).any(|(start, _)| {
        !line[..start].chars().next_back().is_some_and(identifier)
            && !line[start + symbol.len()..]
                .chars()
                .next()
                .is_some_and(identifier)
    })
}

impl Evidence {
    fn location(&self) -> String {
        let range = if self.start_line == self.end_line {
            self.start_line.to_string()
        } else {
            format!("{}–{}", self.start_line, self.end_line)
        };
        let path = &self.source.path;
        self.symbol.as_ref().map_or_else(
            || format!("{path}:{range}"),
            |symbol| format!("{path}:{range} ({symbol})"),
        )
    }

    fn citation(&self, id: &str, kind: &str) -> String {
        let revision = &self.source.revision;
        let identity = if revision.committed {
            revision.commit.as_deref().unwrap_or(&revision.digest)
        } else {
            &revision.digest
        };
        let label = format!("{kind} · {} ({})", self.location(), &identity[..12]);
        let escaped: String = label
            .chars()
            .flat_map(|c| {
                let escape = matches!(
                    c,
                    '\\' | '[' | ']' | '`' | '*' | '_' | '<' | '>' | '&' | '~'
                );
                escape.then_some('\\').into_iter().chain(std::iter::once(c))
            })
            .collect();
        format!("[{escaped}](repo-evidence:{id})")
    }

    fn page(&self, start: usize) -> Result<(Vec<&str>, Option<usize>)> {
        ensure!(
            (self.start_line..=self.end_line).contains(&start),
            "Start within the captured line range."
        );
        let mut count = 0;
        let mut lines = Vec::new();
        for line in self
            .source
            .text
            .lines()
            .skip(start - 1)
            .take(self.end_line - start + 1)
        {
            count += line.len() + 1;
            if count > 12_000 || lines.len() == 80 {
                break;
            }
            lines.push(line);
        }
        let next = start + lines.len();
        Ok((lines, (next <= self.end_line).then_some(next)))
    }
}

pub fn capture(
    db: &Connection,
    folder: &Path,
    path: &str,
    revision: &Revision,
    start_line: Option<usize>,
    end_line: Option<usize>,
    symbol: Option<String>,
) -> Result<Value> {
    let source = inspect(folder, path)?;
    ensure!(
        source.revision == *revision,
        "The file or Git revision changed. Inspect the file again before attaching it."
    );
    let total = source.text.lines().count();
    let start_line = start_line.unwrap_or(1);
    let end_line = end_line.unwrap_or(total);
    ensure!(
        start_line > 0 && start_line <= end_line && end_line <= total,
        "Choose lines within the inspected file."
    );
    if let Some(symbol) = &symbol {
        ensure!(
            !symbol.is_empty() && symbol.len() <= 120 && symbol.chars().all(identifier),
            "Enter an identifier to cite as a symbol."
        );
        ensure!(
            source
                .text
                .lines()
                .skip(start_line - 1)
                .take(end_line - start_line + 1)
                .any(|line| has_symbol(line, symbol)),
            "The chosen line range does not contain that symbol."
        );
    }
    let evidence = Evidence {
        source,
        start_line,
        end_line,
        symbol,
    };
    let snapshot = serde_json::to_string(&evidence)?;
    let id = digest(snapshot.as_bytes());
    db.execute(
        "INSERT OR IGNORE INTO code_evidence(id, snapshot) VALUES (?,?)",
        [&id, &snapshot],
    )?;
    let kind = if revision.committed {
        "Verified current behavior"
    } else {
        "Working copy"
    };
    let excerpt = evidence
        .source
        .text
        .lines()
        .skip(start_line - 1)
        .take((end_line - start_line + 1).min(6))
        .collect::<Vec<_>>()
        .join("\n");
    let preview: String = excerpt.chars().take(1800).collect();
    let excerpt = if preview.len() < excerpt.len() || end_line - start_line >= 6 {
        format!("{preview}\n…")
    } else {
        preview
    };
    Ok(json!({"id":id,"label":format!("{} · {kind}", evidence.location()), "excerpt":excerpt}))
}

fn lookup(db: &Connection, id: &str) -> Result<Evidence> {
    ensure!(id.len() == 64 && commit_id(id), "Invalid code evidence ID.");
    let saved: Option<String> = db
        .query_row(
            "SELECT snapshot FROM code_evidence WHERE id=?",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    let saved = saved.ok_or_else(|| anyhow!("This code capture is unavailable in this chat."))?;
    Ok(serde_json::from_str(&saved)?)
}

pub fn for_agent(db: &Connection, id: &str, from_line: Option<usize>) -> Result<Value> {
    let evidence = lookup(db, id)?;
    let from_line = from_line.unwrap_or(evidence.start_line);
    let (lines, next_line) = evidence.page(from_line)?;
    let verified = evidence.source.revision.committed;
    Ok(json!({
        "path":evidence.source.path, "symbol":evidence.symbol,
        "startLine":evidence.start_line, "endLine":evidence.end_line,
        "fromLine":from_line, "lines":lines, "nextLine":next_line,
        "provenance":if verified { "verified_at_capture" } else { "working_copy" },
        "revision":evidence.source.revision,
        "citation":evidence.citation(id, if verified { "Verified current behavior" } else { "Working copy" }),
        "proposalContextCitation":evidence.citation(id, "Proposed change context"),
    }))
}

pub fn open(db: &Connection, folder: Option<&Path>, id: &str) -> Result<Value> {
    let evidence = lookup(db, id)?;
    let revision = &evidence.source.revision;
    let path = &evidence.source.path;
    let available = folder.is_some_and(|folder| {
        let bytes = if let Some(commit) = revision.commit.as_deref().filter(|_| revision.committed)
        {
            committed_file(folder, path, commit)
        } else {
            worktree_file(folder, path)
                .and_then(|path| read_limited(File::open(path)?, MAX_SOURCE_BYTES))
        };
        bytes.is_ok_and(|bytes| digest(&bytes) == revision.digest)
    });
    Ok(json!({"evidence":evidence,"sourceAvailable":available}))
}
