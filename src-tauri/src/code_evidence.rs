use crate::{repo_markdown::Repository, workspace::require_folder};
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::Read,
    path::Path,
    process::{Command, Stdio},
};

pub mod audit;
pub mod upkeep;

const MAX_SOURCE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SOURCE_LINES: usize = 50_000;
const MAX_LINE_BYTES: usize = 64 * 1024;
const MAX_SNAPSHOT_BYTES: usize = 6 * MAX_SOURCE_BYTES + 16_384;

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

const MAX_SUMMARY_CHARS: usize = 64;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    source: Source,
    start_line: usize,
    end_line: usize,
    symbol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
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
    ensure!(
        line.len() <= 4096,
        "The requested Git metadata is too large."
    );
    Ok(line.strip_suffix('\n').unwrap_or(&line).to_owned())
}

fn committed_file(folder: &Path, path: &str, commit: &str) -> Result<Vec<u8>> {
    ensure!(valid_path(path) && commit_id(commit), "Invalid Git source.");
    ensure!(
        folder.canonicalize()? == folder,
        "The session folder has moved."
    );
    let prefix = git_line(folder, &["rev-parse", "--show-prefix"])?;
    let commit_spec = format!("{commit}^{{commit}}");
    ensure!(
        git_line(folder, &["rev-parse", "--verify", &commit_spec])?.eq_ignore_ascii_case(commit),
        "The cited Git object is not the requested commit."
    );
    let entry = format!("{prefix}{path}");
    let tree = git(
        folder,
        &[
            "--literal-pathspecs",
            "ls-tree",
            "-z",
            "--full-tree",
            commit,
            "--",
            &entry,
        ],
        4096,
    )?;
    let tree = std::str::from_utf8(&tree)?;
    let (metadata, name) = tree
        .split_once('\t')
        .context("The cited Git file is unavailable.")?;
    ensure!(
        name.strip_suffix('\0') == Some(entry.as_str()),
        "The cited Git file is unavailable."
    );
    let (mode, object) = metadata
        .split_once(" blob ")
        .context("The cited Git file is unavailable.")?;
    ensure!(
        matches!(mode, "100644" | "100755") && commit_id(object),
        "The cited Git source must be a regular file."
    );
    git(folder, &["cat-file", "blob", object], MAX_SOURCE_BYTES)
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

fn working_bytes(repo: EvidenceRepo<'_>, path: &str) -> Result<Vec<u8>> {
    read_working(repo, path)?.context("This file is unavailable in the session folder.")
}

fn read_working(repo: EvidenceRepo<'_>, path: &str) -> Result<Option<Vec<u8>>> {
    ensure!(
        valid_path(path),
        "Enter a file path relative to the session folder."
    );
    let identity = repo
        .identity
        .context("The session folder is unavailable or has changed.")?;
    let repository = Repository::open(repo.path, identity)?;
    repository.path()?;
    let bytes = repository.read_regular(path, MAX_SOURCE_BYTES)?;
    repository.path()?;
    Ok(bytes)
}

fn source_text(bytes: Vec<u8>) -> Result<String> {
    ensure!(
        bytes.len() <= MAX_SOURCE_BYTES,
        "The source exceeds {MAX_SOURCE_BYTES} bytes."
    );
    ensure!(
        !bytes.contains(&0),
        "Choose a UTF-8 text file without NUL bytes."
    );
    let text = String::from_utf8(bytes).context("Choose a UTF-8 text file.")?;
    ensure!(
        text.lines().count() <= MAX_SOURCE_LINES
            && text.lines().all(|line| line.len() <= MAX_LINE_BYTES),
        "Choose a source file with up to {MAX_SOURCE_LINES} lines and {MAX_LINE_BYTES} bytes per line."
    );
    Ok(text)
}

pub fn inspect(repo: EvidenceRepo<'_>, path: &str) -> Result<Source> {
    let text = source_text(working_bytes(repo, path)?)?;
    ensure!(!text.is_empty(), "Choose a nonempty source file.");
    let folder = repo
        .source_folder()
        .context("The session folder is unavailable or has changed.")?;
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

fn normalize_summary(summary: Option<String>) -> Result<Option<String>> {
    let Some(raw) = summary else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    ensure!(
        !trimmed.chars().any(char::is_control),
        "Citation summary must be a single line of plain text."
    );
    ensure!(
        !trimmed.contains('·'),
        "Citation summary cannot contain the '·' separator."
    );
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    ensure!(
        collapsed.chars().count() <= MAX_SUMMARY_CHARS,
        "Citation summary must be at most {MAX_SUMMARY_CHARS} characters."
    );
    Ok(Some(collapsed))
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

    fn citation_label(&self, kind: &str) -> String {
        let revision = &self.source.revision;
        let identity = if revision.committed {
            revision.commit.as_deref().unwrap_or(&revision.digest)
        } else {
            &revision.digest
        };
        match self.summary.as_deref() {
            Some(summary) => format!(
                "{kind} · {summary} · {} ({})",
                self.location(),
                &identity[..12]
            ),
            None => format!("{kind} · {} ({})", self.location(), &identity[..12]),
        }
    }

    fn escaped_citation_label(&self, kind: &str) -> String {
        self.citation_label(kind)
            .chars()
            .flat_map(|c| {
                let escape = matches!(
                    c,
                    '\\' | '[' | ']' | '`' | '*' | '_' | '<' | '>' | '&' | '~'
                );
                escape.then_some('\\').into_iter().chain(std::iter::once(c))
            })
            .collect()
    }

    fn citation(&self, id: &str, kind: &str) -> String {
        let escaped = self.escaped_citation_label(kind);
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
            // Include one complete line even when it exceeds the usual page budget.
            if !lines.is_empty() && (count > 12_000 || lines.len() == 80) {
                break;
            }
            lines.push(line);
        }
        let next = start + lines.len();
        Ok((lines, (next <= self.end_line).then_some(next)))
    }
    fn provenance_label(&self) -> String {
        let rev = &self.source.revision;
        if rev.committed {
            if let Some(commit) = &rev.commit {
                return format!("Git commit {commit}");
            }
        }
        let mut label = format!("Working copy · Snapshot {}", &rev.digest[..12]);
        if let Some(commit) = &rev.commit {
            label.push_str(&format!(" · Base {}", &commit[..12]));
        }
        label
    }

    fn excerpt(&self, max_lines: usize, max_chars: usize) -> String {
        let range_len = self.end_line - self.start_line + 1;
        let joined = self
            .source
            .text
            .lines()
            .skip(self.start_line - 1)
            .take(range_len.min(max_lines))
            .collect::<Vec<_>>()
            .join("\n");
        let preview: String = joined.chars().take(max_chars).collect();
        if preview.len() < joined.len() || range_len > max_lines {
            format!("{preview}\n…")
        } else {
            preview
        }
    }
}

#[derive(Clone, Copy)]
pub struct EvidenceRepo<'a> {
    pub path: &'a Path,
    pub identity: Option<&'a str>,
}

impl<'a> EvidenceRepo<'a> {
    fn source_folder(self) -> Option<&'a Path> {
        require_folder(self.path, self.identity?).ok()?;
        Some(self.path)
    }
}

fn validate_and_store(
    db: &Connection,
    folder: &Path,
    source: Source,
    start_line: Option<usize>,
    end_line: Option<usize>,
    symbol: Option<String>,
    summary: Option<String>,
) -> Result<(String, Evidence)> {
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
    let summary = normalize_summary(summary)?;
    let evidence = Evidence {
        source,
        start_line,
        end_line,
        symbol,
        summary,
    };
    let tx = db.unchecked_transaction()?;
    let id = store_evidence(&tx, folder, &evidence)?;
    tx.commit()?;
    Ok((id, evidence))
}

