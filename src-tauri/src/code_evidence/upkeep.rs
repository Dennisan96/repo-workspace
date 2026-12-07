mod research;

use super::{
    audit::{self, Citation, Status},
    digest, has_symbol, inspect, read_working, scan_markdown_links, store_evidence, Evidence,
    EvidenceRepo, Revision, Source,
};
use crate::{
    citation_upkeep::{self, Job},
    provider::ProviderKind,
    session_store, store,
};
use anyhow::{ensure, Context, Result};
use research::{Finding, Quote};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::{self, Read},
    ops::Range,
    path::Path,
    time::{Duration, Instant},
};

const ACTOR: &str = "citation-upkeep";
const WORK_BUDGET: Duration = Duration::from_secs(90);
const INVESTIGATION_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_INVESTIGATIONS: usize = 4;

pub fn worker() -> Result<()> {
    let mut input = Vec::new();
    io::stdin().lock().take(32_769).read_to_end(&mut input)?;
    ensure!(input.len() <= 32_768, "Citation upkeep job is too large.");
    run(serde_json::from_slice(&input)?)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    href: String,
    label: String,
    status: String,
    reason: String,
    checked_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_href: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proposal_id: Option<i64>,
}

impl Entry {
    fn new(citation: &Citation, status: &'static str, reason: String, checked_at: i64) -> Self {
        Self {
            href: citation.href.clone(),
            label: citation.label.clone(),
            status: status.into(),
            reason,
            checked_at,
            previous_href: None,
            previous_label: None,
            proposal_id: None,
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Replacement {
    destination: Range<usize>,
    label: Option<(Range<usize>, String)>,
    evidence: Capture,
    wording: Option<(Range<usize>, String)>,
}

// Persist the verified revision and range without copying working-tree file
// contents into the queue. Publication reads the file again and checks its revision.
#[derive(Deserialize, Serialize)]
struct Capture {
    path: String,
    revision: Revision,
    start_line: usize,
    end_line: usize,
    symbol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
}

impl Capture {
    fn new(
        source: Source,
        start_line: usize,
        end_line: usize,
        symbol: Option<String>,
        summary: Option<String>,
    ) -> Self {
        Self {
            path: source.path,
            revision: source.revision,
            start_line,
            end_line,
            symbol,
            summary,
        }
    }

    fn evidence(&self, repo: EvidenceRepo<'_>) -> Result<Evidence> {
        let source = inspect(repo, &self.path)?;
        ensure!(
            source.revision == self.revision,
            "Citation evidence changed before publication."
        );
        Ok(Evidence {
            source,
            start_line: self.start_line,
            end_line: self.end_line,
            symbol: self.symbol.clone(),
            summary: self.summary.clone(),
        })
    }
}

#[derive(Deserialize, Serialize)]
struct Outcome {
    entry: Entry,
    replacement: Option<Replacement>,
    checked_files: BTreeMap<String, String>,
}

fn repo(job: &Job) -> EvidenceRepo<'_> {
    EvidenceRepo {
        path: Path::new(&job.binding.folder),
        identity: Some(&job.binding.identity),
    }
}

fn run(job: Job) -> Result<()> {
    let db = store::connect_read_only(&session_store::db_path(&job.data_root))?;
    let read = db.unchecked_transaction()?;
    if session_store::require_binding(&read, &job.session_id, &job.binding).is_err() {
        return Ok(());
    }
    let Some(doc) = store::document_meta(&read, &job.doc_id)? else {
        return Ok(());
    };
    let Ok((version, fields)) = store::read_committed_revision(&read, &job.doc_id, None) else {
        return Ok(());
    };
    if version != job.base_version || doc.repo_path != job.binding.folder {
        return Ok(());
    }
    let body = fields["body"]
        .as_str()
        .context("This version has no Markdown body.")?;
    ensure!(
        body.len() <= 512_000,
        "The document exceeds the citation upkeep size limit."
    );
    let repo = repo(&job);
    let citations = audit::collect(&read, repo, body, doc.file_path.as_deref(), None)?;
    let agent = agent_settings(&read, &job);
    let restored = restored_sources(&read, &job)?;
    // A link's byte offset identifies an occurrence within the pinned revision,
    // including repeated links with the same destination and label.
    let mut outcomes: BTreeMap<usize, Outcome> = citation_upkeep::progress(&read, &job)?
        .map(|saved| serde_json::from_str(&saved))
        .transpose()?
        .unwrap_or_default();
    read.commit()?;

    // The scheduler fingerprints cited paths. A private turn can also rely on
    // other files, so retry any checkpoint whose verified context has changed.
    let mut checked = BTreeMap::new();
    outcomes.retain(|_, outcome| {
        outcome
            .replacement
            .as_ref()
            .is_none_or(|replacement| replacement.evidence.evidence(repo).is_ok())
            && verify_context(repo, &outcome.checked_files, &mut checked).is_ok()
    });

    let started = Instant::now();
    let mut investigations = 0;
    for citation in citations
        .iter()
        .filter(|citation| citation.status != Status::Current)
    {
        let occurrence = citation.link.start;
        if outcomes.contains_key(&occurrence) {
            continue;
        }
        let checked_at = store::now_ms();
        let historical_reason =
            if restored.contains(&(citation.href.clone(), citation.label.clone())) {
                Some("This version restores the earlier evidence for the current source state.")
            } else if historical(body, citation) {
                Some("The claim refers to a specific past version or state.")
            } else {
                None
            };
        if let Some(reason) = historical_reason {
            outcomes.insert(
                occurrence,
                Outcome {
                    entry: Entry::new(citation, "historical", reason.into(), checked_at),
                    replacement: None,
                    checked_files: BTreeMap::new(),
                },
            );
            continue;
        }
        let mut attempted = false;
        let mut checked_files = BTreeMap::new();
        let result = if citation.status == Status::Moved {
            exact_move(repo, body, citation)
        } else if citation.status == Status::Unavailable {
            Err(anyhow::anyhow!(
                "{}",
                citation
                    .reason
                    .as_deref()
                    .unwrap_or("The original source is unavailable.")
            ))
        } else {
            match &agent {
                Err(error) => Err(anyhow::anyhow!("{error}")),
                Ok((kind, settings)) => {
                    // Give each investigation its full timeout. Running out of
                    // the cycle's budget says nothing about the claim.
                    if investigations >= MAX_INVESTIGATIONS
                        || started.elapsed() + INVESTIGATION_TIMEOUT > WORK_BUDGET
                    {
                        citation_upkeep::checkpoint(
                            &job,
                            &serde_json::to_string(&outcomes)?,
                            true,
                        )?;
                        return Ok(());
                    }
                    investigations += 1;
                    attempted = true;
                    investigate(
                        repo,
                        *kind,
                        settings,
                        body,
                        citation,
                        INVESTIGATION_TIMEOUT,
                        &mut checked_files,
                    )
                }
            }
        };
        let outcome = match result {
            Ok((replacement, reason)) => {
                let status = if replacement.wording.is_some() {
                    "proposed"
                } else {
                    "repaired"
                };
                Outcome {
                    entry: Entry::new(citation, status, reason, checked_at),
                    replacement: Some(replacement),
                    checked_files,
                }
            }
            Err(error) => Outcome {
                entry: Entry::new(
                    citation,
                    "unresolved",
                    concise_reason(&error.to_string()),
                    checked_at,
                ),
                replacement: None,
                checked_files,
            },
        };
        outcomes.insert(occurrence, outcome);
        if attempted
            && !citation_upkeep::checkpoint(&job, &serde_json::to_string(&outcomes)?, false)?
        {
            return Ok(());
        }
    }

    citation_upkeep::publish(&job, |tx| {
        publish(tx, &job, body, outcomes.into_values().collect())
    })?;
    Ok(())
}

fn agent_settings(db: &Connection, job: &Job) -> Result<(ProviderKind, Value)> {
    let harness: String = db
        .query_row(
            "SELECT harness FROM session_catalog WHERE session=?",
            [&job.session_id],
            |row| row.get(0),
        )
        .optional()?
        .context("No provider is configured for this document.")?;
    let kind =
        ProviderKind::try_from(harness.as_str()).map_err(|error| anyhow::anyhow!("{error}"))?;
    let settings = session_store::read_agent_settings(db, &job.session_id, &job.binding, &harness)?;
    Ok((kind, settings))
}

fn historical(body: &str, citation: &Citation) -> bool {
    let before = body[citation.block.start..citation.link.start].trim_end();
    let after = &body[citation.link.end..citation.block.end];
    // A trailing citation can follow the sentence's punctuation. Periods
    // inside a version or a decimal do not end the claim.
    let stop = ['.', '!', '?'];
    let sentence = before.trim_end_matches(stop);
    let start = sentence
        .rmatch_indices(stop)
        .find(|(index, _)| sentence[index + 1..].starts_with(char::is_whitespace))
        .map_or(0, |(index, _)| index + 1);
    let end = if before.len() != sentence.len() {
        0
    } else {
        after
            .match_indices(stop)
            .find(|(index, _)| after[index + 1..].starts_with(char::is_whitespace))
            .map_or(after.len(), |(index, _)| index)
    };
    let prose = format!("{} {}", &sentence[start..], &after[..end]).to_ascii_lowercase();
    let past_action = prose.match_indices("used to ").any(|(index, _)| {
        let prefix = &prose[..index];
        prefix.ends_with(char::is_whitespace)
            && !matches!(
                prefix.split_whitespace().next_back(),
                Some(
                    "is" | "are"
                        | "was"
                        | "were"
                        | "be"
                        | "been"
                        | "being"
                        | "get"
                        | "gets"
                        | "got"
                )
            )
    });
    past_action
        || prose.contains("previously ")
        || prose.contains("originally ")
        || prose
            .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '.')
            .any(|word| {
                word.strip_prefix('v').is_some_and(|suffix| {
                    suffix.starts_with(|ch: char| ch.is_ascii_digit())
                        && suffix.chars().all(|ch| ch.is_ascii_digit() || ch == '.')
                })
            })
        || [
            "in version ",
            "in release ",
            "as of version ",
            "at commit ",
            "in commit ",
        ]
        .iter()
        .any(|phrase| prose.contains(phrase))
}

type SourceSpan = (Range<usize>, Option<(Range<usize>, String)>);
fn source_span(body: &str, citation: &Citation) -> Result<SourceSpan> {
    let links = scan_markdown_links(&body[citation.link.clone()]);
    let [link] = links.as_slice() else {
        anyhow::bail!("The source link cannot be updated without rewriting its Markdown.");
    };
    ensure!(
        link.href == citation.href,
        "The source link cannot be updated safely."
    );
    let label = [
        "Verified current behavior",
        "Working copy",
        "Proposed change context",
    ]
    .into_iter()
    .find(|kind| {
        citation
            .label
            .strip_prefix(kind)
            .is_some_and(|rest| rest.starts_with(" · "))
            && super::parse_label_hints(Some(&citation.label))
                .revision_prefix
                .is_some()
    })
    .map(|kind| {
        (
            citation.link.start + 1..citation.link.start + link.label_end,
            kind.to_owned(),
        )
    });
    let destination = citation.link.start + link.dest_start..citation.link.start + link.dest_end;
    Ok((destination, label))
}

fn exact_move(
    repo: EvidenceRepo<'_>,
    body: &str,
    citation: &Citation,
) -> Result<(Replacement, String)> {
    let passage = citation
        .current
        .as_ref()
        .context("The moved passage is unavailable.")?;
    let path = citation
        .path
        .as_deref()
        .context("The source path is unavailable.")?;
    let source = inspect(repo, path)?;
    let original = citation
        .original
        .as_ref()
        .context("The original passage is unavailable.")?;
    let lines = source.text.lines().collect::<Vec<_>>();
    let selected = lines
        .get(passage.start_line - 1..passage.end_line)
        .context("The moved passage changed while checking.")?;
    ensure!(
        digest(selected.join("\n").as_bytes()) == original.fingerprint
            && audit::match_offsets(selected, &lines).take(2).count() == 1,
        "The moved passage changed while checking."
    );
    let (destination, label) = source_span(body, citation)?;
    Ok((
        Replacement {
            destination,
            label,
            evidence: Capture::new(
                source,
                passage.start_line,
                passage.end_line,
                citation.symbol.clone(),
                citation.summary.clone(),
            ),
            wording: None,
        },
        "The captured lines moved intact to a unique location in the same file.".into(),
    ))
}

fn investigate(
    repo: EvidenceRepo<'_>,
    kind: ProviderKind,
    settings: &Value,
    body: &str,
    citation: &Citation,
    timeout: Duration,
    checked_files: &mut BTreeMap<String, String>,
) -> Result<(Replacement, String)> {
    let (destination, label) = source_span(body, citation)?;
    let paragraph = &body[citation.block.clone()];
    ensure!(
        citation.block != citation.link && paragraph.len() <= 6_000,
        "The claim scope near this citation could not be established."
    );
    let result = research::investigate(repo, kind, settings.clone(), citation, paragraph, timeout)?;
    *checked_files = result.files;
    let (candidate, corroboration, wording, reason) = match result.finding {
        Finding::Supported {
            evidence,
            corroboration,
            reason,
        } => (evidence, corroboration, None, reason),
        Finding::Correction {
            evidence,
            corroboration,
            before,
            after,
            reason,
        } => {
            let range = correction_span(body, citation, &before, &after)?;
            (evidence, corroboration, Some((range, after)), reason)
        }
        Finding::Unresolved { reason } => anyhow::bail!("{}", concise_reason(&reason)),
    };
    ensure!(
        !reason.trim().is_empty(),
        "The provider did not explain how the code supports its conclusion."
    );
    let source = verified_quote(repo, &candidate, checked_files)?;
    verified_quote(repo, &corroboration, checked_files)?;
    let symbol = citation
        .symbol
        .clone()
        .filter(|symbol| candidate.text.lines().any(|line| has_symbol(line, symbol)));
    Ok((
        Replacement {
            destination,
            label,
            evidence: Capture::new(
                source,
                candidate.start_line,
                candidate.end_line,
                symbol,
                citation.summary.clone(),
            ),
            wording,
        },
        concise_reason(&reason),
    ))
}

fn verified_quote(
    repo: EvidenceRepo<'_>,
    quote: &Quote,
    files: &BTreeMap<String, String>,
) -> Result<Source> {
    let source = inspect(repo, &quote.path)?;
    ensure!(
        files.get(&quote.path) == Some(&source.revision.digest) && quote.verify(&source),
        "The reported source range could not be verified in the checkout."
    );
    Ok(source)
}

fn correction_span(
    body: &str,
    citation: &Citation,
    before: &str,
    after: &str,
) -> Result<Range<usize>> {
    let simple = |text: &str| {
        !text.trim().is_empty()
            && text.len() <= 1_000
            && !text.contains(['\r', '\n', '<', '>', '[', ']', '|', '\\'])
    };
    ensure!(
        simple(before) && simple(after) && before != after,
        "The proposed wording is not a bounded prose change."
    );
    let adjacent = &body[citation.block.start..citation.link.start];
    let adjacent = adjacent.rsplit('\n').next().unwrap_or_default();
    let prose = adjacent.trim_end_matches([' ', '\t', '(', '—']);
    ensure!(
        prose.ends_with(before)
            && !adjacent.contains(['[', ']'])
            && !body[citation.link.clone()].contains('\n'),
        "The proposed wording is not directly attached to this citation."
    );
    let start = citation.link.start - adjacent.len() + prose.len() - before.len();
    Ok(start..start + before.len())
}

fn concise_reason(reason: &str) -> String {
    let text = reason.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        "The claim could not be verified.".into()
    } else {
        text[..text.floor_char_boundary(text.len().min(600))].to_owned()
    }
}

