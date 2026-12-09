use super::{
    commit_id, committed_file, digest, evidence_from_bytes, git_line, git_prefix, lookup,
    parse_forge_link, parse_label_hints, read_remotes, read_working, relative_line_link,
    resolve_relative_href, source_text, valid_path, Evidence, EvidenceRepo, Remote, Revision,
    MAX_SNAPSHOT_BYTES,
};
use crate::store;
use anyhow::{ensure, Context, Result};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashSet},
    ops::Range,
    path::Path,
};

const MAX_CITATIONS: usize = 512;
const MAX_LINK_BYTES: usize = 256 * 1024;
const MAX_PORTABLE_CAPTURES: usize = 2048;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Current,
    Moved,
    Changed,
    Ambiguous,
    Missing,
    Unavailable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Passage {
    pub start_line: usize,
    pub end_line: usize,
    pub text: String,
    #[serde(skip)]
    pub fingerprint: String,
}

impl Passage {
    fn new(start: usize, lines: &[&str]) -> Self {
        const EXCERPT_LINES: usize = 12;
        const EXCERPT_BYTES: usize = 1024;
        let mut text = lines[..lines.len().min(EXCERPT_LINES)].join("\n");
        if text.len() > EXCERPT_BYTES || lines.len() > EXCERPT_LINES {
            text.truncate(text.floor_char_boundary(EXCERPT_BYTES.min(text.len())));
            text.push_str("\n…");
        }
        Self {
            start_line: start + 1,
            end_line: start + lines.len(),
            text,
            fingerprint: digest(lines.join("\n").as_bytes()),
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Citation {
    pub href: String,
    pub label: String,
    pub path: Option<String>,
    pub status: Status,
    pub original: Option<Passage>,
    pub current: Option<Passage>,
    pub reason: Option<String>,
    #[serde(skip)]
    pub symbol: Option<String>,
    #[serde(skip)]
    pub summary: Option<String>,
    #[serde(skip)]
    pub link: Range<usize>,
    #[serde(skip)]
    pub block: Range<usize>,
}

impl Citation {
    fn unavailable(href: String, label: String, link: Range<usize>, block: Range<usize>) -> Self {
        Self {
            href,
            label,
            path: None,
            status: Status::Unavailable,
            original: None,
            current: None,
            reason: None,
            symbol: None,
            summary: None,
            link,
            block,
        }
    }

    fn compare(&mut self, repo: EvidenceRepo<'_>, evidence: Evidence) -> Result<()> {
        let path = evidence.source.path;
        let original: Vec<_> = evidence.source.text.lines().collect();
        let start = evidence
            .start_line
            .checked_sub(1)
            .context("The captured line range is invalid.")?;
        let captured = original
            .get(start..evidence.end_line)
            .filter(|lines| !lines.is_empty())
            .context("The captured line range is invalid.")?;
        ensure!(valid_path(&path), "The captured path is invalid.");
        self.original = Some(Passage::new(start, captured));
        self.path = Some(path.clone());
        self.symbol = evidence.symbol;
        self.summary = evidence
            .summary
            .or_else(|| parse_label_hints(Some(&self.label)).summary);
        let Some(bytes) = read_working(repo, &path)? else {
            self.status = Status::Missing;
            self.reason = Some("The cited file is missing from the working tree.".into());
            return Ok(());
        };
        let text = source_text(bytes)?;
        let lines: Vec<_> = text.lines().collect();

        if lines.get(start..evidence.end_line) == Some(captured) {
            self.status = Status::Current;
            self.current = Some(Passage::new(start, captured));
            return Ok(());
        }
        let mut matches = match_offsets(captured, &lines);
        if let Some(offset) = matches.next() {
            if matches.next().is_some() {
                self.status = Status::Ambiguous;
                self.reason = Some("The captured lines occur at multiple new locations.".into());
            } else {
                self.status = Status::Moved;
                self.current = Some(Passage::new(
                    offset,
                    &lines[offset..offset + captured.len()],
                ));
            }
            return Ok(());
        }
        self.status = Status::Changed;
        if let Some(at_old_location) = lines
            .get(start..evidence.end_line.min(lines.len()))
            .filter(|lines| !lines.is_empty())
        {
            self.current = Some(Passage::new(start, at_old_location));
            self.reason =
                Some("The current excerpt shows the lines at the original location.".into());
        } else {
            self.reason = Some("The original lines no longer exist at that location.".into());
        }
        Ok(())
    }
}

// Track the longest matching prefix so repeated and overlapping matches are
// counted in a single pass, even for captures full of identical lines.
pub(super) fn match_offsets<'a>(
    captured: &'a [&'a str],
    lines: &'a [&'a str],
) -> impl Iterator<Item = usize> + 'a {
    let advance = |mut matched: usize, line: &str, prefixes: &[usize]| {
        while matched > 0 && captured[matched] != line {
            matched = prefixes[matched - 1];
        }
        matched + usize::from(captured[matched] == line)
    };
    let mut prefixes = vec![0; captured.len()];
    for i in 1..captured.len() {
        prefixes[i] = advance(prefixes[i - 1], captured[i], &prefixes);
    }
    let mut matched = 0;
    lines.iter().enumerate().filter_map(move |(line_no, line)| {
        matched = advance(matched, line, &prefixes);
        if matched == captured.len() {
            matched = prefixes[matched - 1];
            Some(line_no + 1 - captured.len())
        } else {
            None
        }
    })
}

