mod files;
mod git;

use anyhow::{bail, ensure, Context, Result};
pub use files::Repository;
use files::{hash, Source, LIMIT};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Deserialize, Serialize)]
struct Format {
    prefix: String,
    title: String,
    heading: Option<Heading>,
}

#[derive(Deserialize, Serialize)]
struct Heading {
    before: String,
    after: String,
    raw: String,
}

fn line(text: &str) -> (&str, &str) {
    text.split_at(text.find('\n').map_or(text.len(), |index| index + 1))
}

fn line_text(raw: &str) -> &str {
    raw.trim_end_matches(['\r', '\n'])
}

fn preamble(source: &str) -> (&str, &str) {
    let mut rest = source.strip_prefix('\u{feff}').unwrap_or(source);
    let (first, after) = line(rest);
    if line_text(first).trim_end() == "---" {
        let mut rows = after;
        let mut mapping = false;
        while !rows.is_empty() {
            let (raw, next) = line(rows);
            rows = next;
            let text = line_text(raw).trim_end();
            if matches!(text, "---" | "...") {
                if mapping {
                    rest = rows;
                }
                break;
            }
            mapping |= text.split_once(':').is_some_and(|(key, _)| {
                !key.is_empty()
                    && key
                        .chars()
                        .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-'))
            });
        }
    }
    while !rest.is_empty() {
        let (raw, next) = line(rest);
        if !line_text(raw).trim_matches([' ', '\t']).is_empty() {
            break;
        }
        rest = next;
    }
    (&source[..source.len() - rest.len()], rest)
}

fn heading(source: &str) -> Option<(&str, Heading, &str)> {
    let (first, rest) = line(source);
    let text = line_text(first).trim_end_matches([' ', '\t']);
    let unindented = text.trim_start_matches(' ');
    let indent = text.len() - unindented.len();
    if indent >= 4 || unindented.starts_with('\t') {
        return None;
    }
    if let Some(atx) = unindented
        .strip_prefix('#')
        .filter(|value| value.starts_with([' ', '\t']))
    {
        let contents = atx.trim_start_matches([' ', '\t']);
        let opening_len = first.len() - first[indent + 1..].len() + atx.len() - contents.len();
        let maybe_title = contents.trim_end_matches('#');
        let title = if maybe_title.ends_with([' ', '\t']) {
            maybe_title.trim_end()
        } else {
            contents
        };
        if !title.is_empty() && !title.chars().all(|c| c == '#') {
            return Some((
                title,
                Heading {
                    before: first[..opening_len].into(),
                    after: first[opening_len + title.len()..].into(),
                    raw: first.into(),
                },
                rest,
            ));
        }
    }
    // Recognize a one-line opening Setext heading. Block openers keep their
    // ordinary Markdown meaning even when the next line contains equals signs.
    let (underline, after) = line(rest);
    let marker = line_text(underline).trim_end_matches([' ', '\t']);
    let equals = marker.trim_start_matches(' ');
    if unindented.is_empty()
        || unindented.starts_with(['#', '>', '<', '-', '+', '*', '`', '~', '['])
        || !unindented.chars().any(|c| c.is_alphabetic())
        || equals.is_empty()
        || marker.len() - equals.len() >= 4
        || !equals.bytes().all(|byte| byte == b'=')
    {
        return None;
    }
    Some((
        unindented,
        Heading {
            before: first[..indent].into(),
            after: source[indent + unindented.len()..first.len() + underline.len()].into(),
            raw: source[..first.len() + underline.len()].into(),
        },
        after,
    ))
}

fn parse(path: &str, source: &str) -> (Value, Format) {
    let (prefix, first) = preamble(source);
    let (title, heading, prefix, body) = match heading(first) {
        Some((title, heading, body)) => (title, Some(heading), prefix, body),
        None => {
            let name = path.rsplit('/').next().unwrap();
            (
                name.rsplit_once('.').map_or(name, |(stem, _)| stem),
                None,
                "",
                source,
            )
        }
    };
    let title: String = title
        .chars()
        .scan(0, |len, ch| {
            *len += ch.len_utf8();
            (*len <= 512).then_some(ch)
        })
        .collect();
    let title = if title.trim().is_empty() {
        "Untitled document".into()
    } else {
        title
    };
    let format = Format {
        prefix: prefix.into(),
        title,
        heading,
    };
    (
        json!({"title":format.title,"body":body,"repo_markdown":true}),
        format,
    )
}

