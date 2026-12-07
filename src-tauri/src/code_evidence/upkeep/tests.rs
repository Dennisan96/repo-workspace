use super::*;
use crate::{code_evidence, review_queue};
use std::{fs, path::PathBuf};

struct Fixture {
    _root: tempfile::TempDir,
    job: Job,
    db: Connection,
    file: PathBuf,
    body: String,
    original: String,
}

impl Fixture {
    fn new() -> Result<Self> {
        let root = tempfile::tempdir()?;
        let folder = root.path().canonicalize()?;
        let file = folder.join("limit.js");
        fs::write(
            &file,
            "const setup = true;\nexport const concurrency = 2;\n",
        )?;
        let mut db = store::open(Path::new(":memory:"))?;
        let job = Job {
            data_root: folder.clone(),
            session_id: "session".into(),
            binding: session_store::FolderBinding {
                folder: folder.to_str().unwrap().into(),
                identity: crate::workspace::folder_identity(&folder)?,
            },
            doc_id: "note".into(),
            base_version: 2,
            source_fingerprint: "fixture".into(),
            job_token: "test-job".into(),
        };
        let capture = code_evidence::capture_for_agent(
            &db,
            repo(&job),
            "limit.js",
            Some(2),
            Some(2),
            None,
            None,
        )?;
        let original = format!("repo-evidence:{}", capture["id"].as_str().unwrap());
        let body = format!("The default is 2 [implementation]({original}).\n\nIn v6 it was 2 [old behavior]({original}).\n");
        let tx = db.transaction()?;
        let draft = store::create_document_tx(
            &tx,
            &job.doc_id,
            &job.binding.folder,
            "You",
            "create",
            "Concurrency",
            &body,
        )?;
        store::apply_tx(
            &tx,
            &job.doc_id,
            1,
            &[draft["proposal_id"].as_i64().unwrap()],
        )?;
        tx.commit()?;
        Ok(Self {
            _root: root,
            job,
            db,
            file,
            body,
            original,
        })
    }
}

#[test]
fn historical_scope_follows_the_claim_next_to_the_citation() -> Result<()> {
    let fixture = Fixture::new()?;
    for (prose, expected) in [
        ("The default timeout is 1.5 seconds SOURCE.", false),
        ("The counter is used to select a free slot SOURCE.", false),
        (
            "In v6 admission waited. Admission now runs immediately SOURCE.",
            false,
        ),
        (
            "Admission runs immediately SOURCE. In v6 admission waited.",
            false,
        ),
        ("In p-limit v6.2.0, admission waited. SOURCE", true),
        ("In version 6.2 the queue waited SOURCE.", true),
        ("The old queue used to wait SOURCE.", true),
    ] {
        let body = prose.replace("SOURCE", &format!("[implementation]({})", fixture.original));
        let citations = audit::collect(&fixture.db, repo(&fixture.job), &body, None, None)?;
        assert_eq!(historical(&body, &citations[0]), expected, "{prose}");
    }
    Ok(())
}