fn store_evidence(db: &Connection, folder: &Path, evidence: &Evidence) -> Result<String> {
    let snapshot = serde_json::to_string(evidence)?;
    let id = digest(snapshot.as_bytes());
    db.execute(
        "INSERT OR IGNORE INTO code_evidence(id, snapshot) VALUES (?,?)",
        [&id, &snapshot],
    )?;
    db.execute(
        "INSERT OR IGNORE INTO repo_code_evidence(repo_path, evidence_id) VALUES (?,?)",
        [
            folder.to_str().context("Folder name is not valid UTF-8")?,
            &id,
        ],
    )?;
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
pub fn capture(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    path: &str,
    revision: &Revision,
    start_line: Option<usize>,
    end_line: Option<usize>,
    symbol: Option<String>,
    summary: Option<String>,
) -> Result<Value> {
    let source = inspect(repo, path)?;
    let folder = repo.path;
    ensure!(
        source.revision == *revision,
        "The file or Git revision changed. Inspect the file again before attaching it."
    );
    let (id, evidence) =
        validate_and_store(db, folder, source, start_line, end_line, symbol, summary)?;
    let kind = if evidence.source.revision.committed {
        "Verified current behavior"
    } else {
        "Working copy"
    };
    let excerpt = evidence.excerpt(6, 1800);
    Ok(json!({"id":id,"label":format!("{} · {kind}", evidence.location()), "summary":evidence.summary, "excerpt":excerpt}))
}

pub fn capture_for_agent(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
    symbol: Option<String>,
    summary: Option<String>,
) -> Result<Value> {
    let source = inspect(repo, path)?;
    let folder = repo.path;
    let (id, evidence) =
        validate_and_store(db, folder, source, start_line, end_line, symbol, summary)?;
    let mut payload = agent_payload(&evidence, &id, evidence.start_line)?;
    payload["id"] = json!(id);
    if let Some(url) = remote_permalink_for_evidence(folder, &evidence) {
        payload["remoteUrl"] = json!(url);
    }
    Ok(payload)
}

fn lookup(db: &Connection, repo: &Path, id: &str) -> Result<Evidence> {
    ensure!(id.len() == 64 && commit_id(id), "Invalid code evidence ID.");
    let saved: Option<String> = db
        .query_row(
            "SELECT snapshot FROM repo_code_evidence JOIN code_evidence ON evidence_id=id
             WHERE repo_path=? AND id=? AND length(CAST(snapshot AS BLOB)) <= ?",
            rusqlite::params![
                repo.to_str().context("Folder name is not valid UTF-8")?,
                id,
                MAX_SNAPSHOT_BYTES
            ],
            |row| row.get(0),
        )
        .optional()?;
    let saved =
        saved.ok_or_else(|| anyhow!("This code capture is unavailable in this repository."))?;
    Ok(serde_json::from_str(&saved)?)
}

fn agent_payload(evidence: &Evidence, id: &str, from_line: usize) -> Result<Value> {
    let (lines, next_line) = evidence.page(from_line)?;
    let verified = evidence.source.revision.committed;
    Ok(json!({
        "path":evidence.source.path, "symbol":evidence.symbol, "summary":evidence.summary,
        "startLine":evidence.start_line, "endLine":evidence.end_line,
        "fromLine":from_line, "lines":lines, "nextLine":next_line,
        "provenance":if verified { "verified_at_capture" } else { "working_copy" },
        "revision":evidence.source.revision,
        "citation":evidence.citation(id, if verified { "Verified current behavior" } else { "Working copy" }),
        "proposalContextCitation":evidence.citation(id, "Proposed change context"),
    }))
}

pub fn for_agent(
    db: &Connection,
    folder: &Path,
    id: &str,
    from_line: Option<usize>,
) -> Result<Value> {
    let evidence = lookup(db, folder, id)?;
    let from_line = from_line.unwrap_or(evidence.start_line);
    agent_payload(&evidence, id, from_line)
}

fn source_available(repo: EvidenceRepo<'_>, evidence: &Evidence) -> bool {
    let revision = &evidence.source.revision;
    let path = &evidence.source.path;
    let bytes = if let Some(commit) = revision.commit.as_deref().filter(|_| revision.committed) {
        let Some(folder) = repo.source_folder() else {
            return false;
        };
        committed_file(folder, path, commit)
    } else {
        working_bytes(repo, path)
    };
    bytes.is_ok_and(|bytes| digest(&bytes) == revision.digest)
}

pub fn open(db: &Connection, repo: EvidenceRepo<'_>, id: &str) -> Result<Value> {
    let evidence = lookup(db, repo.path, id)?;
    let folder = repo.source_folder();
    let available = source_available(repo, &evidence);
    let remote_url = folder.and_then(|folder| remote_permalink_for_evidence(folder, &evidence));
    Ok(json!({"evidence":evidence,"sourceAvailable":available,"remoteUrl":remote_url}))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Forge {
    GitHub,
    GitLab,
    Bitbucket,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Remote {
    forge: Forge,
    host: String,
    repo_path: String,
}

impl Remote {
    fn base_url(&self) -> String {
        format!("https://{}/{}", self.host, self.repo_path)
    }

    fn permalink(&self, commit: &str, repo_file_path: &str, start: usize, end: usize) -> String {
        let encoded = encode_path(repo_file_path);
        let base = self.base_url();
        match self.forge {
            Forge::GitHub => {
                if start == end {
                    format!("{base}/blob/{commit}/{encoded}#L{start}")
                } else {
                    format!("{base}/blob/{commit}/{encoded}#L{start}-L{end}")
                }
            }
            Forge::GitLab => {
                if start == end {
                    format!("{base}/-/blob/{commit}/{encoded}#L{start}")
                } else {
                    format!("{base}/-/blob/{commit}/{encoded}#L{start}-{end}")
                }
            }
            Forge::Bitbucket => {
                if start == end {
                    format!("{base}/src/{commit}/{encoded}#lines-{start}")
                } else {
                    format!("{base}/src/{commit}/{encoded}#lines-{start}:{end}")
                }
            }
        }
    }
}

fn classify_forge(host: &str) -> Option<Forge> {
    if host == "github.com"
        || host.ends_with(".github.com")
        || host.starts_with("github.")
        || host.contains(".github.")
    {
        Some(Forge::GitHub)
    } else if host == "gitlab.com"
        || host.ends_with(".gitlab.com")
        || host.starts_with("gitlab.")
        || host.contains(".gitlab.")
    {
        Some(Forge::GitLab)
    } else if host == "bitbucket.org" {
        Some(Forge::Bitbucket)
    } else {
        None
    }
}

fn valid_remote_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
        && !host.starts_with(['-', '.'])
        && !host.ends_with(['-', '.'])
        && !host.contains("..")
}

fn parse_remote_url(raw: &str) -> Option<Remote> {
    let raw = raw.trim();
    if raw.is_empty() || raw.chars().any(char::is_control) {
        return None;
    }
    let (authority, path) = if let Some(rest) = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))
        .or_else(|| raw.strip_prefix("ssh://"))
        .or_else(|| raw.strip_prefix("git://"))
    {
        rest.split_once('/')?
    } else if !raw.contains("://") {
        // SCP-style SSH URL: [user@]host:owner/repo.git
        let (left, right) = raw.split_once(':')?;
        if left.contains('/') {
            return None;
        }
        (left, right)
    } else {
        return None;
    };
    // Strip optional userinfo (e.g. git@ or token@ or user:pass@) so credentials never leak.
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = host_port
        .split(':')
        .next()
        .unwrap_or(host_port)
        .to_ascii_lowercase();
    if !valid_remote_host(&host) {
        return None;
    }
    let forge = classify_forge(&host)?;
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path).trim_matches('/');
    let segments: Vec<_> = path.split('/').collect();
    let valid_count = match forge {
        Forge::GitHub | Forge::Bitbucket => segments.len() == 2,
        Forge::GitLab => segments.len() >= 2,
    };
    if !valid_count
        || segments.iter().any(|s| {
            s.is_empty()
                || matches!(*s, "." | "..")
                || s.chars()
                    .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '?' | '#' | '\\'))
        })
    {
        return None;
    }
    Some(Remote {
        forge,
        host,
        repo_path: segments.join("/"),
    })
}

fn git_prefix(folder: &Path) -> Option<String> {
    if folder.canonicalize().ok().as_deref() != Some(folder) {
        return None;
    }
    git_line(folder, &["rev-parse", "--show-prefix"]).ok()
}

