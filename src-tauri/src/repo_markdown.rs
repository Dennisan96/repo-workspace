mod files;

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
            (&name[..name.len() - 3], None, "", source)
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
    Ok(repo
        .paths()?
        .into_iter()
        .filter_map(|path| {
            let source = repo.read(&path).ok().flatten()?;
            let (_, format) = parse(&path, &source.text);
            Some(Entry {
                path,
                title: format.title,
            })
        })
        .collect())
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

fn binding_in(db: &Connection, doc_id: &str) -> Result<Option<Binding>> {
    let stored: Option<(Option<String>, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT file_path, expected_hash, format FROM documents WHERE id = ?",
            [doc_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    match stored {
        Some((Some(path), expected, format)) => Ok(Some(Binding {
            path,
            expected,
            format: format
                .map(|encoded| serde_json::from_str(&encoded))
                .transpose()?,
        })),
        _ => Ok(None),
    }
}

#[allow(dead_code)]
pub fn is_bound_doc(db: &Connection, doc_id: &str) -> Result<bool> {
    Ok(binding_in(db, doc_id)?.is_some())
}

fn set_binding_in(
    db: &Connection,
    doc_id: &str,
    path: &str,
    expected: Option<&str>,
    format: Option<&Format>,
) -> Result<()> {
    let now = crate::store::now_ms();
    db.execute(
        "UPDATE documents SET file_path = ?, expected_hash = ?, format = ?, updated_at = ? WHERE id = ?",
        params![
            path,
            expected,
            format.map(serde_json::to_string).transpose()?,
            now,
            doc_id,
        ],
    )?;
    Ok(())
}

fn new_revision_in(db: &Connection, doc_id: &str, fields: &Value) -> Result<i64> {
    crate::store::validate_document(fields)?;
    let version = crate::store::next_version_in(db, doc_id)?;
    db.execute(
        "INSERT INTO doc_versions(doc_id, version, doc, is_repo_revision) VALUES (?, ?, ?, 1)",
        params![doc_id, version, fields.to_string()],
    )?;
    crate::store::touch_document(db, doc_id, fields["title"].as_str())?;
    Ok(version)
}

pub fn open_doc(
    db: &mut Connection,
    repo: &Repository,
    repo_path: &str,
    path: &str,
    new_doc_id: &str,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some(existing_id) = crate::store::find_document_by_file(&tx, repo_path, path)? {
        let (version, fields) = workspace_in(&tx, &existing_id)?;
        crate::store::touch_document(&tx, &existing_id, fields["title"].as_str())?;
        tx.commit()?;
        return Ok(json!({
            "docId": existing_id,
            "path": path,
            "version": version,
            "title": fields["title"],
            "existing": true
        }));
    }
    let source = repo
        .read(path)?
        .context("This Markdown file is missing. Refresh the document list.")?;
    let (fields, format) = parse(path, &source.text);
    let now = crate::store::now_ms();
    tx.execute(
        "INSERT INTO documents(id, repo_path, file_path, title, expected_hash, format, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            new_doc_id,
            repo_path,
            path,
            fields["title"].as_str().unwrap_or(""),
            source.hash,
            serde_json::to_string(&format)?,
            now,
            now,
        ],
    )?;
    let version = new_revision_in(&tx, new_doc_id, &fields)?;
    tx.commit()?;
    Ok(json!({
        "docId": new_doc_id,
        "path": path,
        "version": version,
        "title": fields["title"],
        "existing": false
    }))
}

fn workspace_in(db: &Connection, doc_id: &str) -> Result<(i64, Value)> {
    let version = crate::store::committed_versions_in(db, doc_id)?
        .first()
        .copied()
        .context("Commit the document before saving to the repository.")?;
    let fields = crate::store::committed_version_in(db, doc_id, version)?["fields"].take();
    ensure!(
        fields["title"].is_string(),
        "This document does not have a Markdown source."
    );
    Ok((version, fields))
}

fn current_hash(source: Option<&Source>) -> Option<&str> {
    source.map(|source| source.hash.as_str())
}

fn state(
    doc_id: &str,
    version: i64,
    bound: Option<&Binding>,
    disk: Option<&Source>,
    markdown: &str,
) -> Value {
    let mut result = json!({
        "docId": doc_id,
        "path": bound.map(|value| &value.path),
        "version": version
    });
    if let Some(bound) = bound {
        let current = current_hash(disk);
        result["saved"] = json!(disk.is_some_and(|disk| disk.text == markdown));
        if current != bound.expected.as_deref() {
            result["conflict"] = json!({
                "observed": current,
                "repository": disk.map(|source| &source.text),
                "workspace": markdown,
            });
        }
    }
    result
}

pub fn status_doc(db: &Connection, doc_id: &str, repo: &Repository) -> Result<Value> {
    let (version, fields) = workspace_in(db, doc_id)?;
    let bound = binding_in(db, doc_id)?;
    let disk = match &bound {
        Some(bound) => repo.read(&bound.path)?,
        None => None,
    };
    let markdown = render(
        &fields,
        bound.as_ref().and_then(|bound| bound.format.as_ref()),
    )?;
    Ok(state(
        doc_id,
        version,
        bound.as_ref(),
        disk.as_ref(),
        &markdown,
    ))
}

pub fn save_doc(
    db: &mut Connection,
    doc_id: &str,
    repo_path: &str,
    repo: &Repository,
    version: i64,
    path: &str,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (head, fields) = workspace_in(&tx, doc_id)?;
    ensure!(
        head == version,
        "The workspace has a newer committed version. Review it before saving."
    );
    let bound = binding_in(&tx, doc_id)?;
    if let Some(bound) = &bound {
        ensure!(
            bound.path == path,
            "The document path changed. Reopen Save to repository."
        );
    } else if let Some(other) = crate::store::find_document_by_file(&tx, repo_path, path)? {
        ensure!(
            other == doc_id,
            "A file already exists at this path. Choose another path to create a document."
        );
    }
    let markdown = render(
        &fields,
        bound.as_ref().and_then(|bound| bound.format.as_ref()),
    )?;
    ensure!(
        markdown.len() as u64 <= LIMIT && !markdown.contains('\0'),
        "Save UTF-8 Markdown up to {LIMIT} bytes."
    );
    let expected = bound.as_ref().and_then(|bound| bound.expected.as_deref());
    if !repo.write(path, expected, &markdown)? {
        if bound.is_none() {
            bail!("A file already exists at this path. Choose another path to create a document.");
        }
        let current = repo.read(path)?;
        // An outside writer may have restored the expected bytes already.
        let mut result = state(doc_id, head, bound.as_ref(), current.as_ref(), &markdown);
        result["changed"] = json!(true);
        return Ok(result);
    }
    set_binding_in(
        &tx,
        doc_id,
        path,
        Some(&hash(&markdown)),
        bound.as_ref().and_then(|bound| bound.format.as_ref()),
    )?;
    tx.commit()?;
    Ok(json!({"docId": doc_id, "path": path, "version": version, "saved": true}))
}

pub fn reconcile_doc(
    db: &mut Connection,
    doc_id: &str,
    repo: &Repository,
    version: i64,
    observed: Option<&str>,
    choice: Resolution,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (head, fields) = workspace_in(&tx, doc_id)?;
    let bound = binding_in(&tx, doc_id)?.context("This document has no repository path.")?;
    let disk = repo.read(&bound.path)?;
    let current = current_hash(disk.as_ref());
    let previous = render(&fields, bound.format.as_ref())?;
    if version != head || observed != current || current == bound.expected.as_deref() {
        let mut result = state(doc_id, head, Some(&bound), disk.as_ref(), &previous);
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
            new_revision_in(&tx, doc_id, &updated)?
        };
        (revision, Some(format))
    };
    let saved = disk.as_ref().is_some_and(|disk| disk.text == markdown);
    set_binding_in(&tx, doc_id, &bound.path, current, format.as_ref())?;
    tx.commit()?;
    Ok(json!({
        "docId": doc_id,
        "path": bound.path,
        "version": revision,
        "saved": saved,
        "reconciled": true
    }))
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
}