fn newline(source: &str) -> &str {
    if source
        .find('\n')
        .is_some_and(|index| source[..index].ends_with('\r'))
    {
        "\r\n"
    } else {
        "\n"
    }
}

fn render(fields: &Value, format: Option<&Format>) -> Result<String> {
    let title = fields["title"]
        .as_str()
        .context("Commit a design document before saving to the repository.")?;
    let body = fields["body"]
        .as_str()
        .context("The committed document has no Markdown body.")?;
    if let Some(format) = format {
        if let Some(heading) = &format.heading {
            if title == format.title {
                let stop = if heading.raw.ends_with('\n') || body.is_empty() {
                    ""
                } else {
                    newline(body)
                };
                return Ok(format!(
                    "{}{heading}{stop}{body}",
                    format.prefix,
                    heading = heading.raw
                ));
            }
            let stop = if heading.raw.ends_with('\n') || body.is_empty() {
                ""
            } else {
                newline(body)
            };
            let title = markdown_title(title);
            return Ok(format!(
                "{}{start}{title}{end}{stop}{body}",
                format.prefix,
                start = heading.before,
                end = heading.after
            ));
        }
        if title == format.title {
            return Ok(body.into());
        }
    }
    let (prefix, rest) = preamble(body);
    if heading(rest).is_some_and(|(existing, _, _)| existing == title.trim()) {
        return Ok(body.into());
    }
    let end = newline(body);
    let title = markdown_title(title);
    Ok(format!("{prefix}# {title}{end}{end}{rest}"))
}

fn markdown_title(title: &str) -> String {
    // A workspace title is a single visible line even if an older proposal
    // supplied one with embedded newlines.
    title.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Serialize)]
pub struct Entry {
    path: String,
    title: String,
}

pub fn list(repo: &Repository) -> Result<Vec<Entry>> {
    let git = git::Git::detect(repo)?;
    let mut paths = match git {
        Some(git) => git.paths()?,
        None => repo.paths()?,
    };
    paths.sort_unstable();
    paths.dedup();
    Ok(paths
        .into_iter()
        .filter_map(|path| {
            let prefix = repo.title_prefix(&path).ok().flatten()?;
            let (_, format) = parse(&path, &prefix);
            Some(Entry {
                path,
                title: format.title,
            })
        })
        .collect())
}

pub fn git_status(repo: &Repository) -> Result<Value> {
    Ok(serde_json::to_value(
        git::Git::detect(repo)?
            .map(|git| git.status())
            .transpose()?,
    )?)
}

fn check_path(repo: &Repository, path: &str) -> Result<()> {
    files::components(path)?;
    if let Some(git) = git::Git::detect(repo)? {
        git.check_path(path)?;
    }
    Ok(())
}

pub fn preferred_roots(db: &Connection, folder: &str, identity: &str) -> Result<Vec<String>> {
    let stored: Option<String> = db
        .query_row(
            "SELECT roots FROM repo_markdown_roots WHERE folder=? AND identity=?",
            [folder, identity],
            |row| row.get(0),
        )
        .optional()?;
    Ok(stored
        .map(|json| serde_json::from_str(&json))
        .transpose()?
        .unwrap_or_else(|| vec!["docs".into()]))
}