#[test]
fn unique_move_keeps_label_and_prose_and_creates_an_attributed_reversible_version() -> Result<()> {
    let mut fixture = Fixture::new()?;
    fs::write(
        &fixture.file,
        "// New heading\nconst setup = true;\nexport const concurrency = 2;\n",
    )?;
    let repo = repo(&fixture.job);
    let citations = audit::collect(&fixture.db, repo, &fixture.body, None, None)?;
    assert_eq!(citations.len(), 2);
    assert!(citations[0].status == Status::Moved);
    assert!(!historical(&fixture.body, &citations[0]));
    assert!(historical(&fixture.body, &citations[1]));
    let (replacement, reason) = exact_move(repo, &fixture.body, &citations[0])?;
    let repaired = Outcome {
        entry: Entry::new(&citations[0], "repaired", reason, 1),
        replacement: Some(replacement),
        checked_files: BTreeMap::new(),
    };
    let pinned = Outcome {
        entry: Entry::new(&citations[1], "historical", "Explicitly about v6".into(), 1),
        replacement: None,
        checked_files: BTreeMap::new(),
    };
    store::proposal_transaction(&mut fixture.db, |tx| {
        publish(tx, &fixture.job, &fixture.body, vec![repaired, pinned])
    })?;
    let old = store::read_committed_revision(&fixture.db, "note", Some(2))?.1;
    let new = store::read_committed_revision(&fixture.db, "note", Some(3))?.1;
    let entries = history(&fixture.db, "note", 3)?;
    let refreshed = entries["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["status"] == "repaired")
        .unwrap();
    let href = refreshed["href"].as_str().unwrap();
    assert_eq!(refreshed["previousHref"], fixture.original);
    assert_eq!(
        new["body"]
            .as_str()
            .unwrap()
            .replacen(href, &fixture.original, 1),
        fixture.body
    );
    assert_eq!(old["body"], fixture.body);
    assert_eq!(history(&fixture.db, "note", 2)?, json!({"entries":[]}));
    assert_eq!(
        code_evidence::open_citation(&fixture.db, repo, None, href, None)?["evidence"]["startLine"],
        3
    );
    assert_eq!(
        code_evidence::open_citation(&fixture.db, repo, None, &fixture.original, None)?["evidence"]
            ["startLine"],
        2
    );
    assert_eq!(
        fixture.db.query_row(
            "SELECT author FROM doc_proposals WHERE doc_id='note' AND committed=3",
            [],
            |row| row.get::<_, String>(0)
        )?,
        ACTOR
    );
    assert_eq!(
        store::version_history_in(&fixture.db, "note")?[0]["note"],
        "Citation upkeep refreshed source evidence."
    );
    // Restore the old source using the same version-review path as other changes.
    let reverse = store::propose_in(
        &mut fixture.db,
        "note",
        &fixture.job.binding.folder,
        "You",
        "restore",
        3,
        vec![store::Edit {
            target: "body".into(),
            value: old["body"].clone(),
        }],
    )?;
    let changes = review_queue::list_doc(&fixture.db, "note")?;
    let picks = serde_json::from_value(json!([{"proposal":reverse["proposal_id"],"index":0}]))?;
    assert_eq!(
        review_queue::commit_doc(&mut fixture.db, "note", 3, "restore-reviewed", picks, None)?,
        4
    );
    assert_eq!(
        store::read_committed_revision(&fixture.db, "note", Some(4))?.1["body"],
        fixture.body
    );
    assert!(changes.to_string().contains("implementation"));
    fixture.job.base_version = 4;
    assert!(restored_sources(&fixture.db, &fixture.job)?
        .contains(&(fixture.original.clone(), "implementation".into())));
    // Returning to the same source through automatic revisions must release
    // the earlier user restore once that evidence has left the document.
    for (head, fields) in [(4, &new), (5, &old)] {
        let change = store::propose_in(
            &mut fixture.db,
            "note",
            &fixture.job.binding.folder,
            ACTOR,
            &format!("checkout-{head}"),
            head,
            vec![store::Edit {
                target: "body".into(),
                value: fields["body"].clone(),
            }],
        )?;
        let id = change["proposal_id"].as_i64().unwrap();
        fixture.job.base_version = store::apply_in(&mut fixture.db, "note", head, &[id])?;
    }
    assert!(restored_sources(&fixture.db, &fixture.job)?.is_empty());

    fixture.job.source_fingerprint = "different checkout state".into();
    assert!(restored_sources(&fixture.db, &fixture.job)?.is_empty());
    Ok(())
}

#[test]
fn correction_is_one_review_hunk_and_a_racing_source_change_rolls_back() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let updated = "const setup = true;\nexport const concurrency = 3;\n";
    let caller = fixture.job.data_root.join("caller.js");
    let caller_text = "export const defaultLimit = concurrency;\n";
    fs::write(&fixture.file, updated)?;
    fs::write(&caller, caller_text)?;
    let repo = repo(&fixture.job);
    let citations = audit::collect(&fixture.db, repo, &fixture.body, None, None)?;
    let citation = &citations[0];
    assert!(citation.status == Status::Changed);
    assert!(correction_span(&fixture.body, citation, "The default is 2", "[link](url)").is_err());
    let outcome = || -> Result<Outcome> {
        Ok(Outcome {
            entry: Entry::new(
                citation,
                "proposed",
                "The implementation now uses a different default.".into(),
                1,
            ),
            replacement: Some(Replacement {
                destination: source_span(&fixture.body, citation)?.0,
                label: None,
                evidence: Capture::new(inspect(repo, "limit.js")?, 2, 2, None, None),
                wording: Some((
                    correction_span(
                        &fixture.body,
                        citation,
                        "The default is 2",
                        "The default is 3",
                    )?,
                    "The default is 3".into(),
                )),
            }),
            checked_files: BTreeMap::from([("caller.js".into(), digest(caller_text.as_bytes()))]),
        })
    };
    let stale = outcome()?;
    fs::write(&fixture.file, updated.replace("3", "4"))?;
    assert!(store::proposal_transaction(&mut fixture.db, |tx| publish(
        tx,
        &fixture.job,
        &fixture.body,
        vec![stale]
    ))
    .is_err());
    assert_eq!(history(&fixture.db, "note", 2)?, json!({"entries":[]}));
    fs::write(&fixture.file, updated)?;
    let stale_context = outcome()?;
    fs::write(&caller, "export const defaultLimit = 4;\n")?;
    assert!(store::proposal_transaction(&mut fixture.db, |tx| publish(
        tx,
        &fixture.job,
        &fixture.body,
        vec![stale_context]
    ))
    .is_err());
    assert_eq!(history(&fixture.db, "note", 2)?, json!({"entries":[]}));
    fs::write(&caller, caller_text)?;
    let verified = outcome()?;
    store::proposal_transaction(&mut fixture.db, |tx| {
        publish(tx, &fixture.job, &fixture.body, vec![verified])
    })?;
    assert_eq!(
        store::read_committed_revision(&fixture.db, "note", None)?.1["body"],
        fixture.body
    );
    let changes = review_queue::list_doc(&fixture.db, "note")?;
    let hunks = changes["changes"]
        .as_array()
        .context("Missing review hunks")?;
    assert_eq!(hunks.len(), 1);
    assert!(hunks[0]["after"]
        .as_str()
        .unwrap()
        .starts_with("The default is 3 [implementation](repo-evidence:"));
    assert_eq!(hunks[0]["author"], ACTOR);
    assert_eq!(
        history(&fixture.db, "note", 2)?["entries"][0]["proposalId"],
        hunks[0]["proposal"]
    );
    Ok(())
}