struct StoredCapture {
    id: String,
    path: String,
    start: usize,
    end: usize,
    revision: Revision,
}

fn portable_captures(db: &Connection, path: &Path) -> Result<Vec<StoredCapture>> {
    let path = path.to_str().context("Folder name is not valid UTF-8.")?;
    // The repository association is indexed. Bound the number of snapshots
    // SQLite parses even when every capture belongs to a different source file.
    let mut stmt = db.prepare(
        "WITH scoped AS MATERIALIZED (
            SELECT evidence_id FROM repo_code_evidence WHERE repo_path=?1 LIMIT ?2
         )
         SELECT id, snapshot ->> '$.source.path', snapshot ->> '$.startLine',
                snapshot ->> '$.endLine', snapshot -> '$.source.revision',
                (SELECT count(*) FROM scoped)
         FROM scoped CROSS JOIN code_evidence ON evidence_id=id
         WHERE length(CAST(snapshot AS BLOB)) <= ?3 AND json_valid(snapshot)",
    )?;
    let mut rows = stmt.query(rusqlite::params![
        path,
        MAX_PORTABLE_CAPTURES + 1,
        MAX_SNAPSHOT_BYTES
    ])?;
    let mut captures = Vec::new();
    while let Some(row) = rows.next()? {
        ensure!(
            row.get::<_, usize>(5)? <= MAX_PORTABLE_CAPTURES,
            "This repository has too many saved captures to verify portable citations."
        );
        let (Ok(path), Ok(start), Ok(end), Ok(revision)) =
            (row.get(1), row.get(2), row.get(3), row.get::<_, String>(4))
        else {
            continue;
        };
        if let Ok(revision) = serde_json::from_str(&revision) {
            captures.push(StoredCapture {
                id: row.get(0)?,
                path,
                start,
                end,
                revision,
            });
        }
    }
    Ok(captures)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CitationKind {
    Verified,
    WorkingCopy,
    ProposalContext,
}

impl CitationKind {
    fn from_label(label: &str) -> Option<Self> {
        [
            ("Verified current behavior · ", Self::Verified),
            ("Working copy · ", Self::WorkingCopy),
            ("Proposed change context · ", Self::ProposalContext),
        ]
        .into_iter()
        .find_map(|(prefix, kind)| label.starts_with(prefix).then_some(kind))
    }

    fn matches(self, rev: &Revision, prefix: &str) -> bool {
        if rev.committed {
            self != Self::WorkingCopy
                && rev
                    .commit
                    .as_deref()
                    .is_some_and(|commit| commit.starts_with(prefix))
        } else {
            self != Self::Verified && rev.digest.starts_with(prefix)
        }
    }
}