pub fn set_preferred_roots(
    db: &Connection,
    folder: &str,
    identity: &str,
    roots: Vec<String>,
) -> Result<Vec<String>> {
    ensure!(roots.len() <= 16, "Choose up to 16 preferred folders.");
    let mut unique = Vec::with_capacity(roots.len());
    for root in roots {
        let root = root.trim().trim_end_matches('/');
        ensure!(root == "." || files::relative_parts(root).is_some(),
            "Enter each preferred folder relative to the workspace. Use a dot for the workspace root.");
        if !unique.iter().any(|prior| prior == root) {
            unique.push(root.to_owned());
        }
    }
    db.execute(
        "INSERT OR REPLACE INTO repo_markdown_roots VALUES (?,?,?)",
        params![folder, identity, serde_json::to_string(&unique)?],
    )?;
    Ok(unique)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompareBase {
    WorkingTree,
    Head,
}

pub fn compare(
    db: &Connection,
    repo: &Repository,
    path: &str,
    version: i64,
    base: CompareBase,
) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let (head, fields) = workspace(&tx)?;
    ensure!(
        head == version,
        "The workspace has a newer committed version. Reopen Save to review it."
    );
    let bound = binding(&tx)?;
    tx.commit()?;
    if let Some(bound) = &bound {
        ensure!(
            bound.path == path,
            "The document path changed. Reopen Save to repository."
        );
    }
    check_path(repo, path)?;
    // Verify the real working-tree path even when comparing Git's blob.
    let disk = repo.read(path)?;
    let after = render_for_repo(
        db,
        repo,
        Some(path),
        &fields,
        bound.as_ref().and_then(|value| value.format.as_ref()),
    )?;
    let (before, baseline, revision) = match base {
        CompareBase::WorkingTree => disk.map_or((String::new(), "missing", None), |source| {
            (source.text, "file", None)
        }),
        CompareBase::Head => {
            let git = git::Git::detect(repo)?.context("This workspace has no Git HEAD.")?;
            let (revision, baseline) = git.baseline(path)?;
            match baseline {
                git::Baseline::NoHead => (String::new(), "no_head", None),
                git::Baseline::Missing => (String::new(), "missing", revision),
                git::Baseline::File(text) => (text, "file", revision),
            }
        }
    };
    let old: Vec<_> = before.split_inclusive('\n').collect();
    let new: Vec<_> = after.split_inclusive('\n').collect();
    let edits = crate::review_queue::line_edits(&old, &new);
    let mut old_position = 0;
    let mut new_position = 0;
    let truncated = edits.len() > 200;
    let changes: Vec<_> = edits
        .into_iter()
        .take(200)
        .map(|(range, inserted)| {
            new_position += range.start - old_position;
            let hunk = json!({
                "beforeLine":range.start+1, "afterLine":new_position+1,
                "removed":old[range.clone()], "added": inserted,
            });
            old_position = range.end;
            new_position += inserted.len();
            hunk
        })
        .collect();
    Ok(json!({"baseline":baseline,"revision":revision,"changes":changes,"truncated":truncated}))
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Resolution {
    Repository,
    Workspace,
    Merge { markdown: String },
}

struct Binding {
    path: String,
    expected: Option<String>,
    format: Option<Format>,
}

fn binding(db: &Connection) -> Result<Option<Binding>> {
    let stored: Option<(String, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT path, expected, format FROM repo_markdown_binding WHERE slot=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    stored
        .map(|(path, expected, format)| {
            Ok(Binding {
                path,
                expected,
                format: format
                    .map(|encoded| serde_json::from_str(&encoded))
                    .transpose()?,
            })
        })
        .transpose()
}

pub fn is_bound(db: &Connection) -> Result<bool> {
    Ok(binding(db)?.is_some())
}

pub fn bound_path(db: &Connection) -> Result<Option<String>> {
    Ok(binding(db)?.map(|bound| bound.path))
}

fn set_binding(
    db: &Connection,
    path: &str,
    expected: Option<&str>,
    format: Option<&Format>,
) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO repo_markdown_binding VALUES(1,?,?,?)",
        params![
            path,
            expected,
            format.map(serde_json::to_string).transpose()?
        ],
    )?;
    Ok(())
}

fn new_revision(db: &Connection, fields: &Value) -> Result<i64> {
    crate::store::validate_document(fields)?;
    db.execute("INSERT INTO versions(doc) VALUES(?)", [fields.to_string()])?;
    let version = db.last_insert_rowid();
    db.execute("INSERT INTO repo_markdown_revisions VALUES(?)", [version])?;
    Ok(version)
}