fn revised_body(body: &str, mut edits: Vec<(Range<usize>, String)>) -> Result<String> {
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    let mut new_body = body.to_owned();
    let mut boundary = body.len();
    for (range, replacement) in edits {
        ensure!(
            range.end <= boundary,
            "Citation upkeep proposed overlapping edits."
        );
        boundary = range.start;
        new_body.replace_range(range, &replacement);
    }
    Ok(new_body)
}

fn ensure_history(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS citation_upkeep_history(
            id INTEGER PRIMARY KEY,
            doc_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            source_fingerprint TEXT NOT NULL,
            entry TEXT NOT NULL,
            FOREIGN KEY(doc_id,version) REFERENCES doc_versions(doc_id,version) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS citation_upkeep_history_scope ON citation_upkeep_history(doc_id,version,id);
        CREATE INDEX IF NOT EXISTS citation_upkeep_history_source ON citation_upkeep_history(doc_id,source_fingerprint);"
    )?;
    store::track_artifact_tables(db, &["citation_upkeep_history"])
}

fn propose(tx: &Transaction<'_>, job: &Job, head: i64, op: &str, body: String) -> Result<i64> {
    let proposal = store::propose_with_replies_tx(
        tx,
        &job.doc_id,
        &job.binding.folder,
        ACTOR,
        op,
        head,
        vec![store::Edit {
            target: "body".into(),
            value: json!(body),
        }],
        Vec::new(),
    )?;
    proposal["proposal_id"]
        .as_i64()
        .context("Citation proposal is unavailable.")
}