enum Target {
    Capture(String),
    Git(String, usize, usize, String),
    Relative(String, usize, usize),
}

struct GitScope {
    remotes: Vec<Remote>,
    prefix: Option<String>,
}

struct Resolver<'a> {
    db: &'a Connection,
    repo: EvidenceRepo<'a>,
    doc_path: Option<&'a str>,
    git_scope: Option<Result<Option<GitScope>>>,
    captures: Option<Result<Vec<StoredCapture>>>,
}

impl Resolver<'_> {
    fn git_evidence(
        &self,
        path: &str,
        start: usize,
        end: usize,
        commit: String,
    ) -> Result<Evidence> {
        let folder = self
            .repo
            .source_folder()
            .context("The session folder is unavailable or has changed.")?;
        let bytes = committed_file(folder, path, &commit)
            .context("The cited Git source is unavailable in the local repository.")?;
        let revision = Revision {
            commit: Some(commit),
            digest: String::new(),
            committed: true,
        };
        evidence_from_bytes(path, bytes, revision, start, end, None, None)
    }

    fn saved_evidence(
        &mut self,
        path: &str,
        start: usize,
        end: usize,
        matches_revision: impl Fn(&Revision) -> bool,
    ) -> Result<Option<Evidence>> {
        let captures = self
            .captures
            .get_or_insert_with(|| portable_captures(self.db, self.repo.path));
        let captures = captures
            .as_ref()
            .map_err(|error| anyhow::anyhow!("{error}"))?;
        let mut candidates = captures.iter().filter(|capture| {
            capture.path == path
                && capture.start == start
                && capture.end == end
                && matches_revision(&capture.revision)
        });
        let Some(first) = candidates.next() else {
            return Ok(None);
        };
        // Captures with different symbol labels can refer to the same bytes.
        ensure!(
            candidates.all(|other| other.revision.digest == first.revision.digest),
            "Multiple saved captures match this citation's revision."
        );
        Ok(Some(lookup(self.db, self.repo.path, &first.id)?))
    }

    fn relative_evidence(
        &mut self,
        path: &str,
        start: usize,
        end: usize,
        label: &str,
    ) -> Result<Evidence> {
        let absent = "This relative citation has no verifiable historical source.";
        let kind = CitationKind::from_label(label).context(absent)?;
        let hints = parse_label_hints(Some(label));
        let prefix = hints.revision_prefix.as_deref().context(absent)?;
        if let Some(evidence) =
            self.saved_evidence(path, start, end, |rev| kind.matches(rev, prefix))?
        {
            return Ok(evidence);
        }
        ensure!(kind != CitationKind::WorkingCopy, "{absent}");
        let folder = self
            .repo
            .source_folder()
            .context("The session folder is unavailable or has changed.")?;
        let commit = git_line(folder, &["rev-parse", &format!("--disambiguate={prefix}")])
            .ok()
            .filter(|commit| commit_id(commit) && commit.starts_with(prefix))
            .context(absent)?;
        self.git_evidence(path, start, end, commit)
    }

    fn target(&mut self, href: &str, label: &str) -> Option<Result<Target>> {
        if let Some(id) = href.strip_prefix("repo-evidence:") {
            return Some(Ok(Target::Capture(id.to_owned())));
        }
        let generated = CitationKind::from_label(label).is_some();
        if let Some(link) = parse_forge_link(href) {
            if !generated && (!commit_id(link.commit) || !line_fragment_like(link.fragment)) {
                return None;
            }
            let scope = self.git_scope.get_or_insert_with(|| {
                let Some(folder) = self.repo.source_folder() else {
                    return Ok(None);
                };
                Ok(Some(GitScope {
                    remotes: read_remotes(folder, 32)?,
                    prefix: git_prefix(folder),
                }))
            });
            let scope = match scope {
                Ok(Some(scope)) => scope,
                Ok(None) => {
                    return generated.then(|| {
                        Err(anyhow::anyhow!(
                            "The session folder is unavailable or has changed."
                        ))
                    })
                }
                Err(error) => {
                    return Some(Err(anyhow::anyhow!(
                        "Git scope could not be verified. {error}"
                    )))
                }
            };
            if !scope.remotes.contains(&link.remote) {
                return generated.then(|| {
                    Err(anyhow::anyhow!(
                        "The citation points to a repository outside the configured Git remotes."
                    ))
                });
            }
            let Some(permalink) = link.permalink() else {
                return Some(Err(anyhow::anyhow!(
                    "The Git citation has an invalid path or line range."
                )));
            };
            let path = scope
                .prefix
                .as_deref()
                .and_then(|prefix| permalink.repo_path.strip_prefix(prefix))
                .filter(|path| valid_path(path));
            let Some(path) = path else {
                return Some(Err(anyhow::anyhow!(
                    "The cited path is outside the bound folder."
                )));
            };
            return Some(Ok(Target::Git(
                path.to_owned(),
                permalink.start_line,
                permalink.end_line,
                permalink.commit,
            )));
        }
        let (_, fragment) = relative_line_link(href)?;
        if !generated && !line_fragment_like(fragment) {
            return None;
        }
        Some(
            resolve_relative_href(self.doc_path, href)
                .map(|(path, start, end)| Target::Relative(path, start, end))
                .context("The relative citation has an invalid path or line range."),
        )
    }

    fn resolve(&mut self, target: Target, citation: &mut Citation) -> Result<Evidence> {
        match target {
            Target::Capture(id) => lookup(self.db, self.repo.path, &id),
            Target::Git(path, start, end, commit) => {
                let path = citation.path.insert(path);
                match self.git_evidence(path, start, end, commit.clone()) {
                    Ok(evidence) => Ok(evidence),
                    Err(error) => self
                        .saved_evidence(path, start, end, |rev| {
                            rev.committed && rev.commit.as_deref() == Some(&commit)
                        })?
                        .ok_or(error),
                }
            }
            Target::Relative(path, start, end) => {
                let result = self.relative_evidence(&path, start, end, &citation.label);
                citation.path = Some(path);
                result
            }
        }
    }
}