pub fn open(db: &mut Connection, repo: &Repository, path: &str) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some(binding) = binding(&tx)? {
        ensure!(
            binding.path == path,
            "This chat already has a document. Open another chat to switch files."
        );
        let (version, fields) = workspace(&tx)?;
        return Ok(json!({"path":path, "version":version, "title":fields["title"]}));
    }
    ensure!(
        crate::store::can_create_artifact(&tx)?,
        "This chat already has a document. Open another chat to switch files."
    );
    check_path(repo, path)?;
    let source = repo
        .read(path)?
        .context("This Markdown file is missing. Refresh the document list.")?;
    let (fields, format) = parse(path, &source.text);
    let version = new_revision(&tx, &fields)?;
    set_binding(&tx, path, Some(&source.hash), Some(&format))?;
    tx.commit()?;
    Ok(json!({"path":path,"version":version,"title":fields["title"]}))
}

fn workspace(db: &Connection) -> Result<(i64, Value)> {
    let version = crate::store::committed_versions(db)?
        .first()
        .copied()
        .context("Commit the document before saving to the repository.")?;
    let fields = crate::store::committed_version(db, version)?["fields"].take();
    ensure!(
        fields["title"].is_string(),
        "This document does not have a Markdown source."
    );
    Ok((version, fields))
}

fn current_hash(source: Option<&Source>) -> Option<&str> {
    source.map(|source| source.hash.as_str())
}

fn state(version: i64, bound: Option<&Binding>, disk: Option<&Source>, markdown: &str) -> Value {
    let mut result = json!({"path":bound.map(|value| &value.path),"version":version});
    if let Some(bound) = bound {
        let current = current_hash(disk);
        result["saved"] = json!(disk.is_some_and(|disk| disk.text == markdown));
        if current != bound.expected.as_deref() {
            result["conflict"] = json!({
                "observed": current, "repository": disk.map(|source| &source.text), "workspace":markdown,
            });
        }
    }
    result
}

fn render_for_repo(
    db: &Connection,
    repo: &Repository,
    path: Option<&str>,
    fields: &Value,
    format: Option<&Format>,
) -> Result<String> {
    let markdown = render(fields, format)?;
    Ok(crate::code_evidence::rewrite_markdown_for_repo(
        db,
        repo.path()?,
        path,
        &markdown,
    ))
}

pub fn status(db: &Connection, repo: &Repository) -> Result<Value> {
    let (version, fields) = workspace(db)?;
    let bound = binding(db)?;
    let disk = match &bound {
        Some(bound) => repo.read(&bound.path)?,
        None => None,
    };
    let markdown = render_for_repo(
        db,
        repo,
        bound.as_ref().map(|bound| bound.path.as_str()),
        &fields,
        bound.as_ref().and_then(|bound| bound.format.as_ref()),
    )?;
    Ok(state(version, bound.as_ref(), disk.as_ref(), &markdown))
}

pub fn save(db: &mut Connection, repo: &Repository, version: i64, path: &str) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (head, fields) = workspace(&tx)?;
    ensure!(
        head == version,
        "The workspace has a newer committed version. Review it before saving."
    );
    let bound = binding(&tx)?;
    if let Some(bound) = &bound {
        ensure!(
            bound.path == path,
            "The document path changed. Reopen Save to repository."
        );
    }
    let markdown = render_for_repo(
        &tx,
        repo,
        Some(path),
        &fields,
        bound.as_ref().and_then(|bound| bound.format.as_ref()),
    )?;
    ensure!(
        markdown.len() as u64 <= LIMIT && !markdown.contains('\0'),
        "Save UTF-8 Markdown up to {LIMIT} bytes."
    );
    check_path(repo, path)?;
    let expected = bound.as_ref().and_then(|bound| bound.expected.as_deref());
    if !repo.write(path, expected, &markdown)? {
        if bound.is_none() {
            bail!("A file already exists at this path. Choose another path to create a document.");
        }
        let current = repo.read(path)?;
        // An outside writer may have restored the expected bytes already.
        let mut result = state(head, bound.as_ref(), current.as_ref(), &markdown);
        result["changed"] = json!(true);
        return Ok(result);
    }
    set_binding(
        &tx,
        path,
        Some(&hash(&markdown)),
        bound.as_ref().and_then(|bound| bound.format.as_ref()),
    )?;
    tx.commit()?;
    Ok(json!({"path":path,"version":version,"saved":true}))
}