fn verify_context(
    repo: EvidenceRepo<'_>,
    files: &BTreeMap<String, String>,
    checked: &mut BTreeMap<String, String>,
) -> Result<()> {
    for (path, expected) in files {
        let current = match checked.get(path) {
            Some(hash) => hash,
            None => {
                let bytes =
                    read_working(repo, path)?.context("An investigated file disappeared.")?;
                checked
                    .entry(path.clone())
                    .or_insert_with(|| digest(&bytes))
            }
        };
        ensure!(
            current == expected,
            "Investigation context changed before publication."
        );
    }
    Ok(())
}

fn publish(tx: &Transaction<'_>, job: &Job, body: &str, mut outcomes: Vec<Outcome>) -> Result<()> {
    if outcomes.is_empty() {
        return Ok(());
    }
    let repo = repo(job);
    let mut source_edits = Vec::new();
    let mut corrections = Vec::new();
    let mut checked = BTreeMap::new();
    let mut superseded = Vec::new();
    for (index, outcome) in outcomes.iter_mut().enumerate() {
        superseded.push(outcome.entry.href.clone());
        verify_context(repo, &outcome.checked_files, &mut checked)?;
        let Some(replacement) = outcome.replacement.take() else {
            continue;
        };
        let evidence = replacement.evidence.evidence(repo)?;
        let id = store_evidence(tx, repo.path, &evidence)?;
        let href = format!("repo-evidence:{id}");
        let mut edits = vec![(replacement.destination, href.clone())];
        let label = replacement.label.map(|(range, kind)| {
            let kind = if kind == "Proposed change context" {
                kind.as_str()
            } else if evidence.source.revision.committed {
                "Verified current behavior"
            } else {
                "Working copy"
            };
            edits.push((range, evidence.escaped_citation_label(kind)));
            evidence.citation_label(kind)
        });
        if let Some(wording) = replacement.wording {
            edits.push(wording);
            corrections.push((index, edits));
        } else {
            outcome.entry.previous_href = Some(std::mem::replace(&mut outcome.entry.href, href));
            if let Some(label) = label {
                outcome.entry.previous_label =
                    Some(std::mem::replace(&mut outcome.entry.label, label));
            }
            source_edits.extend(edits);
        }
    }

    ensure_history(tx)?;
    // Supersede only unattended proposals for citations rechecked on this
    // revision. A user-authored or already committed change is independent.
    for href in superseded {
        tx.execute(
            "INSERT OR IGNORE INTO doc_dismissed
             SELECT p.id FROM citation_upkeep_history h
             JOIN doc_proposals p ON p.id=json_extract(h.entry,'$.proposalId')
             WHERE h.doc_id=? AND h.version=? AND json_extract(h.entry,'$.href')=?
             AND p.author=? AND p.committed IS NULL",
            params![job.doc_id, job.base_version, href, ACTOR],
        )?;
    }

    let mut head = job.base_version;
    let operation = format!("citation-upkeep:{}", job.job_token);
    if !source_edits.is_empty() {
        let updated = revised_body(body, source_edits.clone())?;
        let proposal = propose(tx, job, head, &operation, updated)?;
        head = store::apply_tx(tx, &job.doc_id, head, &[proposal])?;
        tx.execute(
            "INSERT INTO doc_revision_notes(doc_id,version,note) VALUES (?,?,?)",
            params![
                job.doc_id,
                head,
                "Citation upkeep refreshed source evidence."
            ],
        )?;
    }

    for (index, correction_edits) in corrections {
        let edits = source_edits
            .iter()
            .cloned()
            .chain(correction_edits)
            .collect();
        let corrected = revised_body(body, edits)?;
        let proposal = propose(tx, job, head, &format!("{operation}:{index}"), corrected)?;
        outcomes[index].entry.proposal_id = Some(proposal);
    }

    for outcome in outcomes {
        // Entries follow the citation addresses on the resulting revision. Original
        // versions keep their immutable citation destinations and prior history.
        tx.execute(
            "INSERT INTO citation_upkeep_history(doc_id,version,source_fingerprint,entry) VALUES (?,?,?,?)",
            params![job.doc_id, head, job.source_fingerprint, serde_json::to_string(&outcome.entry)?],
        )?;
    }
    Ok(())
}