fn line_fragment_like(fragment: &str) -> bool {
    fragment
        .strip_prefix('L')
        .or_else(|| fragment.strip_prefix("lines-"))
        .is_some_and(|rest| rest.starts_with(|ch: char| ch.is_ascii_digit()))
}

fn collect_links(
    body: &str,
    resolver: &mut Resolver<'_>,
    source_label: Option<&str>,
) -> Result<Vec<(Citation, Result<Target>)>> {
    ensure!(
        body.len() <= 512_000,
        "This document exceeds the citation check size limit."
    );
    let mut links = Vec::new();
    let mut link = None;
    let mut link_bytes = 0;
    let mut image_depth = 0;
    let mut block = None;
    for (event, range) in
        Parser::new_ext(body, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH)
            .into_offset_iter()
    {
        match event {
            Event::Start(Tag::Paragraph | Tag::Heading { .. } | Tag::TableCell) => {
                block = Some(range)
            }
            Event::End(TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::TableCell) => block = None,
            Event::Start(Tag::Link { dest_url, .. }) => {
                link = Some((dest_url, String::new(), range))
            }
            Event::Start(Tag::Image { .. }) => image_depth += 1,
            Event::End(TagEnd::Image) => image_depth -= 1,
            Event::Text(text) | Event::Code(text) => {
                if let Some((_, label, _)) = &mut link {
                    label.push_str(&text);
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                if let Some((_, label, _)) = &mut link {
                    label.push(' ');
                }
            }
            Event::End(TagEnd::Link) => {
                let Some((href, label, range)) = link.take().filter(|_| image_depth == 0) else {
                    continue;
                };
                if source_label.is_some_and(|wanted| wanted != label) {
                    continue;
                }
                if let Some(target) = resolver.target(&href, &label) {
                    link_bytes += href.len() + label.len();
                    ensure!(links.len() < MAX_CITATIONS && link_bytes <= MAX_LINK_BYTES,
                        "This version exceeds the citation check limit of {MAX_CITATIONS} links or {MAX_LINK_BYTES} bytes of link text.");
                    links.push((
                        Citation::unavailable(
                            href.into_string(),
                            label,
                            range.clone(),
                            block.clone().unwrap_or(range),
                        ),
                        target,
                    ));
                }
            }
            _ => {}
        }
    }

    Ok(links)
}

pub fn source_fingerprint(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    doc_path: Option<&str>,
    body: &str,
) -> Result<Option<String>> {
    let folder = repo
        .source_folder()
        .context("The session folder is unavailable or has changed.")?;
    let mut resolver = Resolver {
        db,
        repo,
        doc_path,
        git_scope: None,
        captures: None,
    };
    let links = collect_links(body, &mut resolver, None)?;
    if links.is_empty() {
        return Ok(None);
    }

    let mut paths = BTreeSet::new();
    let mut captures = HashSet::new();
    for (_, target) in links {
        match target {
            Ok(Target::Git(path, ..) | Target::Relative(path, ..)) => {
                paths.insert(path);
            }
            Ok(Target::Capture(id)) if captures.insert(id.clone()) => {
                if let Ok(evidence) = lookup(db, repo.path, &id) {
                    paths.insert(evidence.source.path);
                }
            }
            _ => {}
        }
    }

    let checkout = git_line(folder, &["rev-parse", "--absolute-git-dir"]).ok();
    let git_dir = checkout
        .as_deref()
        .and_then(|path| Path::new(path).canonicalize().ok())
        .and_then(|path| crate::workspace::folder_identity(&path).ok());
    let head = git_line(folder, &["rev-parse", "--verify", "HEAD^{commit}"]).ok();
    let branch = git_line(folder, &["symbolic-ref", "--quiet", "HEAD"]).ok();
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(checkout, git_dir, head, branch))?);
    for path in paths {
        // Hash the complete bounded working-copy file. The audit shows only
        // clipped excerpts, which can coincide across distinct source states.
        let state = match read_working(repo, &path) {
            Ok(Some(bytes)) => format!("{:x}", Sha256::digest(bytes)),
            Ok(None) => "missing".into(),
            Err(_) => "unavailable".into(),
        };
        hash.update(serde_json::to_vec(&(path, state))?);
    }
    Ok(Some(format!("{:x}", hash.finalize())))
}