pub fn reconcile(
    db: &mut Connection,
    repo: &Repository,
    version: i64,
    observed: Option<&str>,
    choice: Resolution,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (head, fields) = workspace(&tx)?;
    let bound = binding(&tx)?.context("This document has no repository path.")?;
    let disk = repo.read(&bound.path)?;
    let current = current_hash(disk.as_ref());
    let previous = render_for_repo(&tx, repo, Some(&bound.path), &fields, bound.format.as_ref())?;
    if version != head || observed != current || current == bound.expected.as_deref() {
        let mut result = state(head, Some(&bound), disk.as_ref(), &previous);
        result["changed"] = json!(true);
        return Ok(result);
    }
    // Textarea input uses LF. Keep the repository's CRLF convention when
    // an author merges manually so the resulting Git diff stays focused.
    let normalized;
    let line_style = disk.as_ref().map_or(previous.as_str(), |disk| &disk.text);
    let markdown = match choice {
        Resolution::Repository => disk
            .as_ref()
            .context("The repository file is missing.")?
            .text
            .as_str(),
        Resolution::Workspace => &previous,
        Resolution::Merge { ref markdown } if newline(line_style) == "\r\n" => {
            normalized = markdown.replace("\r\n", "\n").replace('\n', "\r\n");
            &normalized
        }
        Resolution::Merge { ref markdown } => markdown.as_str(),
    };
    ensure!(
        markdown.len() as u64 <= LIMIT && !markdown.contains('\0'),
        "Use UTF-8 Markdown up to {LIMIT} bytes."
    );
    let (revision, format) = if markdown == previous && !matches!(choice, Resolution::Repository) {
        (head, bound.format)
    } else {
        let (updated, format) = parse(&bound.path, markdown);
        let revision = if fields == updated {
            head
        } else {
            new_revision(&tx, &updated)?
        };
        (revision, Some(format))
    };
    let saved = disk.as_ref().is_some_and(|disk| disk.text == markdown);
    set_binding(&tx, &bound.path, current, format.as_ref())?;
    tx.commit()?;
    Ok(json!({"path":bound.path,"version":revision,"saved":saved,"reconciled":true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headings_and_other_markdown_round_trip_without_reformatting() -> Result<()> {
        let cases = [
            ("\u{feff}---\r\nowner: team\r\n---\r\n\r\n  #  Retry design ### \r\n\r\nContent\r\n", "Retry design"),
            ("Retry design\n===================\n\nContent", "Retry design"),
            ("# Heading only", "Heading only"),
            ("# Heading only\r\n", "Heading only"),
            ("## Keep this section\n\nContent", "retry"),
            ("\u{feff}\n", "retry"),
            ("", "retry"),
        ];
        for (original, title) in cases {
            let (fields, format) = parse("docs/retry.md", original);
            assert_eq!(fields["title"], title);
            assert_eq!(render(&fields, Some(&format))?, original);
            crate::store::validate_document(&fields)?;
        }
        let (mut fields, format) = parse("docs/retry.md", "\n#  Retry design ###\n\nContent");
        fields["title"] = json!("Delivery retries");
        assert_eq!(
            render(&fields, Some(&format))?,
            "\n#  Delivery retries ###\n\nContent"
        );
        let (mut fields, format) = parse("docs/retry.md", "# Heading only");
        fields["body"] = json!("More details");
        assert_eq!(
            render(&fields, Some(&format))?,
            "# Heading only\nMore details"
        );
        Ok(())
    }

    #[test]
    fn saving_and_reopening_markdown_emits_portable_citations_and_preserves_round_trip(
    ) -> Result<()> {
        use std::{
            fs,
            path::Path,
            process::Command,
            time::{SystemTime, UNIX_EPOCH},
        };
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let root = std::env::temp_dir().join(format!(
            "workspace-repo-markdown-citations-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(root.join("src"))?;
        let root = root.canonicalize()?;
        let result = (|| -> Result<()> {
            let file = root.join("src/retry.js");
            let original = "const LIMIT = 3;\nexport function retry() {\n  return LIMIT;\n}\n";
            fs::write(&file, original)?;
            for args in [
                &["init", "--quiet"][..],
                &["config", "user.name", "Test"],
                &["config", "user.email", "test@example.invalid"],
                &["remote", "add", "origin", "https://github.com/acme/service.git"],
                &["add", "src/retry.js"],
                &["commit", "--quiet", "-m", "Add retry"],
            ] {
                let status = Command::new("git")
                    .args(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
                    .args(args)
                    .current_dir(&root)
                    .status()?;
                ensure!(status.success(), "git {args:?} failed");
            }
            let commit_out = Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&root)
                .output()?;
            let commit = String::from_utf8(commit_out.stdout)?.trim().to_owned();

            let mut db = crate::store::open(Path::new(":memory:"))?;
            let committed = crate::code_evidence::capture_for_agent(
                &db,
                &root,
                "src/retry.js",
                Some(2),
                Some(4),
                Some("retry".into()),
            )?;
            fs::write(&file, original.replace("LIMIT = 3", "LIMIT = 5"))?;
            let dirty = crate::code_evidence::capture_for_agent(
                &db,
                &root,
                "src/retry.js",
                Some(1),
                Some(4),
                None,
            )?;
            let body = format!(
                "Committed: {}\n\nWorking copy: {}\n",
                committed["citation"].as_str().unwrap(),
                dirty["citation"].as_str().unwrap()
            );
            let created =
                crate::store::create_document(&mut db, "codex", "create", "Retry design", &body)?;
            let version = crate::store::apply(
                &mut db,
                1,
                &[created["proposal_id"].as_i64().unwrap()],
            )?;

            let identity = crate::workspace::folder_identity(&root)?;
            let repo = Repository::open(&root, &identity)?;
            let preview = compare(
                &db,
                &repo,
                "docs/retry.md",
                version,
                CompareBase::WorkingTree,
            )?;
            assert_eq!(preview["baseline"], "missing");
            let proposed = preview["changes"][0]["added"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<String>();
            let saved = save(&mut db, &repo, version, "docs/retry.md")?;
            assert_eq!(saved["saved"], true);
            assert_eq!(status(&db, &repo)?["saved"], true);

            let on_disk = fs::read_to_string(root.join("docs/retry.md"))?;
            assert_eq!(proposed, on_disk);
            let expected_url = format!("https://github.com/acme/service/blob/{commit}/src/retry.js#L2-L4");
            assert!(on_disk.contains(&format!("({expected_url})")));
            assert!(on_disk.contains("(../src/retry.js#L1-L4)"));
            assert!(!on_disk.contains("repo-evidence:"));

            // Reopen in a brand-new DB and verify both citations open interactively.
            let mut reopened_db = crate::store::open(Path::new(":memory:"))?;
            open(&mut reopened_db, &repo, "docs/retry.md")?;
            assert_eq!(status(&reopened_db, &repo)?["saved"], true);
            let from_permalink = crate::code_evidence::open_citation(
                &reopened_db,
                Some(&root),
                Some("docs/retry.md"),
                &expected_url,
                None,
            )?;
            assert_eq!(from_permalink["matched"], true);
            assert_eq!(from_permalink["sourceAvailable"], true);
            assert!(from_permalink["evidence"]["source"]["text"]
                .as_str()
                .unwrap()
                .contains("LIMIT = 3"));

            let from_relative = crate::code_evidence::open_citation(
                &reopened_db,
                Some(&root),
                Some("docs/retry.md"),
                "../src/retry.js#L1-L4",
                None,
            )?;
            assert_eq!(from_relative["matched"], true);
            assert!(from_relative["evidence"]["source"]["text"]
                .as_str()
                .unwrap()
                .contains("LIMIT = 5"));
            Ok(())
        })();
        let _ = fs::remove_dir_all(&root);
        result
    }
}