fn primary_remote(folder: &Path) -> Option<Remote> {
    if folder.canonicalize().ok().as_deref() != Some(folder) {
        return None;
    }
    if let Ok(url) = git_line(folder, &["remote", "get-url", "origin"]) {
        return parse_remote_url(&url);
    }
    let remotes = git(folder, &["remote"], 4096).ok()?;
    let remotes = String::from_utf8(remotes).ok()?;
    let names: Vec<_> = remotes
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .collect();
    if names.len() == 1 {
        let url = git_line(folder, &["remote", "get-url", names[0]]).ok()?;
        return parse_remote_url(&url);
    }
    None
}

fn all_remotes(folder: &Path) -> Vec<Remote> {
    read_remotes(folder, usize::MAX).unwrap_or_default()
}

fn read_remotes(folder: &Path, limit: usize) -> Result<Vec<Remote>> {
    ensure!(
        folder.canonicalize()? == folder,
        "The session folder has moved."
    );
    let remotes = git_line(folder, &["remote"])?;
    ensure!(
        remotes.lines().count() <= limit,
        "The repository has too many Git remotes to verify citations."
    );
    Ok(remotes
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .filter_map(|name| git_line(folder, &["remote", "get-url", name]).ok())
        .filter_map(|url| parse_remote_url(&url))
        .collect())
}

fn remote_permalink_with(
    remote: Option<&Remote>,
    prefix: Option<&str>,
    evidence: &Evidence,
) -> Option<String> {
    let remote = remote?;
    let prefix = prefix?;
    if !evidence.source.revision.committed {
        return None;
    }
    let commit = evidence.source.revision.commit.as_deref()?;
    if !commit_id(commit) {
        return None;
    }
    let repo_file = format!("{prefix}{}", evidence.source.path);
    Some(remote.permalink(commit, &repo_file, evidence.start_line, evidence.end_line))
}

fn remote_permalink_for_evidence(folder: &Path, evidence: &Evidence) -> Option<String> {
    let remote = primary_remote(folder)?;
    let prefix = git_prefix(folder)?;
    remote_permalink_with(Some(&remote), Some(&prefix), evidence)
}

fn encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn encode_path(path: &str) -> String {
    path.split('/')
        .map(encode_path_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode_path_segment(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_value(bytes[i + 1])?;
            let lo = hex_value(bytes[i + 2])?;
            let decoded = (hi << 4) | lo;
            if decoded == 0 {
                return None;
            }
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn decode_path(encoded: &str) -> Option<String> {
    if encoded.is_empty() {
        return None;
    }
    let parts = encoded
        .split('/')
        .map(decode_path_segment)
        .collect::<Option<Vec<_>>>()?;
    Some(parts.join("/"))
}

fn relative_link_href(doc_path: Option<&str>, target_path: &str, start: usize, end: usize) -> String {
    let from_doc = doc_path.unwrap_or("docs/document.md");
    let from_parts: Vec<_> = from_doc.split('/').collect();
    let from_dirs = &from_parts[..from_parts.len().saturating_sub(1)];
    let to_parts: Vec<_> = target_path.split('/').collect();
    let common = from_dirs
        .iter()
        .zip(&to_parts)
        .take_while(|(a, b)| a == b)
        .count();
    let mut parts = Vec::new();
    for _ in common..from_dirs.len() {
        parts.push("..".to_string());
    }
    for part in &to_parts[common..] {
        parts.push(encode_path_segment(part));
    }
    let rel = parts.join("/");
    if start == end {
        format!("{rel}#L{start}")
    } else {
        format!("{rel}#L{start}-L{end}")
    }
}

fn parse_line_fragment(fragment: &str, forge: Option<Forge>) -> Option<(usize, usize)> {
    if let Some(rest) = fragment.strip_prefix("lines-") {
        if forge.is_some_and(|f| f != Forge::Bitbucket) {
            return None;
        }
        let (start, end) = match rest.split_once(':') {
            Some((a, b)) => (a.parse::<usize>().ok()?, b.parse::<usize>().ok()?),
            None => {
                let line = rest.parse::<usize>().ok()?;
                (line, line)
            }
        };
        return (start > 0 && start <= end).then_some((start, end));
    }
    let rest = fragment.strip_prefix('L')?;
    let (start, end) = match rest.split_once('-') {
        Some((a, b)) => {
            let b = b.strip_prefix('L').unwrap_or(b);
            (a.parse::<usize>().ok()?, b.parse::<usize>().ok()?)
        }
        None => {
            let line = rest.parse::<usize>().ok()?;
            (line, line)
        }
    };
    (start > 0 && start <= end).then_some((start, end))
}

fn relative_line_link(href: &str) -> Option<(&str, &str)> {
    let (raw_path, fragment) = href.split_once('#')?;
    if raw_path.is_empty()
        || raw_path.starts_with('/')
        || raw_path.starts_with("//")
        || raw_path.contains("://")
        || raw_path.contains('?')
    {
        return None;
    }
    // Reject URL schemes such as mailto: or repo-evidence:
    if let Some(colon) = raw_path.find(':') {
        let prefix = &raw_path[..colon];
        if !prefix.contains('/')
            && prefix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        {
            return None;
        }
    }
    Some((raw_path, fragment))
}

fn resolve_relative_href(doc_path: Option<&str>, href: &str) -> Option<(String, usize, usize)> {
    let (raw_path, fragment) = relative_line_link(href)?;
    let (start, end) = parse_line_fragment(fragment, None)?;
    let mut stack: Vec<String> = doc_path
        .map(|doc| {
            let parts: Vec<_> = doc.split('/').collect();
            parts[..parts.len().saturating_sub(1)]
                .iter()
                .map(|s| (*s).to_owned())
                .collect()
        })
        .unwrap_or_default();
    for raw_seg in raw_path.split('/') {
        let decoded = decode_path_segment(raw_seg)?;
        match decoded.as_str() {
            "" | "." => continue,
            ".." => {
                stack.pop()?;
            }
            segment => {
                if segment.contains('/') {
                    return None;
                }
                stack.push(segment.to_owned());
            }
        }
    }
    let resolved = stack.join("/");
    valid_path(&resolved).then_some((resolved, start, end))
}

struct ParsedPermalink {
    remote: Remote,
    commit: String,
    repo_path: String,
    start_line: usize,
    end_line: usize,
}

struct ForgeLink<'a> {
    remote: Remote,
    commit: &'a str,
    encoded_file: &'a str,
    fragment: &'a str,
}

fn parse_forge_link(href: &str) -> Option<ForgeLink<'_>> {
    let (without_frag, fragment) = href.split_once('#')?;
    let rest = without_frag
        .strip_prefix("https://")
        .or_else(|| without_frag.strip_prefix("http://"))?;
    let (host_port, path_and_query) = rest.split_once('/')?;
    if host_port.contains('@') {
        return None;
    }
    let host = host_port.split(':').next()?.to_ascii_lowercase();
    if !valid_remote_host(&host) {
        return None;
    }
    let forge = classify_forge(&host)?;
    let path = path_and_query.split('?').next()?;
    let (repo_path, commit, encoded_file) = match forge {
        Forge::GitHub => {
            let mut parts = path.splitn(5, '/');
            let owner = parts.next()?;
            let repo = parts.next()?;
            if parts.next()? != "blob" {
                return None;
            }
            let commit = parts.next()?;
            let file = parts.next()?;
            (format!("{owner}/{repo}"), commit, file)
        }
        Forge::GitLab => {
            let (repo_path, after) = path.split_once("/-/blob/")?;
            let (commit, file) = after.split_once('/')?;
            (repo_path.to_owned(), commit, file)
        }
        Forge::Bitbucket => {
            let mut parts = path.splitn(5, '/');
            let workspace = parts.next()?;
            let repo = parts.next()?;
            if parts.next()? != "src" {
                return None;
            }
            let commit = parts.next()?;
            let file = parts.next()?;
            (format!("{workspace}/{repo}"), commit, file)
        }
    };
    let remote = parse_remote_url(&format!("https://{host}/{repo_path}"))?;
    Some(ForgeLink {
        remote,
        commit,
        encoded_file,
        fragment,
    })
}

impl ForgeLink<'_> {
    fn permalink(self) -> Option<ParsedPermalink> {
        if !commit_id(self.commit) {
            return None;
        }
        let (start_line, end_line) = parse_line_fragment(self.fragment, Some(self.remote.forge))?;
        let path = decode_path(self.encoded_file)?;
        if !valid_path(&path) {
            return None;
        }
        Some(ParsedPermalink {
            remote: self.remote,
            commit: self.commit.to_ascii_lowercase(),
            repo_path: path,
            start_line,
            end_line,
        })
    }
}