fn has_history(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='citation_upkeep_history' AND type='table')",
        [], |row| row.get(0),
    )?)
}

fn restored_sources(db: &Connection, job: &Job) -> Result<HashSet<(String, String)>> {
    let mut restored = HashSet::new();
    if !has_history(db)? {
        return Ok(restored);
    }
    let mut repaired = db.prepare(
        "SELECT json_extract(entry,'$.previousHref'), coalesce(json_extract(entry,'$.previousLabel'), json_extract(entry,'$.label')), max(version)
         FROM citation_upkeep_history
         WHERE doc_id=? AND source_fingerprint=? AND version<? AND json_extract(entry,'$.status')='repaired'
         GROUP BY 1,2",
    )?;
    let candidates = repaired
        .query_map(
            params![job.doc_id, job.source_fingerprint, job.base_version],
            |row| {
                Ok((
                    (row.get::<_, String>(0)?, row.get::<_, String>(1)?),
                    row.get::<_, i64>(2)?,
                ))
            },
        )?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let Some(first_repair) = candidates.values().min() else {
        return Ok(restored);
    };

    // Follow the actual link transitions after the repair. A repository returning
    // to a previously observed commit can produce the same link as a user restore.
    let mut revisions = db.prepare(
        "SELECT v.version, json_extract(v.doc,'$.body'), EXISTS(
            SELECT 1 FROM doc_proposals p WHERE p.doc_id=v.doc_id AND p.committed=v.version AND p.author='You'
         ) FROM doc_versions v WHERE v.doc_id=?1 AND v.version BETWEEN ?2 AND ?3
         AND EXISTS(SELECT 1 FROM doc_proposals p WHERE p.doc_id=?1 AND p.committed>?2 AND p.committed<=?3 AND p.author='You')
         ORDER BY v.version",
    )?;
    let mut rows = revisions.query(params![job.doc_id, first_repair, job.base_version])?;
    let mut previous = HashSet::new();
    while let Some(row) = rows.next()? {
        let version: i64 = row.get(0)?;
        let body: String = row.get(1)?;
        let human: bool = row.get(2)?;
        let links: HashSet<_> = scan_markdown_links(&body)
            .into_iter()
            .map(|link| (link.href, link.label))
            .filter(|key| candidates.contains_key(key))
            .collect();
        restored.retain(|key| links.contains(key));
        if human {
            restored.extend(
                links
                    .difference(&previous)
                    .filter(|key| candidates[*key] < version)
                    .cloned(),
            );
        }
        previous = links;
    }
    Ok(restored)
}

pub fn history(db: &Connection, doc_id: &str, version: i64) -> Result<Value> {
    store::read_committed_revision(db, doc_id, Some(version))?;
    if !has_history(db)? {
        return Ok(json!({"entries":[]}));
    }
    let mut query = db.prepare(
        "SELECT entry FROM citation_upkeep_history WHERE doc_id=? AND version=? ORDER BY id DESC LIMIT 512",
    )?;
    let entries = query
        .query_map((doc_id, version), |row| row.get::<_, String>(0))?
        .map(|row| Ok(serde_json::from_str::<Value>(&row?)?))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"entries": entries}))
}

#[cfg(test)]
mod tests;