pub fn check(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    doc_id: &str,
    version: Option<i64>,
    source_label: Option<&str>,
) -> Result<Value> {
    let doc = store::document_meta(db, doc_id)?.context("This document is unavailable.")?;
    ensure!(
        repo.path.to_str() == Some(doc.repo_path.as_str()),
        "This document belongs to a different repository."
    );
    let (version, fields) = store::read_committed_revision(db, doc_id, version)?;
    let body = fields["body"]
        .as_str()
        .context("This version has no Markdown body.")?;
    let citations = collect(db, repo, body, doc.file_path.as_deref(), source_label)?;
    Ok(json!({"docId":doc_id, "version":version, "citations":citations}))
}

pub(crate) fn collect(
    db: &Connection,
    repo: EvidenceRepo<'_>,
    body: &str,
    doc_path: Option<&str>,
    source_label: Option<&str>,
) -> Result<Vec<Citation>> {
    let mut resolver = Resolver {
        db,
        repo,
        doc_path,
        git_scope: None,
        captures: None,
    };

    let links = collect_links(body, &mut resolver, source_label)?;
    let mut citations = Vec::new();
    for (mut citation, target) in links {
        let result = target
            .and_then(|target| resolver.resolve(target, &mut citation))
            .and_then(|evidence| citation.compare(repo, evidence));
        if let Err(error) = result {
            citation.reason = Some(error.to_string());
        }
        citations.push(citation);
    }
    Ok(citations)
}