fn parse_forge_permalink(href: &str) -> Option<ParsedPermalink> {
    parse_forge_link(href)?.permalink()
}

struct MarkdownLink {
    label_end: usize,
    dest_start: usize,
    dest_end: usize,
    label: String,
    href: String,
}

fn scan_markdown_links(markdown: &str) -> Vec<MarkdownLink> {
    let bytes = markdown.as_bytes();
    let len = bytes.len();
    let mut links = Vec::new();
    let mut i = 0;
    let mut line_start = true;
    let mut fence: Option<(u8, usize)> = None;

    while i < len {
        if line_start {
            line_start = false;
            let mut spaces = 0;
            let mut j = i;
            while j < len && bytes[j] == b' ' && spaces < 3 {
                spaces += 1;
                j += 1;
            }
            if j < len && matches!(bytes[j], b'`' | b'~') {
                let ch = bytes[j];
                let mut count = 0;
                while j + count < len && bytes[j + count] == ch {
                    count += 1;
                }
                if count >= 3 {
                    let line_end = markdown[j + count..]
                        .find('\n')
                        .map_or(len, |off| j + count + off + 1);
                    let rest = markdown[j + count..line_end].trim();
                    match fence {
                        None => {
                            if ch == b'~' || !rest.contains('`') {
                                fence = Some((ch, count));
                                i = line_end;
                                line_start = true;
                                continue;
                            }
                        }
                        Some((fch, fcount)) if fch == ch && count >= fcount && rest.is_empty() => {
                            fence = None;
                            i = line_end;
                            line_start = true;
                            continue;
                        }
                        _ => {}
                    }
                }
            }
            if fence.is_some() {
                i = markdown[i..].find('\n').map_or(len, |off| i + off + 1);
                line_start = true;
                continue;
            }
        }

        match bytes[i] {
            b'\n' => {
                i += 1;
                line_start = true;
            }
            b'\\' => {
                i = (i + 2).min(len);
            }
            b'`' => {
                let mut ticks = 0;
                while i + ticks < len && bytes[i + ticks] == b'`' {
                    ticks += 1;
                }
                let mut j = i + ticks;
                let mut closed = false;
                while j < len {
                    if bytes[j] == b'`' {
                        let mut end_ticks = 0;
                        while j + end_ticks < len && bytes[j + end_ticks] == b'`' {
                            end_ticks += 1;
                        }
                        if end_ticks == ticks {
                            i = j + end_ticks;
                            closed = true;
                            break;
                        }
                        j += end_ticks;
                    } else {
                        j += 1;
                    }
                }
                if !closed {
                    i += ticks;
                }
            }
            b'[' => {
                // Skip image links ![alt](...)
                if i > 0 && bytes[i - 1] == b'!' {
                    i += 1;
                    continue;
                }
                let label_start = i + 1;
                let mut j = label_start;
                let mut depth = 1usize;
                while j < len && depth > 0 {
                    match bytes[j] {
                        b'\\' => j = (j + 2).min(len),
                        b'[' => {
                            depth += 1;
                            j += 1;
                        }
                        b']' => {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                            j += 1;
                        }
                        b'\n' => break,
                        _ => j += 1,
                    }
                }
                if depth == 0 && j + 1 < len && bytes[j + 1] == b'(' {
                    let label_end = j;
                    let mut dest_start = j + 2;
                    while dest_start < len && matches!(bytes[dest_start], b' ' | b'\t') {
                        dest_start += 1;
                    }
                    let (href_start, href_end, close) = if dest_start < len && bytes[dest_start] == b'<'
                    {
                        let mut k = dest_start + 1;
                        while k < len && bytes[k] != b'>' && bytes[k] != b'\n' {
                            k += 1;
                        }
                        if k < len && bytes[k] == b'>' {
                            let mut c = k + 1;
                            while c < len && bytes[c] != b')' && bytes[c] != b'\n' {
                                c += 1;
                            }
                            (dest_start + 1, k, (c < len && bytes[c] == b')').then_some(c))
                        } else {
                            (dest_start, dest_start, None)
                        }
                    } else {
                        let mut k = dest_start;
                        let mut parens = 0usize;
                        while k < len {
                            match bytes[k] {
                                b'\\' => k = (k + 2).min(len),
                                b'(' => {
                                    parens += 1;
                                    k += 1;
                                }
                                b')' if parens == 0 => break,
                                b')' => {
                                    parens -= 1;
                                    k += 1;
                                }
                                b' ' | b'\t' | b'\n' | b'\r' => break,
                                _ => k += 1,
                            }
                        }
                        let href_end = k;
                        let mut c = k;
                        while c < len && bytes[c] != b')' && bytes[c] != b'\n' {
                            c += 1;
                        }
                        (dest_start, href_end, (c < len && bytes[c] == b')').then_some(c))
                    };
                    if let Some(close) = close {
                        if href_end > href_start {
                            links.push(MarkdownLink {
                                label_end,
                                dest_start: href_start,
                                dest_end: href_end,
                                label: unescape_markdown_label(&markdown[label_start..label_end]),
                                href: markdown[href_start..href_end].to_owned(),
                            });
                            i = close + 1;
                            continue;
                        }
                    }
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    links
}

fn unescape_markdown_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(next) = chars.next() {
                out.push(next);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn rewrite_markdown_for_repo(
    db: &Connection,
    folder: &Path,
    doc_path: Option<&str>,
    markdown: &str,
) -> String {
    let links = scan_markdown_links(markdown);
    if links.is_empty() {
        return markdown.to_owned();
    }
    let remote = primary_remote(folder);
    let prefix = git_prefix(folder);
    let mut out = String::with_capacity(markdown.len());
    let mut cursor = 0;
    for link in links {
        let Some(id) = link.href.strip_prefix("repo-evidence:") else {
            continue;
        };
        let Ok(evidence) = lookup(db, folder, id) else {
            continue;
        };
        let replacement = remote_permalink_with(remote.as_ref(), prefix.as_deref(), &evidence)
            .unwrap_or_else(|| {
                relative_link_href(
                    doc_path,
                    &evidence.source.path,
                    evidence.start_line,
                    evidence.end_line,
                )
            });
        out.push_str(&markdown[cursor..link.dest_start]);
        out.push_str(&replacement);
        cursor = link.dest_end;
    }
    out.push_str(&markdown[cursor..]);
    out
}

struct LabelHints {
    revision_prefix: Option<String>,
    symbol: Option<String>,
    summary: Option<String>,
    working_copy: bool,
}

fn parse_label_hints(label: Option<&str>) -> LabelHints {
    let Some(label) = label.map(str::trim).filter(|s| !s.is_empty()) else {
        return LabelHints {
            revision_prefix: None,
            symbol: None,
            summary: None,
            working_copy: false,
        };
    };
    let working_copy = label.starts_with("Working copy · ");
    let mut rest = label;
    let mut revision_prefix = None;
    if let Some(inner) = rest.strip_suffix(')').and_then(|s| s.rsplit_once(" (")) {
        let candidate = inner.1;
        if candidate.len() == 12 && candidate.bytes().all(|b| b.is_ascii_hexdigit()) {
            revision_prefix = Some(candidate.to_ascii_lowercase());
            rest = inner.0;
        }
    }
    let mut symbol = None;
    if let Some(inner) = rest.strip_suffix(')').and_then(|s| s.rsplit_once(" (")) {
        let candidate = inner.1;
        if !candidate.is_empty() && candidate.len() <= 120 && candidate.chars().all(identifier) {
            symbol = Some(candidate.to_owned());
            rest = inner.0;
        }
    }
    let summary = [
        "Verified current behavior · ",
        "Working copy · ",
        "Proposed change context · ",
    ]
    .into_iter()
    .find_map(|prefix| rest.strip_prefix(prefix))
    .and_then(|after_kind| after_kind.split_once(" · "))
    .and_then(|(candidate, _)| normalize_summary(Some(candidate.to_owned())).ok().flatten());
    LabelHints {
        revision_prefix,
        symbol,
        summary,
        working_copy,
    }
}

fn find_stored_evidence(
    db: &Connection,
    repo: &Path,
    path: &str,
    start_line: usize,
    end_line: usize,
    commit: Option<&str>,
    prefix_12: Option<&str>,
) -> Option<(String, Evidence)> {
    let mut stmt = db
        .prepare("SELECT id, snapshot FROM repo_code_evidence JOIN code_evidence ON evidence_id=id WHERE repo_path=?")
        .ok()?;
    let rows = stmt
        .query_map([repo.to_str()?], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .ok()?;
    for row in rows.flatten() {
        let (id, raw) = row;
        let Ok(evidence) = serde_json::from_str::<Evidence>(&raw) else {
            continue;
        };
        if evidence.source.path != path
            || evidence.start_line != start_line
            || evidence.end_line != end_line
        {
            continue;
        }
        if let Some(commit) = commit {
            if evidence.source.revision.committed
                && evidence.source.revision.commit.as_deref() == Some(commit)
            {
                return Some((id, evidence));
            }
            continue;
        }
        if let Some(prefix) = prefix_12 {
            let rev = &evidence.source.revision;
            let matches_commit =
                rev.committed && rev.commit.as_deref().is_some_and(|c| c.starts_with(prefix));
            let matches_digest = rev.digest.starts_with(prefix);
            if matches_commit || matches_digest {
                return Some((id, evidence));
            }
            continue;
        }
        return Some((id, evidence));
    }
    None
}

fn find_stored_evidence_suffix(
    db: &Connection,
    repo: &Path,
    repo_path: &str,
    start_line: usize,
    end_line: usize,
    commit: &str,
) -> Option<(String, Evidence)> {
    let mut stmt = db
        .prepare("SELECT id, snapshot FROM repo_code_evidence JOIN code_evidence ON evidence_id=id WHERE repo_path=?")
        .ok()?;
    let rows = stmt
        .query_map([repo.to_str()?], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .ok()?;
    for row in rows.flatten() {
        let (id, raw) = row;
        let Ok(evidence) = serde_json::from_str::<Evidence>(&raw) else {
            continue;
        };
        let path_matches = evidence.source.path == repo_path
            || repo_path
                .strip_suffix(&evidence.source.path)
                .is_some_and(|prefix| prefix.ends_with('/'));
        if path_matches
            && evidence.start_line == start_line
            && evidence.end_line == end_line
            && evidence.source.revision.committed
            && evidence.source.revision.commit.as_deref() == Some(commit)
        {
            return Some((id, evidence));
        }
    }
    None
}

struct ResolvedCitation {
    evidence: Evidence,
    source_available: bool,
    remote_url: Option<String>,
    notice: Option<String>,
}

fn resolve_relative_evidence(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    doc_path: Option<&str>,
    href: &str,
    label: Option<&str>,
) -> Result<Option<ResolvedCitation>> {
    let Some((rel_path, start_line, end_line)) = resolve_relative_href(doc_path, href) else {
        return Ok(None);
    };
    let hints = parse_label_hints(label);
    let folder = repo.source_folder();
    if let Some((_, stored)) = find_stored_evidence(
        db,
        repo.path,
        &rel_path,
        start_line,
        end_line,
        None,
        hints.revision_prefix.as_deref(),
    ) {
        let available = source_available(repo, &stored);
        let remote_url = folder.and_then(|f| remote_permalink_for_evidence(f, &stored));
        return Ok(Some(ResolvedCitation {
            evidence: stored,
            source_available: available,
            remote_url,
            notice: None,
        }));
    }
    let Some(folder) = folder else {
        anyhow::bail!("The session folder is unavailable or has changed.");
    };
    if !hints.working_copy {
        if let Some(prefix) = hints.revision_prefix.as_deref() {
            let spec = format!("{prefix}^{{commit}}");
            if let Ok(full_commit) = git_line(folder, &["rev-parse", "--verify", &spec]) {
                if commit_id(&full_commit) {
                    if let Ok(bytes) = committed_file(folder, &rel_path, &full_commit) {
                        if let Ok(evidence) = evidence_from_bytes(
                            &rel_path,
                            bytes,
                            Revision {
                                commit: Some(full_commit),
                                digest: String::new(),
                                committed: true,
                            },
                            start_line,
                            end_line,
                            hints.symbol.as_deref(),
                            hints.summary.clone(),
                        ) {
                            let remote_url = remote_permalink_for_evidence(folder, &evidence);
                            return Ok(Some(ResolvedCitation {
                                evidence,
                                source_available: true,
                                remote_url,
                                notice: None,
                            }));
                        }
                    }
                }
            }
        }
    }
    let source = inspect(repo, &rel_path)?;
    let total = source.text.lines().count();
    let clamped_start = start_line.min(total).max(1);
    let clamped_end = end_line.min(total).max(clamped_start);
    let symbol = hints.symbol.filter(|sym| {
        source
            .text
            .lines()
            .skip(clamped_start - 1)
            .take(clamped_end - clamped_start + 1)
            .any(|line| has_symbol(line, sym))
    });
    let matched_revision = match hints.revision_prefix.as_deref() {
        None => true,
        Some(prefix) if hints.working_copy => source.revision.digest.starts_with(prefix),
        Some(prefix) => {
            source.revision.digest.starts_with(prefix)
                || (source.revision.committed
                    && source
                        .revision
                        .commit
                        .as_deref()
                        .is_some_and(|c| c.starts_with(prefix)))
        }
    };
    let evidence = Evidence {
        source,
        start_line: clamped_start,
        end_line: clamped_end,
        symbol,
        summary: hints.summary,
    };
    let remote_url = if matched_revision {
        remote_permalink_for_evidence(folder, &evidence)
    } else {
        None
    };
    let notice = (!matched_revision).then(|| {
        "The file has changed since this citation was captured. Showing the current file."
            .to_owned()
    });
    Ok(Some(ResolvedCitation {
        evidence,
        source_available: matched_revision,
        remote_url,
        notice,
    }))
}

fn evidence_from_bytes(
    path: &str,
    bytes: Vec<u8>,
    mut revision: Revision,
    start_line: usize,
    end_line: usize,
    symbol_hint: Option<&str>,
    summary_hint: Option<String>,
) -> Result<Evidence> {
    let text = source_text(bytes)?;
    let total = text.lines().count();
    ensure!(
        start_line > 0 && start_line <= end_line && end_line <= total,
        "The cited line range is outside the source file."
    );
    revision.digest = digest(text.as_bytes());
    let symbol = symbol_hint
        .filter(|sym| {
            !sym.is_empty()
                && sym.len() <= 120
                && sym.chars().all(identifier)
                && text
                    .lines()
                    .skip(start_line - 1)
                    .take(end_line - start_line + 1)
                    .any(|line| has_symbol(line, sym))
        })
        .map(str::to_owned);
    let summary = normalize_summary(summary_hint).ok().flatten();
    Ok(Evidence {
        source: Source {
            path: path.to_owned(),
            revision,
            text,
        },
        start_line,
        end_line,
        symbol,
        summary,
    })
}

pub fn open_citation(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    doc_path: Option<&str>,
    href: &str,
    label: Option<&str>,
) -> Result<Value> {
    if let Some(id) = href.strip_prefix("repo-evidence:") {
        let mut opened = open(db, repo, id)?;
        opened["matched"] = json!(true);
        return Ok(opened);
    }
    let folder = repo.source_folder();
    if let Some(parsed) = parse_forge_permalink(href) {
        let hints = parse_label_hints(label);
        if let Some(folder) = folder {
            let remotes = all_remotes(folder);
            if !remotes.iter().any(|remote| remote == &parsed.remote) {
                return Ok(json!({"matched": false}));
            }
            let Some(prefix) = git_prefix(folder) else {
                return Ok(json!({"matched": false}));
            };
            let Some(rel_path) = parsed.repo_path.strip_prefix(&prefix) else {
                return Ok(json!({"matched": false}));
            };
            if !valid_path(rel_path) {
                return Ok(json!({"matched": false}));
            }
            if let Ok(bytes) = committed_file(folder, rel_path, &parsed.commit) {
                let evidence = evidence_from_bytes(
                    rel_path,
                    bytes,
                    Revision {
                        commit: Some(parsed.commit),
                        digest: String::new(),
                        committed: true,
                    },
                    parsed.start_line,
                    parsed.end_line,
                    hints.symbol.as_deref(),
                    hints.summary,
                )?;
                return Ok(json!({
                    "matched": true,
                    "evidence": evidence,
                    "sourceAvailable": true,
                    "remoteUrl": href,
                }));
            }
            if let Some((_, stored)) = find_stored_evidence(
                db,
                repo.path,
                rel_path,
                parsed.start_line,
                parsed.end_line,
                Some(&parsed.commit),
                None,
            ) {
                return Ok(json!({
                    "matched": true,
                    "evidence": stored,
                    "sourceAvailable": false,
                    "remoteUrl": href,
                }));
            }
            anyhow::bail!("This cited Git revision is unavailable in the local repository.");
        }
        // Folder unavailable: fall back to stored snapshot if this chat captured it.
        if let Some((_, stored)) = find_stored_evidence_suffix(
            db,
            repo.path,
            &parsed.repo_path,
            parsed.start_line,
            parsed.end_line,
            &parsed.commit,
        ) {
            return Ok(json!({
                "matched": true,
                "evidence": stored,
                "sourceAvailable": false,
                "remoteUrl": href,
            }));
        }
        return Ok(json!({"matched": false}));
    }

    if let Some(resolved) = resolve_relative_evidence(db, repo, doc_path, href, label)? {
        return Ok(json!({
            "matched": true,
            "evidence": resolved.evidence,
            "sourceAvailable": resolved.source_available,
            "remoteUrl": resolved.remote_url,
            "notice": resolved.notice,
        }));
    }
    Ok(json!({"matched": false}))
}

pub fn resolve_for_copy(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    doc_path: Option<&str>,
    markdown: &str,
) -> Value {
    let links = scan_markdown_links(markdown);
    let folder = repo.source_folder();
    let remote = folder.and_then(primary_remote);
    let prefix = folder.and_then(git_prefix);
    let mut resolved = Map::new();
    let mut seen = HashSet::new();

    for link in links {
        if !seen.insert(link.href.clone()) {
            continue;
        }
        if let Some(id) = link.href.strip_prefix("repo-evidence:") {
            let Ok(evidence) = lookup(db, repo.path, id) else {
                continue;
            };
            let remote_url = remote_permalink_with(remote.as_ref(), prefix.as_deref(), &evidence);
            let value = json!({
                "key": id,
                "location": evidence.location(),
                "path": evidence.source.path,
                "startLine": evidence.start_line,
                "endLine": evidence.end_line,
                "symbol": evidence.symbol,
                "summary": evidence.summary,
                "committed": evidence.source.revision.committed,
                "provenance": evidence.provenance_label(),
                "remoteUrl": remote_url,
                "excerpt": evidence.excerpt(40, 4000),
            });
            resolved.insert(link.href, value);
            continue;
        }
        if let Ok(Some(ResolvedCitation {
            evidence,
            remote_url,
            ..
        })) = resolve_relative_evidence(db, repo, doc_path, &link.href, Some(&link.label))
        {
            let key = format!(
                "{}:{}:{}:{}",
                evidence.source.path,
                evidence.start_line,
                evidence.end_line,
                evidence.source.revision.digest
            );
            resolved.insert(
                link.href,
                json!({
                    "key": key,
                    "location": evidence.location(),
                    "path": evidence.source.path,
                    "startLine": evidence.start_line,
                    "endLine": evidence.end_line,
                    "symbol": evidence.symbol,
                    "summary": evidence.summary,
                    "committed": evidence.source.revision.committed,
                    "provenance": evidence.provenance_label(),
                    "remoteUrl": remote_url,
                    "excerpt": evidence.excerpt(40, 4000),
                }),
            );
        }
    }
    Value::Object(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use std::{fs, path::PathBuf};

    fn temp_dir(prefix: &str) -> Result<PathBuf> {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&dir)?;
        Ok(dir.canonicalize()?)
    }

    fn run_git(dir: &Path, args: &[&str]) -> Result<String> {
        let output = Command::new("git")
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .current_dir(dir)
            .output()?;
        ensure!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout)?.trim().to_owned())
    }

    #[test]
    fn large_committed_source_can_be_captured_paged_opened_and_audited() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let folder = fixture.path().canonicalize()?;
        let identity = crate::workspace::folder_identity(&folder)?;
        let repo = EvidenceRepo {
            path: &folder,
            identity: Some(&identity),
        };
        let path = "generated.txt";
        let long_line = "x".repeat(MAX_LINE_BYTES);
        let short_line = format!("{}\n", "a".repeat(50));
        let source = format!("{}{long_line}\nlast line\n", short_line.repeat(6000));
        fs::write(folder.join(path), &source)?;
        run_git(&folder, &["init", "-q"])?;
        run_git(&folder, &["add", "--", path])?;
        run_git(
            &folder,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "commit",
                "-qm",
                "Add generated file",
            ],
        )?;

        let mut db = crate::store::open(Path::new(":memory:"))?;
        let inspected = inspect(repo, path)?;
        assert_eq!(inspected.text, source);
        assert!(inspected.revision.committed);
        let captured = capture_for_agent(&db, repo, path, Some(6001), Some(6002), None, None)?;
        assert_eq!(captured["provenance"], "verified_at_capture");
        assert_eq!(captured["lines"], json!([long_line]));
        assert_eq!(captured["nextLine"], 6002);
        let id = captured["id"].as_str().unwrap();
        let next = for_agent(&db, &folder, id, Some(6002))?;
        assert_eq!(next["lines"], json!(["last line"]));
        assert!(next["nextLine"].is_null());
        let opened = open(&db, repo, id)?;
        assert_eq!(opened["sourceAvailable"], true);
        assert_eq!(opened["evidence"]["source"]["text"], source);

        crate::store::create_document_in(
            &mut db,
            "design",
            folder.to_str().unwrap(),
            "codex",
            "create",
            "Generated source",
            captured["citation"].as_str().unwrap(),
        )?;
        let checked = audit::check(&db, repo, "design", Some(1), None)?;
        assert_eq!(checked["citations"][0]["status"], "current");
        assert_eq!(checked["citations"][0]["current"]["startLine"], 6001);
        Ok(())
    }

    #[test]
    fn citation_audit_and_upkeep_accept_hundreds_of_links() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let folder = fixture.path().canonicalize()?;
        let identity = crate::workspace::folder_identity(&folder)?;
        let repo = EvidenceRepo {
            path: &folder,
            identity: Some(&identity),
        };
        fs::write(folder.join("source.txt"), "captured line\n")?;
        let mut db = crate::store::open(Path::new(":memory:"))?;
        let saved = capture_for_agent(&db, repo, "source.txt", None, None, None, None)?;
        let link = format!(
            "[{}](repo-evidence:{})\n\n",
            "claim ".repeat(65),
            saved["id"].as_str().unwrap()
        );
        let body = link.repeat(512);
        crate::store::create_document_in(
            &mut db,
            "design",
            folder.to_str().unwrap(),
            "codex",
            "create",
            "Many citations",
            &body,
        )?;
        let report = audit::check(&db, repo, "design", Some(1), None)?;
        let citations = report["citations"].as_array().unwrap();
        assert_eq!(citations.len(), 512);
        assert!(citations.iter().all(|item| item["status"] == "current"));
        assert!(audit::source_fingerprint(&db, repo, None, &body)?.is_some());
        assert!(
            audit::source_fingerprint(&db, repo, None, &link.repeat(513))
                .unwrap_err()
                .to_string()
                .contains("512 links")
        );
        Ok(())
    }

    #[test]
    fn oversized_sources_report_the_current_bounds() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let folder = fixture.path().canonicalize()?;
        let identity = crate::workspace::folder_identity(&folder)?;
        let repo = EvidenceRepo {
            path: &folder,
            identity: Some(&identity),
        };
        let db = crate::store::open(Path::new(":memory:"))?;
        let size_error = format!("The source exceeds {MAX_SOURCE_BYTES} bytes.");
        let line_error = format!(
            "Choose a source file with up to {MAX_SOURCE_LINES} lines and {MAX_LINE_BYTES} bytes per line."
        );
        for (text, expected) in [
            ("x".repeat(MAX_SOURCE_BYTES + 1), &size_error),
            ("x\n".repeat(MAX_SOURCE_LINES + 1), &line_error),
            ("x".repeat(MAX_LINE_BYTES + 1), &line_error),
        ] {
            fs::write(folder.join("large.txt"), text)?;
            let error =
                capture_for_agent(&db, repo, "large.txt", None, None, None, None).unwrap_err();
            assert_eq!(&error.to_string(), expected);
        }
        Ok(())
    }

    #[test]
    fn working_evidence_uses_the_bound_folder_and_retains_its_snapshot() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let base = fixture.path().canonicalize()?;
        let folder = base.join("repo");
        fs::create_dir_all(folder.join("src"))?;
        let identity = crate::workspace::folder_identity(&folder)?;
        let binding = EvidenceRepo { path: &folder, identity: Some(&identity) };
        let source = "fn retry() {}\n";
        fs::write(folder.join("src/retry.rs"), source)?;
        let db = crate::store::open(Path::new(":memory:"))?;
        let captured = capture_for_agent(&db, binding, "src/retry.rs", None, None, None, None)?;
        let id = captured["id"].as_str().unwrap();
        assert_eq!(open(&db, binding, id)?["sourceAvailable"], true);

        fs::rename(folder.join("src"), base.join("moved-src"))?;
        std::os::unix::fs::symlink(base.join("moved-src"), folder.join("src"))?;
        assert!(inspect(binding, "src/retry.rs").is_err());
        let archived = open(&db, binding, id)?;
        assert_eq!(archived["sourceAvailable"], false);
        assert_eq!(archived["evidence"]["source"]["text"], source);
        let fresh_db = crate::store::open(Path::new(":memory:"))?;
        assert!(open_citation(&fresh_db, binding, None, "src/retry.rs#L1-L1", None).is_err());
        fs::rename(&folder, base.join("moved-repo"))?;
        fs::create_dir_all(folder.join("src"))?;
        fs::write(folder.join("src/retry.rs"), source)?;
        assert!(inspect(binding, "src/retry.rs").is_err());
        assert_eq!(open(&db, binding, id)?["sourceAvailable"], false);
        Ok(())
    }

    #[test]
    fn parses_github_gitlab_and_bitbucket_remotes_safely() {
        assert_eq!(
            parse_remote_url("git@github.com:Dennisan96/repo-workspace.git"),
            Some(Remote {
                forge: Forge::GitHub,
                host: "github.com".into(),
                repo_path: "Dennisan96/repo-workspace".into(),
            })
        );
        assert_eq!(
            parse_remote_url("https://x-access-token:secret@GitHub.com/Org/App.git/"),
            Some(Remote {
                forge: Forge::GitHub,
                host: "github.com".into(),
                repo_path: "Org/App".into(),
            })
        );
        assert_eq!(
            parse_remote_url("ssh://git@gitlab.com:22/acme/platform/delivery.git"),
            Some(Remote {
                forge: Forge::GitLab,
                host: "gitlab.com".into(),
                repo_path: "acme/platform/delivery".into(),
            })
        );
        assert_eq!(
            parse_remote_url("git@bitbucket.org:team/service.git"),
            Some(Remote {
                forge: Forge::Bitbucket,
                host: "bitbucket.org".into(),
                repo_path: "team/service".into(),
            })
        );
        assert_eq!(parse_remote_url("/tmp/bare.git"), None);
        assert_eq!(parse_remote_url("file:///tmp/bare.git"), None);
        assert_eq!(parse_remote_url("https://example.com/org/repo.git"), None);
        assert_eq!(parse_remote_url("https://github.com/only-owner"), None);
        assert_eq!(
            parse_remote_url("https://github.com/owner/repo/extra"),
            None
        );

        let gh = parse_remote_url("git@github.com:org/repo.git").unwrap();
        let sha = "a".repeat(40);
        assert_eq!(
            gh.permalink(&sha, "packages/svc/src/retry [worker].js", 3, 6),
            format!(
                "https://github.com/org/repo/blob/{sha}/packages/svc/src/retry%20%5Bworker%5D.js#L3-L6"
            )
        );
        assert_eq!(
            gh.permalink(&sha, "src/main.rs", 10, 10),
            format!("https://github.com/org/repo/blob/{sha}/src/main.rs#L10")
        );
        let gl = parse_remote_url("git@gitlab.com:acme/sub/repo.git").unwrap();
        assert_eq!(
            gl.permalink(&sha, "src/app.js", 2, 5),
            format!("https://gitlab.com/acme/sub/repo/-/blob/{sha}/src/app.js#L2-5")
        );
    }

    #[test]
    fn agent_capture_portable_rewrite_and_reopen_citations_work_across_subdirectory_repos(
    ) -> Result<()> {
        let root = temp_dir("workspace-code-evidence-unit")?;
        let result = (|| -> Result<()> {
            let repo = root.join("repo");
            let folder = repo.join("packages/delivery");
            fs::create_dir_all(folder.join("src"))?;
            let rel_file = "src/retry [worker].js";
            let file_path = folder.join(rel_file);
            let original = [
                "const LIMIT = 3;",
                "",
                "export function scheduleRetry(job) {",
                "  if (job.attempt >= LIMIT) return 'dead-letter';",
                "  return 'scheduled';",
                "}",
                "",
            ]
            .join("\n");
            fs::write(&file_path, &original)?;
            fs::write(repo.join("outside.txt"), "outside\n")?;
            #[cfg(unix)]
            std::os::unix::fs::symlink(repo.join("outside.txt"), folder.join("link.js"))?;

            run_git(&repo, &["init", "--quiet"])?;
            run_git(&repo, &["config", "user.name", "Test"])?;
            run_git(&repo, &["config", "user.email", "test@example.invalid"])?;
            run_git(
                &repo,
                &[
                    "remote",
                    "add",
                    "origin",
                    "git@github.com:acme/delivery.git",
                ],
            )?;
            run_git(&repo, &["add", "."])?;
            run_git(&repo, &["commit", "--quiet", "-m", "Initial commit"])?;
            let commit = run_git(&repo, &["rev-parse", "HEAD"])?;

            let db = crate::store::open(Path::new(":memory:"))?;
            let identity = crate::workspace::folder_identity(&folder)?;
            let evidence_repo = EvidenceRepo {
                path: &folder,
                identity: Some(&identity),
            };
            let captured = capture_for_agent(
                &db,
                evidence_repo,
                rel_file,
                Some(3),
                Some(6),
                Some("scheduleRetry".into()),
                None,
            )?;
            assert_eq!(captured["provenance"], "verified_at_capture");
            assert_eq!(captured["symbol"], "scheduleRetry");
            assert_eq!(captured["startLine"], 3);
            assert_eq!(captured["endLine"], 6);
            let expected_remote = format!(
                "https://github.com/acme/delivery/blob/{commit}/packages/delivery/src/retry%20%5Bworker%5D.js#L3-L6"
            );
            assert_eq!(captured["remoteUrl"], expected_remote);
            let committed_citation = captured["citation"].as_str().unwrap().to_owned();
            assert!(committed_citation.contains("repo-evidence:"));

            // Reject traversal, symlinks, and missing symbol.
            assert!(
                capture_for_agent(&db, evidence_repo, "../../outside.txt", None, None, None, None)
                    .is_err()
            );
            #[cfg(unix)]
            assert!(
                capture_for_agent(&db, evidence_repo, "link.js", None, None, None, None).is_err()
            );
            assert!(capture_for_agent(
                &db,
                evidence_repo,
                rel_file,
                Some(1),
                Some(2),
                Some("scheduleRetry".into()),
                None,
            )
            .is_err());

            // Modify file to capture a working-copy snippet.
            fs::write(&file_path, original.replace("LIMIT = 3", "LIMIT = 5"))?;
            let dirty =
                capture_for_agent(&db, evidence_repo, rel_file, Some(1), Some(6), None, None)?;
            assert_eq!(dirty["provenance"], "working_copy");
            assert!(dirty.get("remoteUrl").is_none());
            let dirty_citation = dirty["citation"].as_str().unwrap().to_owned();

            // Rewrite Markdown for docs/design.md; skip fenced/inline code and unknown IDs.
            let unknown_id = "a".repeat(64);
            let markdown = format!(
                "Observed {committed_citation}.\n\nLocal {dirty_citation}.\n\nUnknown [Keep](repo-evidence:{unknown_id}).\n\nInline `[Code](repo-evidence:{})`.\n\n```md\n{committed_citation}\n```\n",
                captured["id"].as_str().unwrap()
            );
            let rewritten =
                rewrite_markdown_for_repo(&db, &folder, Some("docs/design.md"), &markdown);
            assert!(rewritten.contains(&format!("({expected_remote})")));
            assert!(rewritten.contains("(../src/retry%20%5Bworker%5D.js#L1-L6)"));
            assert!(rewritten.contains(&format!("[Keep](repo-evidence:{unknown_id})")));
            assert!(rewritten.contains(&format!(
                "`[Code](repo-evidence:{})`",
                captured["id"].as_str().unwrap()
            )));
            assert!(rewritten.contains(&format!("```md\n{committed_citation}\n```")));

            let captured_id = captured["id"].as_str().unwrap();
            let archived = open(
                &db,
                EvidenceRepo {
                    path: &folder,
                    identity: None,
                },
                captured_id,
            )?;
            assert_eq!(archived["sourceAvailable"], false);
            assert!(open(
                &db,
                EvidenceRepo {
                    path: &repo,
                    identity: Some(&crate::workspace::folder_identity(&repo)?)
                },
                captured_id
            )
            .is_err());

            // Resolve for Google Docs copy.
            let copy_map = resolve_for_copy(&db, evidence_repo, Some("docs/design.md"), &markdown);
            let committed_href = format!("repo-evidence:{}", captured["id"].as_str().unwrap());
            let dirty_href = format!("repo-evidence:{}", dirty["id"].as_str().unwrap());
            assert_eq!(copy_map[&committed_href]["remoteUrl"], expected_remote);
            assert!(copy_map[&dirty_href]["remoteUrl"].is_null());
            assert!(copy_map[&dirty_href]["excerpt"]
                .as_str()
                .unwrap()
                .contains("LIMIT = 5"));

            // Remove the file in a new commit and reopen citations in a brand-new DB!
            run_git(
                &repo,
                &["rm", "-f", "packages/delivery/src/retry [worker].js"],
            )?;
            run_git(&repo, &["commit", "--quiet", "-m", "Remove retry worker"])?;
            let fresh_db = crate::store::open(Path::new(":memory:"))?;
            let reopened = open_citation(
                &fresh_db,
                evidence_repo,
                Some("docs/design.md"),
                &expected_remote,
                Some(&format!(
                    "Verified current behavior · {rel_file}:3–6 (scheduleRetry) ({})",
                    &commit[..12]
                )),
            )?;
            assert_eq!(reopened["matched"], true);
            assert_eq!(reopened["sourceAvailable"], true);
            assert_eq!(reopened["evidence"]["symbol"], "scheduleRetry");
            assert_eq!(reopened["evidence"]["startLine"], 3);
            assert!(reopened["evidence"]["source"]["text"]
                .as_str()
                .unwrap()
                .contains("dead-letter"));

            // Permalink for another repo or outside the bound subdirectory must not match.
            let other_repo = format!("https://github.com/other/repo/blob/{commit}/src/a.js#L1-L2");
            assert_eq!(
                open_citation(
                    &fresh_db,
                    evidence_repo,
                    Some("docs/design.md"),
                    &other_repo,
                    None
                )?["matched"],
                false
            );
            let outside_sub =
                format!("https://github.com/acme/delivery/blob/{commit}/outside.txt#L1");
            assert_eq!(
                open_citation(
                    &fresh_db,
                    evidence_repo,
                    Some("docs/design.md"),
                    &outside_sub,
                    None
                )?["matched"],
                false
            );

            // Relative link reopening resolves historical commit via short SHA label.
            let rel_opened = open_citation(
                &fresh_db,
                evidence_repo,
                Some("docs/design.md"),
                "../src/retry%20%5Bworker%5D.js#L3-L6",
                Some(&format!(
                    "Verified current behavior · {rel_file}:3–6 (scheduleRetry) ({})",
                    &commit[..12]
                )),
            )?;
            assert_eq!(rel_opened["matched"], true);
            assert_eq!(rel_opened["sourceAvailable"], true);
            assert_eq!(rel_opened["evidence"]["symbol"], "scheduleRetry");
            Ok(())
        })();
        let _ = fs::remove_dir_all(&root);
        result
    }

    #[test]
    fn capture_summary_formats_parses_and_validates() -> Result<()> {
        let root = temp_dir("workspace-code-evidence-summary")?;
        let result = (|| -> Result<()> {
            let folder = root.join("repo");
            fs::create_dir_all(folder.join("src"))?;
            fs::write(
                folder.join("src/workspace.rs"),
                "pub fn submit_turn() {\n    let version = 1;\n}\n",
            )?;
            let db = crate::store::open(Path::new(":memory:"))?;
            let identity = crate::workspace::folder_identity(&folder)?;
            let repo = EvidenceRepo {
                path: &folder,
                identity: Some(&identity),
            };
            let captured = capture_for_agent(
                &db,
                repo,
                "src/workspace.rs",
                Some(1),
                Some(3),
                Some("submit_turn".into()),
                Some("  Turn   submission  ".into()),
            )?;
            assert_eq!(captured["summary"], "Turn submission");
            let citation = captured["citation"].as_str().unwrap();
            assert!(citation.contains("Working copy · Turn submission · src/workspace.rs:1–3 (submit\\_turn) ("));
            let proposal_citation = captured["proposalContextCitation"].as_str().unwrap();
            assert!(proposal_citation.contains("Proposed change context · Turn submission · src/workspace.rs:1–3"));

            // Label hints round-trip both summary, symbol, and revision prefix.
            let hints = parse_label_hints(Some(
                "Verified current behavior · Turn submission · src/workspace.rs:1–3 (submit_turn) (abcdef012345)",
            ));
            assert_eq!(hints.summary.as_deref(), Some("Turn submission"));
            assert_eq!(hints.symbol.as_deref(), Some("submit_turn"));
            assert_eq!(hints.revision_prefix.as_deref(), Some("abcdef012345"));
            assert!(!hints.working_copy);

            // Legacy label without summary leaves summary None.
            let legacy = parse_label_hints(Some(
                "Verified current behavior · src/workspace.rs:1–3 (submit_turn) (abcdef012345)",
            ));
            assert_eq!(legacy.summary, None);
            assert_eq!(legacy.symbol.as_deref(), Some("submit_turn"));

            // Reject invalid summaries.
            assert!(capture_for_agent(
                &db,
                repo,
                "src/workspace.rs",
                Some(1),
                Some(2),
                None,
                Some("Has · dot".into()),
            )
            .is_err());
            assert!(capture_for_agent(
                &db,
                repo,
                "src/workspace.rs",
                Some(1),
                Some(2),
                None,
                Some("Line\nbreak".into()),
            )
            .is_err());
            assert!(capture_for_agent(
                &db,
                repo,
                "src/workspace.rs",
                Some(1),
                Some(2),
                None,
                Some("x".repeat(MAX_SUMMARY_CHARS + 1)),
            )
            .is_err());
            Ok(())
        })();
        let _ = fs::remove_dir_all(&root);
        result
    }
}
