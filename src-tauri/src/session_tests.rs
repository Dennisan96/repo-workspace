use super::*;
use std::{
    fs::{self, File},
    process, thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const CHAT: &str = "00000000-0000-4000-8000-000000000001";
const RUN: &str = "00000000-0000-4000-8000-000000000002";
const NEXT_RUN: &str = "00000000-0000-4000-8000-000000000003";

struct WorkspaceFixture {
    home: PathBuf,
    repo: PathBuf,
    data: PathBuf,
    host: Shared,
}

impl WorkspaceFixture {
    fn new() -> Result<Self> {
        let home = std::env::temp_dir().canonicalize()?.join(format!(
            "repo-workspace-turn-{}-{}",
            process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
        ));
        let repo = home.join("project");
        let data = home.join("data");
        fs::create_dir_all(&repo)?;
        let fixture = Self {
            home,
            repo,
            data,
            host: Shared::default(),
        };
        fixture.call("bind_folder", json!({"path": fixture.repo}))?;
        Ok(fixture)
    }

    fn call(&self, command: &str, args: Value) -> Result<Value> {
        self.call_from(&self.host, command, args)
    }

    fn call_from(&self, state: &Shared, command: &str, args: Value) -> Result<Value> {
        let request = serde_json::from_value(json!({"command":command,"args":args}))?;
        dispatch(&self.data, state, CHAT, request).map_err(|error| anyhow!(error))
    }

    fn binding(&self) -> Value {
        self.call("use_folder", json!({"sourceId":CHAT})).unwrap()
    }

    fn snapshot(&self) -> Result<Value> {
        self.call("turn_snapshot", json!({}))
    }

    fn claim(
        &self,
        submission: &Submission,
    ) -> Result<(rusqlite::Connection, File, session_store::Snapshot)> {
        let mut db = folders(&self.data)?;
        let claim = session_store::lock(&self.data, CHAT)?.context("chat lock")?;
        let session = self.host.session(CHAT).unwrap();
        let workspace = session.workspace.lock().unwrap();
        let (snapshot, _) = session_store::claim(
            &mut db,
            CHAT,
            &Intent {
                submission,
                folder: &self.repo,
                folder_identity: workspace.folder_identity.as_deref().unwrap(),
                artifact_db: workspace.db.as_deref().unwrap(),
                resume: submission.resume.as_deref(),
                external: submission.external,
            },
            None,
            None,
        )?;
        Ok((db, claim, snapshot))
    }

    fn wait(&self, ready: impl Fn(&Value) -> bool) -> Result<Value> {
        let boundary = Instant::now() + Duration::from_secs(5);
        loop {
            let stored = self.snapshot()?;
            if ready(&stored) {
                return Ok(stored);
            }
            ensure!(
                Instant::now() < boundary,
                "No matching turn state: {stored}"
            );
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for WorkspaceFixture {
    fn drop(&mut self) {
        self.host.shutdown();
        let _ = fs::remove_dir_all(&self.home);
    }
}

fn submission(fixture: &WorkspaceFixture, run: &str, revision: i64) -> Submission {
    serde_json::from_value(json!({
        "runId":run, "expectedRevision":revision, "binding":fixture.binding(),
        "harness":"codex", "prompt":"Review the attached section.",
        "userItem":{"id":run,"kind":"user","text":"Review the attached section.","displayText":"Review §1",
                    "references":[{"id":"reference","number":1,"label":" §1 ","excerpt":"Delivery"}]}
    })).unwrap()
}

#[test]
fn workspace_theme_defaults_persists_and_rejects_unsupported_values() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let read = || fixture.call("list_sessions", json!({}));
    let set = |key: &str, value: &str| {
        fixture.call("set_workspace_pref", json!({"key":key,"value":value}))
    };
    assert_eq!(read()?["theme"], "manuscript");

    set("theme", "espresso")?;
    assert_eq!(read()?["theme"], "espresso");
    set("theme", "manuscript")?;
    assert_eq!(read()?["theme"], "manuscript");
    set("theme", "obsidian")?;
    assert_eq!(read()?["theme"], "obsidian");
    set("theme", "editorial")?;
    assert_eq!(read()?["theme"], "editorial");
    assert!(set("theme", "unknown").is_err());
    assert!(set("unknown", "espresso").is_err());
    assert_eq!(read()?["theme"], "editorial");

    folders(&fixture.data)?.execute(
        "UPDATE workspace_prefs SET value = 'unknown' WHERE key = 'theme'",
        [],
    )?;
    assert_eq!(read()?["theme"], "manuscript");
    Ok(())
}

#[test]
fn workspace_theme_migration_ignores_invalid_values_and_preserves_saved_selection() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let read = || fixture.call("list_sessions", json!({}));
    let migrate = |theme: Value| {
        fixture.call(
            "migrate_client_state",
            json!({"payload":{"prefs":{"theme":theme}}}),
        )
    };
    migrate(json!("unknown"))?;
    migrate(json!(true))?;
    assert_eq!(read()?["theme"], "manuscript");
    migrate(json!("espresso"))?;
    assert_eq!(read()?["theme"], "espresso");
    migrate(json!("swiss"))?;
    assert_eq!(read()?["theme"], "espresso");
    Ok(())
}

#[test]
fn workspace_typography_and_density_validate_persist_and_migrate() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let read = || fixture.call("list_sessions", json!({}));
    let set = |key: &str, value: &str| {
        fixture.call("set_workspace_pref", json!({"key": key, "value": value}))
    };
    let migrate =
        |prefs: Value| fixture.call("migrate_client_state", json!({"payload": {"prefs": prefs}}));

    migrate(json!({"docFont": "invalid", "uiDensity": true}))?;
    assert_eq!(read()?["docFont"], "theme");
    assert_eq!(read()?["uiDensity"], "comfortable");
    migrate(json!({"docFont": "serif", "uiDensity": "compact"}))?;
    assert_eq!(read()?["docFont"], "serif");
    assert_eq!(read()?["uiDensity"], "compact");

    set("docFont", "sans")?;
    set("uiDensity", "comfortable")?;
    assert_eq!(
        set("docFont", "monospace").unwrap_err().to_string(),
        "Unknown document heading font"
    );
    assert_eq!(
        set("uiDensity", "dense").unwrap_err().to_string(),
        "Unknown interface density"
    );
    migrate(json!({"docFont": "theme", "uiDensity": "compact"}))?;
    assert_eq!(read()?["docFont"], "sans");
    assert_eq!(read()?["uiDensity"], "comfortable");
    Ok(())
}

#[test]
fn agent_settings_migrate_by_field_and_binding_and_are_removed_on_delete() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let binding = fixture.binding();
    fixture.call(
        "upsert_session",
        json!({"session":{"folder":binding["folder"]}}),
    )?;
    let migrate = |model: &str, permission: &str| {
        fixture.call(
            "migrate_client_state",
            json!({"payload":{"agentSettings":[{
                "sessionId":CHAT, "folder":binding["folder"], "identity":binding["identity"],
                "harness":"codex", "settings":{"model":model,"permissionMode":permission}
            }]}}),
        )
    };
    let read = |harness: &str| {
        fixture.call(
            "read_agent_settings",
            json!({"binding":binding,"harness":harness}),
        )
    };
    let set = |field: &str, value: Value| {
        fixture.call(
            "set_agent_setting",
            json!({"binding":binding,"harness":"codex","field":field,"value":value}),
        )
    };
    set("model", json!("newer"))?;
    migrate("legacy", "untrusted")?;
    assert_eq!(
        read("codex")?,
        json!({"model":"newer","permissionMode":"untrusted"})
    );
    assert_eq!(read("claude")?, json!({}));
    set("permissionMode", Value::Null)?;
    migrate("legacy", "never")?;
    assert_eq!(read("codex")?, json!({"model":"newer"}));

    let other = fixture.home.join("other");
    fs::create_dir(&other)?;
    let other_binding = fixture.call("bind_folder", json!({"path":other}))?;
    assert_eq!(
        fixture.call(
            "read_agent_settings",
            json!({"binding":other_binding,"harness":"codex"})
        )?,
        json!({})
    );
    assert!(set("model", json!("stale folder")).is_err());
    fixture.call("bind_folder", json!({"path":fixture.repo}))?;
    assert_eq!(read("codex")?, json!({"model":"newer"}));

    fixture.call("manage_session", json!({"operation":{"kind":"delete"}}))?;
    migrate("legacy", "never")?;
    let count: i64 = folders(&fixture.data)?.query_row(
        "SELECT count(*) FROM session_agent_settings WHERE session=?",
        [CHAT],
        |row| row.get(0),
    )?;
    assert_eq!(count, 0);
    Ok(())
}

#[test]
fn chat_import_and_turn_claims_are_revision_checked_and_idempotent() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let empty = fixture.snapshot()?;
    assert_eq!(empty["revision"], 0);
    assert!(empty["turn"].is_null());
    let legacy = json!({"items":[{"id":"old","kind":"user","text":"Old question"}],"remote":"original","harness":"codex"});
    let import = json!({"data":legacy.to_string(),"expectedRevision":0});
    assert_eq!(fixture.call("save_chat", import.clone())?["revision"], 1);
    assert_eq!(fixture.call("save_chat", import)?["chat"], legacy);
    assert!(fixture
        .call("save_chat", json!({"data":"{\"items\":[]}"}))
        .is_err());
    assert!(fixture
        .call(
            "turn_submit",
            serde_json::to_value(submission(&fixture, RUN, 0))?
        )
        .unwrap_err()
        .to_string()
        .contains("The chat changed"));

    let submission = submission(&fixture, RUN, 1);
    let (_, claim, starting) = fixture.claim(&submission)?;
    let attached = Shared::default();
    assert_eq!(
        fixture.call_from(&attached, "use_folder", json!({"sourceId":CHAT}))?,
        fixture.binding(),
    );
    assert_eq!(
        fixture.call_from(&attached, "turn_submit", serde_json::to_value(&submission)?)?,
        serde_json::to_value(&starting)?,
    );
    assert!(fixture
        .call_from(
            &attached,
            "turn_snapshot",
            json!({"since":starting.revision})
        )?
        .is_null());
    let mut different = submission.clone();
    different.prompt.push_str(" Do it twice.");
    assert!(fixture
        .call_from(&attached, "turn_submit", serde_json::to_value(&different)?)
        .unwrap_err()
        .to_string()
        .contains("already been used"));
    different.run_id = NEXT_RUN.into();
    assert!(fixture
        .call_from(&attached, "turn_submit", serde_json::to_value(&different)?)
        .unwrap_err()
        .to_string()
        .contains("Another turn is active"));
    let other = fixture.home.join("different-project");
    fs::create_dir(&other)?;
    assert!(fixture
        .call_from(&attached, "bind_folder", json!({"path":other}))
        .is_err());

    // A host vanishing before delivery leaves the draft item accessible without appending it.
    drop(claim);
    let deadline = Instant::now() + Duration::from_secs(5);
    let interrupted = loop {
        let snapshot = fixture.call_from(
            &attached,
            "turn_snapshot",
            json!({"since":starting.revision}),
        )?;
        if !snapshot.is_null() {
            break snapshot;
        }
        ensure!(
            Instant::now() < deadline,
            "The abandoned turn remained locked."
        );
        thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(interrupted["turn"]["state"], "interrupted");
    assert_eq!(interrupted["turn"]["accepted"], false);
    assert_eq!(interrupted["turn"]["userItem"], submission.user_item);
    assert_eq!(interrupted["chat"], legacy);
    assert!(fixture
        .call("turn_snapshot", json!({"since":interrupted["revision"]}))?
        .is_null());
    Ok(())
}

#[test]
fn recovery_keeps_ambiguous_delivery_distinct_from_an_accepted_partial_turn() -> Result<()> {
    for accepted in [false, true] {
        let fixture = WorkspaceFixture::new()?;
        let submission = submission(&fixture, RUN, 0);
        let (mut db, claim, starting) = fixture.claim(&submission)?;
        let mut around_delivery = starting.clone();
        around_delivery.delivery = true;
        around_delivery.identify("original".into(), "codex", false);
        assert!(around_delivery.chat["remote"].is_null());
        if accepted {
            around_delivery.accept("codex", false);
            around_delivery.publish(
                json!({"id":format!("{RUN}:reply"),"kind":"assistant","text":"One partial reply."}),
                false,
            );
            around_delivery.publish(
                json!({"id":format!("{RUN}:tool"),"kind":"activity","state":"Working"}),
                false,
            );
            around_delivery.turn_mut().state = session_store::Status::AwaitingInput;
            around_delivery
                .turn_mut()
                .requests
                .push(json!({"id":"approval","title":"Run command"}));
        }
        session_store::update(&mut db, CHAT, &starting, &mut around_delivery)?;
        drop(claim);
        drop(db);

        // A killed host leaves the file behind, but the OS releases its lock.
        // Late document calls must fail even before a new host recovers the run.
        let abandoned_tools = fixture.data.join("turn-locks").join(format!("{RUN}.tools"));
        fs::write(&abandoned_tools, [])?;
        assert!(session_store::ToolLease::check(&fixture.data, RUN).is_err());

        let restarted = Shared::default();
        let recovered = fixture.call_from(
            &restarted,
            "turn_snapshot",
            json!({"since":around_delivery.revision}),
        )?;
        assert_eq!(
            recovered["turn"]["state"],
            if accepted { "interrupted" } else { "uncertain" }
        );
        assert_eq!(recovered["turn"]["accepted"], accepted);
        assert!(!abandoned_tools.exists());
        assert_eq!(recovered["turn"]["requests"], json!([]));
        assert_eq!(recovered["turn"]["userItem"], submission.user_item);
        assert_eq!(recovered["chat"]["remote"], "original");
        if accepted {
            assert_eq!(recovered["chat"]["items"][0], submission.user_item);
            assert_eq!(recovered["chat"]["items"][1]["text"], "One partial reply.");
            assert_eq!(recovered["chat"]["items"][2]["state"], "Interrupted");
        } else {
            assert_eq!(recovered["chat"]["items"], json!([]));
        }
        assert_eq!(
            fixture.call_from(&restarted, "list_versions", json!({}))?,
            json!([])
        );
    }
    Ok(())
}

#[test]
fn concurrent_store_open_upgrades_legacy_schema_and_reopens_during_a_write() -> Result<()> {
    for legacy in [false, true] {
        let root = tempfile::tempdir()?;
        if legacy {
            let db = store::connect(&session_store::db_path(root.path()))?;
            db.execute_batch(
                "CREATE TABLE chats (session TEXT PRIMARY KEY, data TEXT NOT NULL);
                 INSERT INTO chats VALUES ('old-chat', '{\"items\":[]}');",
            )?;
        }
        let barrier = std::sync::Barrier::new(8);
        thread::scope(|scope| -> Result<()> {
            let opens: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| -> Result<()> {
                        barrier.wait();
                        let db = folders(root.path())?;
                        assert!(session_store::read(&db, "old-chat")?.chat["items"].is_array());
                        Ok(())
                    })
                })
                .collect();
            for opened in opens {
                opened.join().unwrap()?;
            }
            Ok(())
        })?;

        let mut db = folders(root.path())?;
        let writer = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let reopened = folders(root.path())?;
        let saved: bool = reopened.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_records WHERE session='old-chat')",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(saved, legacy);
        writer.commit()?;
    }
    Ok(())
}

#[test]
fn desktop_quit_waits_for_a_busy_workspace_to_check_for_live_turns() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let session = fixture.host.session(CHAT).unwrap();
    let busy = session.workspace.lock().unwrap();
    assert!(fixture.host.needs_quit_check());
    drop(busy);
    assert_eq!(fixture.host.active_sessions(), 0);
    assert!(!fixture.host.needs_quit_check());
    Ok(())
}

#[test]
fn upgrade_keeps_existing_comment_replies_and_adds_agent_settings() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = folders(root.path())?;
    assert!(session_store::downgrade(root.path())?);
    db.execute_batch("DROP TABLE session_agent_settings; PRAGMA user_version=2;")?;
    for (run, state) in [("a", "completed"), ("b", "interrupted")] {
        let reference = json!({"id":run,"comment":"Why?","docId":"draft"});
        let item = json!({"id":run,"kind":"user","hasCommentIds":true,"references":[reference]});
        let chat = json!({"items":[item,{"id":format!("{run}:reply"),"kind":"assistant","text":"Because."}]});
        let progress = json!({"state":state,"userItem":item});
        db.execute("INSERT INTO chats VALUES (?,?)", [run, &chat.to_string()])?;
        db.execute(
            "INSERT INTO turn_runs VALUES (?,?,'{}',?,0)",
            [run, run, &progress.to_string()],
        )?;
        store::record_comment(&db, "draft", run, run, run, &reference, None)?;
    }
    drop(db);
    let db = folders(root.path())?;
    let replies = store::document_comments(&db, "draft")?;
    assert_eq!(replies.len(), 2);
    assert_eq!(replies[0]["reply"], "Because.");
    assert!(replies[1]["reply"].is_null());
    db.prepare("SELECT value FROM session_agent_settings")?;
    Ok(())
}

#[test]
fn durable_comment_upgrade_preserves_agent_reply_and_legacy_fallback_versions() -> Result<()> {
    for version in [5, 7] {
        check_durable_comment_upgrade(version)?;
    }
    Ok(())
}

fn check_durable_comment_upgrade(version: i64) -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = folders(root.path())?;
    assert!(session_store::downgrade(root.path())?);
    db.execute_batch(
        "DROP TRIGGER record_comment_resolution;
         DROP TRIGGER record_comment_reopen;
         DROP TABLE doc_comment_state_changes;
         DROP INDEX idx_doc_comments_fallback;
         ALTER TABLE doc_comment_replies DROP COLUMN author_kind;
         ALTER TABLE doc_comments DROP COLUMN fallback_version;
         ALTER TABLE doc_comments DROP COLUMN fallback_after_reply_id;
         INSERT INTO doc_versions(doc_id, version, doc) VALUES ('d', 1, '{}'), ('d', 2, '{}');
         INSERT INTO doc_comments(doc_id, comment_id, session_id, turn_id, reference_json, fallback_reply)
         VALUES ('d', 'q', 'original', 'run', '{\"id\":\"q\",\"label\":\"Document (body, version 1)\"}', 'Legacy answer');
         INSERT INTO doc_comment_replies(doc_id, comment_id, session_id, turn_id, author, operation_id, reply, version)
         VALUES ('d', 'q', 'other', 'run', 'codex', 'operation', 'Direct answer', 2);
         INSERT INTO doc_resolved_comments VALUES ('d', 'q', 2);",
    )?;
    if version == 5 {
        db.execute_batch(
            "DROP TABLE IF EXISTS session_followups;
             DROP TABLE IF EXISTS session_queue_state;
             CREATE TABLE session_followups(
                session TEXT PRIMARY KEY, run_id TEXT NOT NULL, after_run TEXT NOT NULL,
                submission TEXT NOT NULL, draft TEXT NOT NULL, attempt_run TEXT, blocked TEXT
             );
             INSERT INTO session_followups
             VALUES ('session', 'queued', 'previous', '{}', '{}', NULL, 'Paused');",
        )?;
    }
    db.pragma_update(None, "user_version", version)?;
    drop(db);

    let db = store::open(&session_store::db_path(root.path()))?;
    assert_eq!(store::schema_version(&db)?, version);
    assert_eq!(store::addressed_comments_in(&db, "d")?[0]["version"], 1);
    drop(db);

    let mut db = folders(root.path())?;
    if version == 5 {
        let blocked: String = db.query_row(
            "SELECT blocked FROM session_followups WHERE run_id = 'queued'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(blocked, "Paused");
    }
    store::reopen_comment_in(&mut db, "d", "q", 2)?;
    store::post_human_comment_reply(&mut db, "d", "q", "human-op", "Follow-up")?;
    let replies = store::addressed_comments_in(&db, "d")?;
    assert_eq!(replies[0]["reply"], "Legacy answer");
    assert_eq!(replies[0]["version"], 1);
    assert_eq!(replies[0]["source"], "chat");
    assert_eq!(replies[1]["reply"], "Direct answer");
    assert_eq!(replies[1]["author_kind"], "agent");
    assert_eq!(replies[2]["reply"], "Follow-up");
    assert_eq!(replies[2]["author_kind"], "human");
    Ok(())
}

#[test]
fn accepted_comment_followups_append_to_exact_threads_once() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let mut db = folders(&fixture.data)?;
    let folder = fixture.repo.to_str().unwrap();
    for doc_id in ["source-doc", "selected-doc"] {
        store::create_document_in(&mut db, doc_id, folder, "codex", "create", doc_id, "Text")?;
        store::record_comment(
            &db,
            doc_id,
            "root",
            "other-chat",
            "first-turn",
            &json!({"id":"root","docId":doc_id,"comment":"Original question?"}),
            None,
        )?;
    }
    store::create_document_in(
        &mut db,
        "foreign-doc",
        "/elsewhere",
        "codex",
        "create",
        "Foreign",
        "Text",
    )?;
    store::record_comment(
        &db,
        "foreign-doc",
        "root",
        "other-chat",
        "first-turn",
        &json!({"id":"root","docId":"foreign-doc","comment":"Foreign question?"}),
        None,
    )?;
    session_store::set_active_doc(&db, CHAT, "selected-doc")?;
    store::post_human_comment_reply(&mut db, "source-doc", "root", "old", "Earlier reply")?;
    db.execute_batch("ALTER TABLE doc_comment_replies DROP COLUMN after_reply_id;")?;
    db = folders(&fixture.data)?;
    let references = json!([
        {"id":"follow-up-1","docId":"source-doc","replyToCommentId":"root","comment":"Could you elaborate?"},
        {"id":"follow-up-2","docId":"source-doc","replyToCommentId":"root","comment":"One more detail."},
        {"id":"follow-up-3","docId":"selected-doc","replyToCommentId":"root","comment":"Different thread."},
        {"id":"new-root","docId":"selected-doc","comment":"New question"}
    ]);
    session_store::save_session_draft(&db, CHAT, "Review", "text", &references, "draft", &[])?;
    db = folders(&fixture.data)?;
    assert_eq!(
        session_store::read_session_draft(&db, CHAT, None)?["references"],
        references
    );
    let mut submission = submission(&fixture, RUN, 0);
    submission.user_item["references"] = references.clone();
    submission.user_item["hasCommentIds"] = json!(true);
    let mut misdirected = submission.clone();
    misdirected.user_item["references"][0]["docId"] = json!("foreign-doc");
    assert!(fixture
        .claim(&misdirected)
        .err()
        .unwrap()
        .to_string()
        .contains("unavailable"));
    let (mut db, claim, starting) = fixture.claim(&submission)?;
    assert_eq!(store::addressed_comments_in(&db, "source-doc")?.len(), 1);
    assert!(store::addressed_comments_in(&db, "selected-doc")?.is_empty());
    let mut failed = starting.clone();
    failed.finish(session_store::Status::Failed, None);
    session_store::update(&mut db, CHAT, &starting, &mut failed)?;
    drop(claim);
    assert_eq!(store::addressed_comments_in(&db, "source-doc")?.len(), 1);
    assert_eq!(
        session_store::read_session_draft(&db, CHAT, None)?["references"],
        references
    );
    submission.run_id = NEXT_RUN.into();
    submission.user_item["id"] = json!(NEXT_RUN);
    submission.expected_revision = failed.revision;
    let (mut db, claim, previous) = fixture.claim(&submission)?;
    store::resolve_comment_in(&db, "selected-doc", "root", 1)?;
    {
        let tx = db.transaction()?;
        store::post_comment_reply(
            &tx,
            "source-doc",
            (CHAT, NEXT_RUN),
            "codex",
            "answer",
            "root",
            "Fast answer",
        )?;
        tx.commit()?;
    }
    assert_eq!(store::addressed_comments_in(&db, "source-doc")?.len(), 2);
    let mut accepted = previous.clone();
    accepted.accept("codex", false);
    session_store::update(&mut db, CHAT, &previous, &mut accepted)?;
    drop(claim);

    db = folders(&fixture.data)?;
    let chat = session_store::read(&db, CHAT)?.chat;
    let sent = chat["items"][0]["references"].as_array().unwrap();
    for (original, sent) in references.as_array().unwrap().iter().zip(sent) {
        for (key, value) in original.as_object().unwrap() {
            assert_eq!(&sent[key], value);
        }
    }
    session_store::sync_chat_comments(&db, CHAT, &chat)?;
    assert_eq!(store::document_comments(&db, "source-doc")?.len(), 1);
    assert_eq!(store::document_comments(&db, "selected-doc")?.len(), 2);
    let replies = store::addressed_comments_in(&db, "source-doc")?;
    assert_eq!(replies.len(), 4);
    assert_eq!(replies[0]["reply"], "Earlier reply");
    for (reply, text) in replies[1..]
        .iter()
        .zip(["Could you elaborate?", "One more detail."])
    {
        assert_eq!(reply["reply"], text);
        assert_eq!(reply["comment_id"], "root");
        assert_eq!(reply["turn_id"], NEXT_RUN);
        assert_eq!(reply["session_id"], CHAT);
        assert_eq!(reply["author_kind"], "human");
        assert_eq!(reply["author"], "You");
        assert_eq!(reply["version"], 1);
    }
    assert_eq!(replies[3]["reply"], "Fast answer");
    let selected = store::addressed_comments_in(&db, "selected-doc")?;
    assert_eq!(selected.len(), 2);
    assert!(
        selected[0]["reply"].is_null(),
        "The original resolution remains."
    );
    assert_eq!(selected[1]["reply"], "Different thread.");
    Ok(())
}

#[test]
fn worker_flushes_partial_text_and_delivers_each_answer_once_across_clients() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let setup = folders(&fixture.data)?;
    let imported = json!({"items":[
        {"id":"old","kind":"user","references":[{"id":"older-note","docId":"old-doc","comment":"Prior note"}]},
        {"id":"old:reply","kind":"assistant","text":"Prior reply"}
    ]});
    let imported = fixture.call(
        "save_chat",
        json!({"data":imported.to_string(),"expectedRevision":0}),
    )?;
    setup.execute_batch(
        "CREATE TRIGGER reject_history_rescan BEFORE INSERT ON doc_comments
         WHEN new.turn_id='old' BEGIN SELECT RAISE(ABORT, 'old chat was synchronized again'); END;",
    )?;
    let mut submission = submission(&fixture, RUN, imported["revision"].as_i64().unwrap());
    submission.user_item["references"] =
        json!([{"id":"streaming-note","docId":"streaming-doc","comment":"Review this."}]);
    let (db, claim, snapshot) = fixture.claim(&submission)?;
    let claimed = fixture.snapshot()?;
    assert_eq!(claimed["turn"]["state"], "starting");
    assert!(
        claimed.get("streamCursor").is_none(),
        "legacy progress has no cursor"
    );
    let (send, receive) = std::sync::mpsc::channel();
    fixture.host.chat_updates.attach(move |frame| {
        let _ = send.send(serde_json::to_value(frame).unwrap());
    });
    let gate = fixture.home.join("client-saw-partial");
    let begin = fixture.home.join("begin-output");
    let counter = fixture.home.join("native-answers");
    let mut command = process::Command::new("/bin/sh");
    command.args(["-c", r#"
        while IFS= read -r line; do
            case "$line" in
                *'"method":"initialize"'*)
                    printf '%s\n' '{"id":1,"result":{}}' ;;
                *'"method":"thread/start"'*)
                    printf '%s\n' '{"id":2,"result":{"thread":{"id":"original"}}}' ;;
                *'"method":"turn/start"'*)
                    printf '%s\n' '{"id":3,"result":{"turn":{"id":"provider-turn"}}}'
                    while [ ! -f "$3" ]; do /bin/sleep 0.01; done
                    printf '%s\n' \
                        '{"method":"item/agentMessage/delta","params":{"threadId":"original","turnId":"provider-turn","itemId":"reply","delta":"Streaming "}}' \
                        '{"method":"item/agentMessage/delta","params":{"threadId":"original","turnId":"provider-turn","itemId":"reply","delta":"before input."}}'
                    /bin/sleep 0.35
                    printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"original","turnId":"provider-turn","itemId":"reply","delta":" Still streaming."}}'
                    while [ ! -f "$1" ]; do /bin/sleep 0.02; done
                    printf '%s\n' '{"id":77,"method":"item/tool/requestUserInput","params":{"threadId":"original","turnId":"provider-turn","questions":[{"id":"token","header":"Token","question":"Enter the token","isSecret":true,"isOther":true}]}}' ;;
                *'"id":77,'*)
                    case "$line" in *'workspace-secret-answer'*) printf '%s\n' accepted >> "$2" ;; esac ;;
                *'"method":"turn/interrupt"'*)
                    printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original","turn":{"id":"provider-turn","status":"interrupted"}}}' ;;
            esac
        done
    "#, "workspace-fixture"]).arg(&gate).arg(&counter).arg(&begin);
    let provider = Provider::new(ProviderKind::Codex, fixture.repo.clone(), None, json!({}))
        .map_err(|error| anyhow!(error))?;
    {
        let session = fixture.host.session(CHAT).unwrap();
        let mut workspace = session.workspace.lock().unwrap();
        workspace.turn = Some(session_runtime::start(session_runtime::Start {
            db,
            updates: fixture.host.chat_updates.clone(),
            root: fixture.data.clone(),
            folder: fixture.repo.clone(),
            identity: workspace.folder_identity.clone().unwrap(),
            session: CHAT.into(),
            harness: submission.harness,
            external: false,
            prompt: submission.prompt,
            provider,
            command: Ok(command),
            snapshot,
            claims: (claim, None),
            after_turn: None,
        })?);
    }
    let accepted = fixture.wait(|shot| shot["turn"]["accepted"] == true)?;
    assert!(session_store::read(&setup, CHAT)?.delivery);
    setup.execute_batch("BEGIN IMMEDIATE")?;
    fs::write(begin, [])?;
    let mut deltas = Vec::new();
    while deltas.len() < 2 {
        let event = receive.recv_timeout(Duration::from_secs(3))?;
        if event["kind"] == "delta" {
            deltas.push(event);
        }
    }
    assert_eq!(deltas[0]["ops"][0]["item"]["id"], format!("{RUN}:reply"));
    assert_eq!(deltas[1]["ops"][0]["text"], " Still streaming.");
    assert_eq!(deltas[0]["durableRevision"], accepted["revision"]);
    assert_eq!(deltas[1]["durableRevision"], accepted["revision"]);
    assert_eq!(fixture.snapshot()?["revision"], accepted["revision"]);
    setup.execute_batch("COMMIT")?;
    let text = "Streaming before input. Still streaming.";
    let streaming = fixture.wait(|shot| shot["chat"]["items"][3]["text"] == text)?;
    let cursor = &streaming["streamCursor"];
    assert_eq!(cursor["hostEpoch"], deltas[1]["hostEpoch"]);
    assert_eq!(cursor["runId"], RUN);
    assert!(cursor["throughSeq"].as_u64() >= deltas[1]["seq"].as_u64());
    let checkpoint = loop {
        let event = receive.recv_timeout(Duration::from_secs(3))?;
        if event["kind"] == "checkpoint" && event["durableRevision"] == streaming["revision"] {
            break event;
        }
    };
    assert_eq!(checkpoint["throughSeq"], cursor["throughSeq"]);
    assert_eq!(checkpoint["ops"], json!([]));
    assert_eq!(streaming["turn"]["state"], "running");
    let reply: String = setup.query_row(
        "SELECT fallback_reply FROM doc_comments WHERE doc_id='streaming-doc' AND comment_id='streaming-note'",
        [], |row| row.get(0)
    )?;
    assert_eq!(reply, "Streaming before input.");
    assert_eq!(streaming["chat"]["items"][2], submission.user_item);
    assert_eq!(
        fixture.call("use_folder", json!({"sourceId":CHAT}))?["folder"],
        json!(fixture.repo),
    );
    assert!(fixture
        .call("turn_snapshot", json!({"since":streaming["revision"]}))?
        .is_null());

    fs::write(gate, [])?;
    let waiting = fixture.wait(|shot| shot["turn"]["state"] == "awaiting_input")?;
    let answer = json!({"runId":RUN,"requestId":waiting["turn"]["requests"][0]["id"],
                        "answer":{"token":"workspace-secret-answer"}});
    assert!(fixture
        .call(
            "turn_answer",
            json!({"runId":NEXT_RUN,"requestId":"request-77","answer":true})
        )
        .is_err());
    assert_eq!(
        fixture.call("turn_answer", answer.clone())?["turn"]["requests"],
        json!([])
    );
    let closed = fixture.snapshot()?;
    assert_eq!(closed["turn"]["requests"], json!([]));
    assert!(closed["revision"].as_i64() > waiting["revision"].as_i64());
    assert!(fixture.call("turn_answer", answer).is_err());

    fixture.call("turn_stop", json!({"runId":RUN}))?;
    let stopped = fixture.wait(|shot| shot["turn"]["state"] == "interrupted")?;
    assert_eq!(fs::read_to_string(counter)?, "accepted\n");
    assert_eq!(stopped["chat"]["items"][3]["text"], text);
    assert_eq!(stopped["turn"]["accepted"], true);
    assert_eq!(fixture.call("turn_stop", json!({"runId":RUN}))?, stopped);
    for file in [
        fixture.data.join(session_store::UNIFIED_DB_NAME),
        fixture
            .data
            .join("session-events")
            .join(format!("{CHAT}.jsonl")),
    ] {
        assert!(!String::from_utf8_lossy(&fs::read(file)?).contains("workspace-secret-answer"));
    }
    let wal = fixture
        .data
        .join(format!("{}-wal", session_store::UNIFIED_DB_NAME));
    if wal.is_file() {
        assert!(!String::from_utf8_lossy(&fs::read(wal)?).contains("workspace-secret-answer"));
    }
    Ok(())
}

fn start_identity_fixture(
    fixture: &WorkspaceFixture,
    submission: &Submission,
    native_reply: &str,
) -> Result<()> {
    fixture.wait(|_| fixture.host.active_sessions() == 0)?;
    let (db, claim, snapshot) = fixture.claim(submission)?;
    let gate = fixture.home.join("release-turn-ack");
    let pending = fixture.home.join("native-received-prompt");
    let lifecycle = fixture.home.join("native-thread-requests");
    let thread_id = if submission.run_id == RUN {
        "first-native-thread"
    } else {
        "second-native-thread"
    };
    let mut command = process::Command::new("/bin/sh");
    command.args(["-c", r#"
        while IFS= read -r line; do
            case "$line" in
                *'"method":"initialize"'*)
                    printf '%s\n' '{"id":1,"result":{}}' ;;
                *'"method":"thread/start"'*)
                    printf 'start %s\n' "$1" >> "$5"
                    printf '{"id":2,"result":{"thread":{"id":"%s"},"approvalPolicy":"on-request"}}\n' "$1" ;;
                *'"method":"thread/resume"'*)
                    case "$line" in *first-native-thread*) printf 'resume first-native-thread\n' >> "$5" ;; esac
                    printf '%s\n' '{"id":2,"result":{"thread":{"id":"first-native-thread"},"approvalPolicy":"on-request"}}' ;;
                *'"method":"turn/start"'*)
                    printf '%s\n' "$line" >> "$4"
                    case "$2" in
                        'reject')
                            printf '%s\n' '{"id":3,"error":{"code":-32603,"message":"The provider rejected the prompt."}}' ;;
                        'accept')
                            printf '%s\n' '{"id":3,"result":{"turn":{"id":"native-turn","status":"completed"}}}' ;;
                        'malformed')
                            printf '%s\n' '{"id":3,"result":{"turn":{}}}' ;;
                        'stop-unknown'|'stop-rejected')
                            while [ ! -f "$3" ]; do /bin/sleep 0.02; done
                            if [ "$2" = 'stop-rejected' ]; then
                                printf '%s\n' '{"id":3,"error":{"code":-32603,"message":"The provider rejected the prompt."}}'
                            else
                                exit 0
                            fi ;;
                    esac ;;
            esac
        done
    "#, "workspace-identity-fixture", thread_id, native_reply])
        .arg(gate).arg(pending).arg(lifecycle);
    let provider = Provider::new(
        ProviderKind::Codex,
        fixture.repo.clone(),
        submission.resume.clone(),
        submission.settings.clone(),
    )
    .map_err(anyhow::Error::msg)?;
    let session = fixture.host.session(CHAT).unwrap();
    let mut workspace = session.workspace.lock().unwrap();
    workspace.turn = Some(session_runtime::start(session_runtime::Start {
        db,
        updates: fixture.host.chat_updates.clone(),
        root: fixture.data.clone(),
        folder: fixture.repo.clone(),
        identity: workspace.folder_identity.clone().unwrap(),
        session: CHAT.into(),
        harness: submission.harness.clone(),
        external: submission.external,
        prompt: submission.prompt.clone(),
        provider,
        command: Ok(command),
        snapshot,
        claims: (claim, None),
        after_turn: None,
    })?);
    Ok(())
}

#[test]
fn first_turn_definite_rejection_retries_in_a_fresh_thread_in_the_same_chat() -> Result<()> {
    for mode_mismatch in [false, true] {
        let fixture = WorkspaceFixture::new()?;
        let mut original = submission(&fixture, RUN, 0);
        if mode_mismatch {
            original.settings = json!({"permissionMode":"untrusted"});
        }
        start_identity_fixture(&fixture, &original, "reject")?;
        let failed = fixture.wait(|shot| shot["turn"]["state"] == "failed")?;
        assert_eq!(failed["turn"]["accepted"], false);
        assert_eq!(failed["turn"]["userItem"], original.user_item);
        assert!(failed["chat"]["remote"].is_null());
        assert!(failed["turn"]["provisionalIdentity"].is_null());
        assert_eq!(failed["chat"]["items"], json!([]));
        assert_eq!(
            fixture.home.join("native-received-prompt").exists(),
            !mode_mismatch
        );

        // The registry snapshot drives resume selection for the retry.
        let mut retry = submission(&fixture, NEXT_RUN, failed["revision"].as_i64().unwrap());
        retry.resume = failed["chat"]["remote"].as_str().map(str::to_owned);
        start_identity_fixture(&fixture, &retry, "accept")?;
        let completed = fixture.wait(|shot| shot["turn"]["state"] == "completed")?;
        assert_eq!(completed["chat"]["remote"], "second-native-thread");
        assert_eq!(completed["chat"]["items"], json!([retry.user_item]));
        assert_eq!(
            fs::read_to_string(fixture.home.join("native-thread-requests"))?,
            "start first-native-thread\nstart second-native-thread\n"
        );
    }
    Ok(())
}

#[test]
fn ambiguous_delivery_keeps_its_identity_through_a_subsequent_rejection() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let original = submission(&fixture, RUN, 0);
    start_identity_fixture(&fixture, &original, "malformed")?;
    let uncertain = fixture.wait(|shot| shot["turn"]["state"] == "uncertain")?;
    assert_eq!(uncertain["chat"]["remote"], "first-native-thread");
    assert_eq!(uncertain["turn"]["accepted"], false);
    assert_eq!(uncertain["chat"]["items"], json!([]));

    let acknowledged = fixture.call("turn_acknowledge_uncertain", json!({"runId":RUN}))?;
    let mut retry = submission(
        &fixture,
        NEXT_RUN,
        acknowledged["revision"].as_i64().unwrap(),
    );
    retry.resume = uncertain["chat"]["remote"].as_str().map(str::to_owned);
    start_identity_fixture(&fixture, &retry, "reject")?;
    let failed = fixture.wait(|shot| shot["turn"]["state"] == "failed")?;
    assert_eq!(failed["chat"]["remote"], "first-native-thread");
    assert_eq!(failed["chat"]["items"], json!([]));
    assert_eq!(
        fs::read_to_string(fixture.home.join("native-thread-requests"))?,
        "start first-native-thread\nresume first-native-thread\n"
    );
    Ok(())
}

#[test]
fn explicit_rejection_keeps_an_imported_conversation() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let chat = json!({"remote":"first-native-thread","harness":"codex","external":true,
        "items":[{"id":"external:previous","kind":"user","text":"An earlier design question."}]});
    fixture.call(
        "save_chat",
        json!({"data":chat.to_string(),"expectedRevision":0}),
    )?;
    let mut submitted = submission(&fixture, RUN, 1);
    submitted.external = true;
    submitted.resume = Some("first-native-thread".into());
    start_identity_fixture(&fixture, &submitted, "reject")?;
    let rejected = fixture.wait(|shot| shot["turn"]["state"] == "failed")?;
    assert_eq!(rejected["chat"]["remote"], "first-native-thread");
    assert_eq!(rejected["chat"]["external"], true);
    assert_eq!(rejected["chat"]["items"], chat["items"]);
    Ok(())
}

#[test]
fn stopping_before_acceptance_distinguishes_unknown_delivery_from_explicit_rejection() -> Result<()>
{
    for ambiguous in [false, true] {
        let fixture = WorkspaceFixture::new()?;
        let original = submission(&fixture, RUN, 0);
        let response = if ambiguous {
            "stop-unknown"
        } else {
            "stop-rejected"
        };
        start_identity_fixture(&fixture, &original, response)?;
        let starting = fixture.wait(|_| fixture.home.join("native-received-prompt").exists())?;
        assert_eq!(starting["turn"]["state"], "starting");
        assert!(starting["chat"]["remote"].is_null());
        fixture.call("turn_stop", json!({"runId":RUN}))?;
        fs::write(fixture.home.join("release-turn-ack"), [])?;
        let expected = if ambiguous {
            "uncertain"
        } else {
            "interrupted"
        };
        let stopped = fixture.wait(|shot| shot["turn"]["state"] == expected)?;
        assert_eq!(stopped["turn"]["accepted"], false);
        assert_eq!(stopped["chat"]["items"], json!([]));
        assert_eq!(stopped["turn"]["error"], "Turn stopped.");
        assert_eq!(
            stopped["chat"]["remote"],
            if ambiguous {
                json!("first-native-thread")
            } else {
                Value::Null
            }
        );
    }
    Ok(())
}

#[test]
fn a_stale_folder_cannot_claim_a_turn_or_choose_a_document_provider() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let stale = submission(&fixture, RUN, 0);
    let other = fixture.home.join("other-project");
    fs::create_dir(&other)?;
    let other_host = Shared::default();
    let binding = fixture.call_from(&other_host, "bind_folder", json!({"path":other}))?;
    assert_eq!(binding["folder"], json!(other));
    assert_ne!(binding["identity"], json!(stale.binding.identity));

    // The same state as the picker and an independently cached host both reject X.
    for state in [&other_host, &fixture.host] {
        let rejected = fixture
            .call_from(state, "turn_submit", serde_json::to_value(&stale)?)
            .unwrap_err();
        assert_eq!(rejected.to_string(), session_store::CHANGED_FOLDER);
        let rejected = fixture
            .call_from(
                state,
                "set_document_harness",
                json!({
                    "harness":"claude","expectedRevision":0,"binding":stale.binding
                }),
            )
            .unwrap_err();
        assert_eq!(rejected.to_string(), session_store::CHANGED_FOLDER);
    }
    assert!(fixture.snapshot()?["turn"].is_null());
    assert_eq!(fixture.snapshot()?["revision"], 0);
    assert_eq!(fixture.binding(), binding);
    Ok(())
}

#[test]
fn a_current_uncertain_turn_needs_acknowledgement_before_any_new_host_claim() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let original = submission(&fixture, RUN, 0);
    let (mut db, claim, starting) = fixture.claim(&original)?;
    let mut delivered = starting.clone();
    delivered.delivery = true;
    delivered.identify("original-thread".into(), "codex", false);
    session_store::update(&mut db, CHAT, &starting, &mut delivered)?;
    drop(claim);

    let lost = fixture.wait(|snapshot| snapshot["turn"]["state"] == "uncertain")?;
    assert_eq!(lost["chat"]["remote"], "original-thread");
    let mut retry = submission(&fixture, NEXT_RUN, lost["revision"].as_i64().unwrap());
    let denied = fixture
        .call("turn_submit", serde_json::to_value(&retry)?)
        .unwrap_err();
    assert!(denied.to_string().contains("Review the uncertain delivery"));
    assert!(fixture
        .call("turn_acknowledge_uncertain", json!({"runId":NEXT_RUN}))
        .is_err());
    assert_eq!(fixture.snapshot()?, lost);

    let acknowledged = fixture.call("turn_acknowledge_uncertain", json!({"runId":RUN}))?;
    assert_eq!(acknowledged["turn"]["uncertainAcknowledged"], true);
    assert_eq!(acknowledged["turn"]["userItem"], original.user_item);
    assert_eq!(acknowledged["chat"], lost["chat"]);
    let reopened = Shared::default();
    let reopened_snapshot = fixture.call_from(&reopened, "turn_snapshot", json!({}))?;
    assert_eq!(reopened_snapshot["revision"], acknowledged["revision"]);
    assert_eq!(reopened_snapshot["turn"], acknowledged["turn"]);
    assert_eq!(reopened_snapshot["chat"], acknowledged["chat"]);
    assert_eq!(
        fixture.call_from(
            &reopened,
            "turn_acknowledge_uncertain",
            json!({"runId":RUN})
        )?,
        acknowledged
    );

    retry.expected_revision = acknowledged["revision"].as_i64().unwrap();
    retry.resume = Some("original-thread".into());
    let (mut db, claim, starting) = fixture.claim(&retry)?;
    assert_eq!(starting.turn.as_ref().unwrap().run_id, NEXT_RUN);
    let mut delivered = starting.clone();
    delivered.delivery = true;
    session_store::update(&mut db, CHAT, &starting, &mut delivered)?;
    drop(claim);
    let newer = fixture.call_from(&reopened, "turn_snapshot", json!({}))?;
    assert_eq!(newer["turn"]["state"], "uncertain");
    assert_eq!(newer["turn"]["uncertainAcknowledged"], false);
    assert!(fixture
        .call("turn_acknowledge_uncertain", json!({"runId":RUN}))
        .is_err());
    assert_eq!(fixture.snapshot()?, newer);
    Ok(())
}

#[test]
fn unified_wal_store_migrates_legacy_per_session_dbs_and_client_state() -> Result<()> {
    let home = std::env::temp_dir().canonicalize()?.join(format!(
        "repo-workspace-migration-{}-{}",
        process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
    ));
    let repo = home.join("repo");
    let data = home.join("data");
    fs::create_dir_all(repo.join("docs"))?;
    fs::create_dir_all(&data)?;
    let result = (|| -> Result<()> {
        fs::write(repo.join("docs/spec.md"), "# Spec\n\nOriginal spec.\n")?;
        let repo_str = repo.to_str().unwrap();
        let chat_a = "10000000-0000-4000-8000-000000000001";
        let chat_b = "10000000-0000-4000-8000-000000000002";
        let chat_c = "10000000-0000-4000-8000-000000000003";
        let legacy_a_name = format!("{chat_a}-legacy.sqlite");
        let legacy_b_name = format!("{chat_b}-legacy.sqlite");
        let legacy_c_name = format!("{chat_c}-legacy.sqlite");

        // Build legacy session-folders.sqlite.
        let legacy_sessions = rusqlite::Connection::open(data.join("session-folders.sqlite"))?;
        legacy_sessions.execute_batch(
            "CREATE TABLE chats(session TEXT PRIMARY KEY, data TEXT NOT NULL);
             CREATE TABLE bindings(session TEXT PRIMARY KEY, folder TEXT NOT NULL);
             CREATE TABLE artifact_paths(session TEXT, folder TEXT, db TEXT NOT NULL, PRIMARY KEY(session, folder));",
        )?;
        let chat_a_data = json!({
            "harness": "codex",
            "title": "Legacy Spec Review",
            "items": [{
                "id": "turn-1",
                "kind": "user",
                "text": "Review spec",
                "hasCommentIds": true,
                "references": [{
                    "id": "comment-1",
                    "number": 1,
                    "label": "Document (body, version 1)",
                    "excerpt": "Original spec.",
                    "comment": "Clarify timeout handling."
                }]
            }]
        });
        let chat_b_data = json!({
            "harness": "claude", "title": "Second Spec Review",
            "items": [{
                "id": "turn-2", "kind": "user", "text": "Review the other copy",
                "hasCommentIds": true,
                "references": [{
                    "id":"comment-2", "number":1, "label":"Document (body, version 2)",
                    "version":2, "baseProposalId":8, "comment":"Check retry handling."
                }, {
                    "id":"suggestion-2", "number":2, "label":"Document (suggestion 8, base version 2)",
                    "suggestion":{"id":8,"label":"Suggestion 8 · Document body","detail":"Add backoff."}
                }]
            }]
        });
        legacy_sessions.execute(
            "INSERT INTO chats VALUES (?,?)",
            [chat_a, &chat_a_data.to_string()],
        )?;
        legacy_sessions.execute(
            "INSERT INTO chats VALUES (?,?)",
            [chat_b, &chat_b_data.to_string()],
        )?;
        legacy_sessions.execute("INSERT INTO bindings VALUES (?,?)", [chat_a, repo_str])?;
        legacy_sessions.execute("INSERT INTO bindings VALUES (?,?)", [chat_b, repo_str])?;
        legacy_sessions.execute("INSERT INTO bindings VALUES (?,?)", [chat_c, repo_str])?;
        legacy_sessions.execute(
            "INSERT INTO artifact_paths VALUES (?,?,?)",
            [chat_a, repo_str, &legacy_a_name],
        )?;
        legacy_sessions.execute(
            "INSERT INTO artifact_paths VALUES (?,?,?)",
            [chat_b, repo_str, &legacy_b_name],
        )?;
        legacy_sessions.execute(
            "INSERT INTO artifact_paths VALUES (?,?,?)",
            [chat_c, repo_str, &legacy_c_name],
        )?;
        drop(legacy_sessions);

        // Build legacy per-session artifact DB for chat_a with versions, replies, resolved comment, binding, and code evidence.
        let ev_id_a = "a".repeat(64);
        let ev_snapshot = json!({
            "source": {"path": "src/lib.rs", "revision": {"commit": null, "digest": "b".repeat(64), "committed": false}, "text": "fn main() {}\n"},
            "startLine": 1, "endLine": 1, "symbol": null
        })
        .to_string();
        let legacy_a = rusqlite::Connection::open(data.join(&legacy_a_name))?;
        legacy_a.execute_batch(
            "CREATE TABLE versions(id INTEGER PRIMARY KEY, doc TEXT NOT NULL);
             CREATE TABLE proposals(id INTEGER PRIMARY KEY, author TEXT, op TEXT, base INTEGER, edits TEXT, committed INTEGER, UNIQUE(author,op));
             CREATE TABLE dismissed(proposal_id INTEGER PRIMARY KEY);
             CREATE TABLE proposal_drafts(proposal_id INTEGER PRIMARY KEY, draft_id INTEGER NOT NULL);
             CREATE TABLE proposal_replacements(proposal_id INTEGER PRIMARY KEY, previous_id INTEGER NOT NULL UNIQUE);
             CREATE TABLE review_commits(operation TEXT PRIMARY KEY, base INTEGER NOT NULL, picks TEXT NOT NULL, version INTEGER NOT NULL);
             CREATE TABLE proposal_replies(proposal_id INTEGER NOT NULL, comment_id TEXT NOT NULL, reply TEXT NOT NULL, version INTEGER, PRIMARY KEY(proposal_id,comment_id));
             CREATE TABLE code_evidence(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
             CREATE TABLE resolved_comments(comment_id TEXT PRIMARY KEY, version INTEGER NOT NULL);
             CREATE TABLE reopened_comments(comment_id TEXT PRIMARY KEY, version INTEGER NOT NULL);
             CREATE TABLE repo_markdown_binding(slot INTEGER PRIMARY KEY CHECK(slot=1), path TEXT NOT NULL, expected TEXT, format TEXT);
             CREATE TABLE repo_markdown_revisions(version INTEGER PRIMARY KEY);",
        )?;
        legacy_a.execute(
            "INSERT INTO versions(id, doc) VALUES (1, ?), (2, ?)",
            [
                json!({"title":"Spec","body":"Original spec.\n","repo_markdown":true}).to_string(),
                json!({"title":"Spec","body":"Updated spec with timeouts.\n","repo_markdown":true})
                    .to_string(),
            ],
        )?;
        legacy_a.execute("INSERT INTO repo_markdown_revisions VALUES (1)", [])?;
        legacy_a.execute(
            "INSERT INTO proposals(id, author, op, base, edits, committed) VALUES (7, 'codex', 'add-timeouts', 1, ?, 2)",
            [json!([{"target":"body","value":"Updated spec with timeouts.\n"}]).to_string()],
        )?;
        legacy_a.execute_batch(
            "INSERT INTO proposals VALUES (8, 'You', 'follow-up', 2, '[{\"target\":\"title\",\"value\":\"Spec with timeouts\"}]', NULL);
             INSERT INTO review_commits VALUES ('apply-update', 1, '[{\"proposal\":7,\"index\":0}]', 2);",
        )?;
        legacy_a.execute(
            "INSERT INTO proposal_replies(proposal_id, comment_id, reply, version) VALUES (7, 'comment-1', 'Added timeout rules.', 2)",
            [],
        )?;
        legacy_a.execute("INSERT INTO resolved_comments VALUES ('comment-1', 2)", [])?;
        legacy_a.execute(
            "INSERT INTO repo_markdown_binding VALUES (1, 'docs/spec.md', 'hash-1', NULL)",
            [],
        )?;
        legacy_a.execute(
            "INSERT INTO code_evidence VALUES (?, ?)",
            [&ev_id_a, &ev_snapshot],
        )?;
        drop(legacy_a);

        // A second chat starts from the same file and records independent work at the same IDs.
        fs::copy(data.join(&legacy_a_name), data.join(&legacy_b_name))?;
        let legacy_b = rusqlite::Connection::open(data.join(&legacy_b_name))?;
        legacy_b.execute(
            "UPDATE versions SET doc = ? WHERE id = 2",
            [
                json!({"title":"Spec","body":"Updated spec with retries.\n","repo_markdown":true})
                    .to_string(),
            ],
        )?;
        legacy_b.execute(
            "UPDATE proposals SET edits = ? WHERE id = 7",
            [json!([{"target":"body","value":"Updated spec with retries.\n"}]).to_string()],
        )?;
        legacy_b.execute_batch(
            "UPDATE proposals SET edits = '[{\"target\":\"body\",\"value\":\"Add exponential backoff.\"}]' WHERE id = 8;
             INSERT INTO proposals VALUES (9, 'You', 'previous', 2, '[{\"target\":\"body\",\"value\":\"Add backoff.\"}]', NULL);
             INSERT INTO dismissed VALUES (9);
             INSERT INTO proposal_replacements VALUES (8, 9);
             INSERT INTO proposal_drafts VALUES (8, 7);
             UPDATE proposal_replies SET comment_id = 'comment-2', reply = 'Added retry rules.';
             UPDATE resolved_comments SET comment_id = 'comment-2';
             INSERT INTO reopened_comments VALUES ('comment-2', 2);",
        )?;
        drop(legacy_b);

        // A third chat contains only the first revision, which is already in the bound history.
        let legacy_c = rusqlite::Connection::open(data.join(&legacy_c_name))?;
        legacy_c.execute_batch(
            "CREATE TABLE versions(id INTEGER PRIMARY KEY, doc TEXT NOT NULL);
             CREATE TABLE repo_markdown_binding(slot INTEGER PRIMARY KEY CHECK(slot=1), path TEXT NOT NULL, expected TEXT, format TEXT);
             CREATE TABLE repo_markdown_revisions(version INTEGER PRIMARY KEY);",
        )?;
        legacy_c.execute(
            "INSERT INTO versions(id, doc) VALUES (1, ?)",
            [json!({"title":"Spec","body":"Original spec.\n","repo_markdown":true}).to_string()],
        )?;
        legacy_c.execute("INSERT INTO repo_markdown_revisions VALUES (1)", [])?;
        legacy_c.execute(
            "INSERT INTO repo_markdown_binding VALUES (1, 'docs/spec.md', 'hash-1', NULL)",
            [],
        )?;
        drop(legacy_c);

        // Opening via unified store triggers automatic migration + WAL mode.
        let host = Shared::default();
        let call = |session: &str, cmd: &str, args: Value| -> Result<Value> {
            let req = serde_json::from_value(json!({"command":cmd,"args":args}))?;
            dispatch(&data, &host, session, req).map_err(|e| anyhow!(e))
        };
        let db = folders(&data)?;
        let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        assert_eq!(mode.to_ascii_lowercase(), "wal");
        drop(db);

        let snap_a = call(chat_a, "snapshot", json!({}))?;
        let snap_b = call(chat_b, "snapshot", json!({}))?;
        let doc_a = &snap_a["doc_id"];
        let doc_b = &snap_b["doc_id"];
        assert_ne!(doc_a, doc_b);
        assert_eq!(call(chat_c, "snapshot", json!({}))?["doc_id"], *doc_a);
        assert_eq!(snap_a["version"], 2);
        assert_eq!(snap_a["fields"]["body"], "Updated spec with timeouts.\n");
        assert_eq!(snap_a["file_path"], "docs/spec.md");
        assert_eq!(snap_b["version"], 2);
        assert_eq!(snap_b["fields"]["body"], "Updated spec with retries.\n");
        assert!(snap_b["file_path"].is_null());
        assert_eq!(snap_a["comments"].as_array().unwrap().len(), 1);
        assert_eq!(snap_a["comments"][0]["reference"]["id"], "comment-1");
        assert_eq!(snap_a["addressed_comments"].as_array().unwrap().len(), 2);
        assert_eq!(snap_b["comments"].as_array().unwrap().len(), 1);
        assert_eq!(snap_b["comments"][0]["reference"]["id"], "comment-2");
        assert_eq!(snap_b["comments"][0]["reference"]["docId"], *doc_b);
        assert_eq!(
            snap_b["addressed_comments"][0]["reply"],
            "Added retry rules."
        );
        assert_eq!(snap_b["reopened_comments"]["comment-2"], 2);
        let proposal_a = snap_a["pending"][0]["id"].as_i64().unwrap();
        let proposal_b = snap_b["pending"][0]["id"].as_i64().unwrap();
        assert_ne!(proposal_a, proposal_b);
        assert_eq!(snap_b["pending"].as_array().unwrap().len(), 1);
        let db = folders(&data)?;
        for (doc_id, proposal) in [(doc_a, proposal_a), (doc_b, proposal_b)] {
            let doc_id = doc_id.as_str().unwrap();
            let committed: i64 = db.query_row(
                "SELECT id FROM doc_proposals WHERE doc_id = ? AND committed = 2",
                [doc_id],
                |row| row.get(0),
            )?;
            assert_ne!(proposal, committed);
            // Retries must recognize the original operation and its remapped proposal ID.
            assert_eq!(
                call(
                    chat_a,
                    "commit_changes",
                    json!({"docId":doc_id,"head":1,"operation":"apply-update","picks":[{"proposal":committed,"index":0}]})
                )?,
                2
            );
        }
        let replaced: i64 = db.query_row(
            "SELECT previous_id FROM doc_proposal_replacements WHERE proposal_id = ?",
            [proposal_b],
            |row| row.get(0),
        )?;
        assert!(db.query_row(
            "SELECT exists(SELECT 1 FROM doc_dismissed d JOIN doc_proposals p ON p.id = d.proposal_id
             WHERE p.id = ? AND p.doc_id = ?)",
            rusqlite::params![replaced, doc_b.as_str()],
            |row| row.get::<_, bool>(0),
        )?);
        assert!(db.query_row(
            "SELECT exists(SELECT 1 FROM doc_proposal_drafts d JOIN doc_proposals p ON p.id = d.draft_id
             WHERE d.proposal_id = ? AND p.doc_id = ? AND p.committed = 2)",
            rusqlite::params![proposal_b, doc_b.as_str()],
            |row| row.get::<_, bool>(0),
        )?);
        drop(db);
        // Evidence captured in chat_a is readable from chat_b in the unified DB!
        let ev = call(chat_b, "open_code_evidence", json!({"id": ev_id_a}))?;
        assert_eq!(ev["evidence"]["source"]["path"], "src/lib.rs");

        let transcript = call(chat_b, "turn_snapshot", json!({}))?;
        let refs = &transcript["chat"]["items"][0]["references"];
        assert_eq!(refs[0]["docId"], *doc_b);
        assert_eq!(refs[0]["baseProposalId"], proposal_b);
        assert_eq!(refs[1]["suggestion"]["id"], proposal_b);
        assert_eq!(
            refs[1]["suggestion"]["label"],
            format!("Suggestion {proposal_b} · Document body")
        );

        let binding = call(chat_b, "bind_folder", json!({"path":repo}))?;
        let opened = call(
            chat_b,
            "open_repo_document",
            json!({"path":"docs/spec.md","harness":"claude","binding":binding}),
        )?;
        assert_eq!(opened["docId"], *doc_a);

        // Migrate legacy client localStorage state cleanly into SQLite.
        let migrated = call(
            chat_a,
            "migrate_client_state",
            json!({
                "payload": {
                    "sessions": [{"id": chat_c, "title": "Claude Reviewer", "folder": repo_str, "harness": "claude", "started": false},
                        {"id":chat_a,"draft":"Older catalog preview"}],
                    "drafts": {
                        chat_a: {"text": "Follow up [@1]", "textId": "t1", "version": "v1", "references": [{"id":"r1","number":1,"label":"Spec"}]},
                        chat_b: {"text": "Review [@1]", "references": [chat_b_data["items"][0]["references"][1]]}
                    },
                    "pendingSubmissions": [
                        {"sessionId": chat_a, "runId": "00000000-0000-4000-8000-000000000099", "text": "Sent", "textId": "t0", "references": []}
                    ],
                    "docReviewStates": [
                        {"sessionId": chat_a, "reviewFormat": 2, "reviewHead": 2, "reviewAccepted": ["8:0"], "panelState": "closed"},
                        {"sessionId": chat_b, "reviewFormat": 2, "reviewHead": 2, "reviewAccepted": ["8:0", "99:0"],
                         "previewedProposal":8, "feedbackPreviews":[8], "panelState":"open",
                         "fieldDrafts":{"body":{"base":2,"text":"Unsent retry draft"}}}
                    ],
                    "prefs": {"activeSession": chat_a, "sidebarCollapsed": "true"}
                }
            }),
        )?;
        assert_eq!(migrated["importedSessions"], 2);
        assert_eq!(migrated["importedDrafts"], 2);

        let catalog = call(chat_a, "list_sessions", json!({}))?;
        assert_eq!(catalog["activeSession"], chat_a);
        assert_eq!(catalog["sidebarCollapsed"], true);
        assert!(catalog["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == chat_c && s["harness"] == "claude"));
        let draft = call(chat_a, "read_session_draft", json!({}))?;
        assert_eq!(draft["text"], "Follow up [@1]");
        assert_eq!(draft["references"][0]["id"], "r1");
        let draft = call(chat_b, "read_session_draft", json!({}))?;
        assert_eq!(draft["references"][0]["docId"], *doc_b);
        assert_eq!(draft["references"][0]["suggestion"]["id"], proposal_b);
        let consumed = call(
            chat_a,
            "consume_pending_submission",
            json!({"runId": "00000000-0000-4000-8000-000000000099"}),
        )?;
        assert_eq!(consumed["text"], "Sent");
        assert!(call(
            chat_a,
            "consume_pending_submission",
            json!({"runId": "00000000-0000-4000-8000-000000000099"}),
        )?
        .is_null());
        let review = call(chat_a, "read_doc_review_state", json!({}))?;
        assert_eq!(review["reviewHead"], 2);
        assert_eq!(review["reviewAccepted"], json!([format!("{proposal_a}:0")]));
        assert_eq!(review["panelState"], "closed");

        // A normal transcript write after switching documents keeps the legacy
        // comment on the document where it was originally recorded.
        let mut db = folders(&data)?;
        let folder_binding: session_store::FolderBinding = serde_json::from_value(binding)?;
        let submission: Submission = serde_json::from_value(json!({
            "runId":RUN, "expectedRevision":transcript["revision"], "binding":folder_binding,
            "harness":"claude", "prompt":"Follow up",
            "userItem":{"id":RUN,"kind":"user","text":"Follow up"}
        }))?;
        let db_path = session_store::db_path(&data);
        let (previous, _) = session_store::claim(
            &mut db,
            chat_b,
            &Intent {
                submission: &submission,
                folder: &repo,
                folder_identity: &folder_binding.identity,
                artifact_db: &db_path,
                resume: None,
                external: false,
            },
            None,
            None,
        )?;
        let mut next = previous.clone();
        next.chat["items"]
            .as_array_mut()
            .unwrap()
            .push(submission.user_item.clone());
        session_store::update(&mut db, chat_b, &previous, &mut next)?;
        assert_eq!(
            store::document_comments(&db, doc_a.as_str().unwrap())?.len(),
            1
        );
        assert_eq!(
            json!(store::document_comments(&db, doc_b.as_str().unwrap())?),
            snap_b["comments"]
        );
        drop(db);

        let opened = call(chat_b, "open_document", json!({"docId":doc_b}))?;
        assert_eq!(opened["docId"], *doc_b);
        assert!(opened["title"]
            .as_str()
            .unwrap()
            .contains("recovered from docs/spec.md"));
        assert_eq!(call(chat_b, "list_versions", json!({}))?, json!([2, 1]));
        assert_eq!(
            call(chat_b, "read_version", json!({"version":2}))?["fields"],
            snap_b["fields"]
        );
        let queue = call(chat_b, "list_changes", json!({}))?;
        assert_eq!(queue["head"], 2);
        assert_eq!(queue["changes"][0]["proposal"], proposal_b);
        assert_eq!(queue["changes"][0]["index"], 0);
        assert_eq!(queue["changes"][0]["status"], "ready");
        let review_b = call(chat_b, "read_doc_review_state", json!({}))?;
        assert_eq!(review_b["reviewHead"], 2);
        assert_eq!(
            review_b["reviewAccepted"],
            json!([format!("{proposal_b}:0")])
        );
        assert_eq!(review_b["previewedProposal"], proposal_b);
        assert_eq!(review_b["feedbackPreviews"], json!([proposal_b]));
        assert_eq!(
            review_b["fieldDrafts"]["body"],
            json!({"base":2,"text":"Unsent retry draft"})
        );
        assert_eq!(review_b["panelState"], "open");

        let reopened = Shared::default();
        for (session, snapshot) in [(chat_a, &snap_a), (chat_b, &snap_b)] {
            let request = serde_json::from_value(json!({"command":"snapshot","args":{}}))?;
            let actual =
                dispatch(&data, &reopened, session, request).map_err(|error| anyhow!(error))?;
            for key in [
                "doc_id",
                "version",
                "fields",
                "pending",
                "comments",
                "addressed_comments",
                "reopened_comments",
            ] {
                assert_eq!(actual[key], snapshot[key], "{session} {key}");
            }
        }
        let request = serde_json::from_value(json!({"command":"read_doc_review_state","args":{}}))?;
        assert_eq!(
            dispatch(&data, &reopened, chat_b, request).map_err(|error| anyhow!(error))?,
            review_b
        );
        Ok(())
    })();
    let _ = fs::remove_dir_all(&home);
    result
}

#[test]
fn multi_chat_cross_harness_attachment_and_multi_doc_switching_preserve_shared_state() -> Result<()>
{
    let fixture = WorkspaceFixture::new()?;
    fs::create_dir_all(fixture.repo.join("docs"))?;
    fs::write(
        fixture.repo.join("docs/spec.md"),
        "# Delivery Spec\n\nInitial version.\n",
    )?;
    fs::write(
        fixture.repo.join("docs/rollout.md"),
        "# Rollout Plan\n\nPhase 1.\n",
    )?;
    fs::write(fixture.repo.join("worker.rs"), "pub fn retry() {}\n")?;

    let chat_codex = CHAT;
    let chat_claude = "00000000-0000-4000-8000-000000000010";
    let call_for = |session: &str, cmd: &str, args: Value| -> Result<Value> {
        let req = serde_json::from_value(json!({"command":cmd,"args":args}))?;
        dispatch(&fixture.data, &fixture.host, session, req).map_err(|e| anyhow!(e))
    };

    let codex_binding = fixture.binding();
    let claude_binding = call_for(chat_claude, "bind_folder", json!({"path": fixture.repo}))?;

    // Chat 1 (Codex) opens docs/spec.md and captures code evidence + commits v2 + comments.
    let spec_open = call_for(
        chat_codex,
        "open_repo_document",
        json!({"path": "docs/spec.md", "harness": "codex", "binding": codex_binding}),
    )?;
    let spec_doc_id = spec_open["docId"].as_str().unwrap().to_owned();

    let inspected = call_for(
        chat_codex,
        "inspect_code_file",
        json!({"path": "worker.rs"}),
    )?;
    let captured = call_for(
        chat_codex,
        "capture_code_evidence",
        json!({"path": "worker.rs", "revision": inspected["revision"]}),
    )?;
    let evidence_id = captured["id"].as_str().unwrap().to_owned();

    let suggestion = call_for(
        chat_codex,
        "suggest",
        json!({"base": 1, "op": "v2-edit", "edits": [{"target": "body", "value": "\nSecond version.\n"}]}),
    )?;
    assert_eq!(
        call_for(
            chat_codex,
            "apply",
            json!({"head": 1, "ids": [suggestion["proposal_id"]]})
        )?,
        2
    );
    // Record a comment thread in Chat 1's transcript.
    let db = folders(&fixture.data)?;
    store::record_comment(
        &db,
        &spec_doc_id,
        "shared-comment-1",
        chat_codex,
        "turn-codex-1",
        &json!({"id":"shared-comment-1","number":1,"docId":spec_doc_id,"label":"Document (body, version 2)","excerpt":"Second version.","comment":"Check backoff jitter."}),
        None,
    )?;
    drop(db);

    // Chat 2 (Claude Code) opens the SAME docs/spec.md -> shares docId, v2 history, comments, and evidence!
    let claude_open = call_for(
        chat_claude,
        "open_repo_document",
        json!({"path": "docs/spec.md", "harness": "claude", "binding": claude_binding}),
    )?;
    assert_eq!(claude_open["docId"], spec_doc_id);
    assert_eq!(claude_open["existing"], true);
    let claude_snap = call_for(chat_claude, "snapshot", json!({}))?;
    assert_eq!(claude_snap["version"], 2);
    assert_eq!(claude_snap["fields"]["body"], "\nSecond version.\n");
    assert_eq!(
        claude_snap["comments"][0]["reference"]["id"],
        "shared-comment-1"
    );
    assert_eq!(
        claude_snap["attached_sessions"].as_array().unwrap().len(),
        2
    );
    assert_eq!(
        call_for(chat_claude, "list_versions", json!({}))?,
        json!([2, 1])
    );
    // Chat 2 can open the code evidence captured in Chat 1.
    let opened_ev = call_for(
        chat_claude,
        "open_code_evidence",
        json!({"id": evidence_id}),
    )?;
    assert_eq!(opened_ev["evidence"]["source"]["path"], "worker.rs");

    let reply = call_for(
        chat_claude,
        "post_comment_reply",
        json!({"docId":spec_doc_id,"commentId":"shared-comment-1",
               "operationId":"origin-independent","reply":"Does the new limit queue jobs?"}),
    )?;
    assert_eq!(reply["author_kind"], "human");
    assert_eq!(reply["version"], 2);

    // Chat 2 resolves Chat 1's comment -> visible immediately in Chat 1.
    call_for(
        chat_claude,
        "resolve_comment",
        json!({"commentId": "shared-comment-1", "version": 2}),
    )?;
    let codex_snap = call_for(chat_codex, "snapshot", json!({}))?;
    assert_eq!(
        codex_snap["addressed_comments"][0]["comment_id"],
        "shared-comment-1"
    );
    assert_eq!(
        codex_snap["addressed_comments"][1]["reply_id"],
        reply["reply_id"]
    );
    assert_eq!(codex_snap["addressed_comments"][1]["reply"], reply["reply"]);

    // Chat 1 opens a SECOND document docs/rollout.md in the SAME chat (no error!).
    let rollout_open = call_for(
        chat_codex,
        "open_repo_document",
        json!({"path": "docs/rollout.md", "harness": "codex", "binding": codex_binding}),
    )?;
    let rollout_doc_id = rollout_open["docId"].as_str().unwrap().to_owned();
    assert_ne!(rollout_doc_id, spec_doc_id);
    let rollout_snap = call_for(chat_codex, "snapshot", json!({}))?;
    assert_eq!(rollout_snap["fields"]["title"], "Rollout Plan");
    assert_eq!(rollout_snap["version"], 1);

    // Per-document review state stays isolated between docs in the same chat.
    call_for(
        chat_codex,
        "save_doc_review_state",
        json!({"docId": spec_doc_id, "patch": {"panelState": "closed"}}),
    )?;
    call_for(
        chat_codex,
        "save_doc_review_state",
        json!({"docId": rollout_doc_id, "patch": {"panelState": "open"}}),
    )?;
    assert_eq!(
        call_for(
            chat_codex,
            "read_doc_review_state",
            json!({"docId": spec_doc_id})
        )?["panelState"],
        "closed"
    );
    assert_eq!(
        call_for(
            chat_codex,
            "read_doc_review_state",
            json!({"docId": rollout_doc_id})
        )?["panelState"],
        "open"
    );

    // Workspace document list reports both docs and Chat 1 can switch back to docs/spec.md.
    let listed = call_for(chat_codex, "list_workspace_documents", json!({}))?;
    assert_eq!(listed["documents"].as_array().unwrap().len(), 2);
    assert_eq!(listed["activeDocId"], rollout_doc_id);
    call_for(chat_codex, "open_document", json!({"docId": spec_doc_id}))?;
    assert_eq!(
        call_for(chat_codex, "snapshot", json!({}))?["fields"]["title"],
        "Delivery Spec"
    );
    Ok(())
}

#[test]
fn deleting_a_chat_keeps_the_shared_document_and_rejects_stale_writes() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let sibling = "00000000-0000-4000-8000-000000000004";
    let document = "shared-decision";
    let mut db = folders(&fixture.data)?;
    store::create_document_in(
        &mut db,
        document,
        fixture.repo.to_str().unwrap(),
        "codex",
        "create",
        "Deployment",
        "Shared content",
    )?;
    let before = store::snapshot_doc(&db, document, false)?;
    assert!(!before.is_null());
    for session in [CHAT, sibling] {
        session_store::upsert_session(&db, session, &json!({"title":"Deployment chat"}))?;
        session_store::set_active_doc(&db, session, document)?;
    }
    fixture.call(
        "manage_session",
        json!({"operation":{"kind":"rename","title":"First deployment discussion"}}),
    )?;
    assert!(session_store::attached_sessions(&db, document)?
        .iter()
        .any(|record| record["id"] == CHAT && record["title"] == "First deployment discussion"));
    let attachment = fixture.call(
        "add_session_image",
        json!({"image":{"name":"sketch.png","mime":"image/png","data":
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/uioAAAAASUVORK5CYII="}}),
    )?;
    let id = attachment["images"][0]["id"].as_str().unwrap();
    assert!(crate::session_images::read(&db, sibling, id).is_err());
    fixture.call(
        "trace_ui",
        json!({"event":"ui.session_selected","detail":{}}),
    )?;
    fixture.call("manage_session", json!({"operation":{"kind":"delete"}}))?;
    assert!(crate::session_images::read(&db, CHAT, id).is_err());
    assert!(fixture
        .call("upsert_session", json!({"session":{"title":"Stale title"}}))
        .is_err());
    assert!(fixture
        .call(
            "save_session_draft",
            json!({"text":"Stale draft","textId":"stale","version":"stale","references":[]}),
        )
        .is_err());
    fixture.call(
        "trace_ui",
        json!({"event":"ui.session_selected","detail":{}}),
    )?;
    assert!(!fixture
        .data
        .join("session-events")
        .join(format!("{CHAT}.jsonl"))
        .exists());
    let remaining = session_store::attached_sessions(&db, document)?;
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["id"], sibling);
    assert_eq!(
        store::document_meta(&db, document)?.unwrap().title,
        "Deployment"
    );
    assert_eq!(store::snapshot_doc(&db, document, false)?, before);
    Ok(())
}

#[test]
fn command_output_batches_keep_a_bounded_unicode_tail_and_freeze_terminal_rows() -> Result<()> {
    use crate::chat_updates::{batch, Op, OUTPUT_LIMIT};

    let fixture = WorkspaceFixture::new()?;
    let (_, _claim, mut snapshot) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let id = format!("{RUN}:tool");
    let delta = |text: &str| json!({"id":id,"kind":"activity","state":"Working","output":text});
    assert!(snapshot.publish(delta("unmatched"), true).is_none());
    snapshot.publish(
        json!({"id":id,"kind":"activity","state":"Working","detail":"printf output"}),
        false,
    );

    let mut ops = Vec::new();
    let wide = format!("A🌿{}", "x".repeat(OUTPUT_LIMIT - 3));
    for text in [wide.as_str(), "BC"] {
        batch(&mut ops, snapshot.publish(delta(text), true).unwrap());
    }
    let tail = format!("{}BC", "x".repeat(OUTPUT_LIMIT - 3));
    assert_eq!(
        ops,
        vec![Op::AppendOutput {
            item_id: id.clone(),
            text: tail.clone(),
            keep: 0,
            truncated: true
        }]
    );
    assert_eq!(snapshot.chat["items"][0]["output"], tail);
    assert_eq!(snapshot.chat["items"][0]["detail"], "printf output");
    assert_eq!(snapshot.chat["items"][0]["outputTruncated"], true);

    for state in ["Done", "Failed", "Declined", "Interrupted"] {
        let completion = json!({"id":id,"kind":"activity","state":state,"output":"canonical","outputTruncated":false});
        assert!(matches!(
            snapshot.publish(completion, false),
            Some(Op::UpsertItem { .. })
        ));
        assert!(snapshot.publish(delta("late"), true).is_none());
        assert_eq!(snapshot.chat["items"][0]["state"], state);
        assert_eq!(snapshot.chat["items"][0]["output"], "canonical");
        assert_eq!(snapshot.chat["items"][0]["outputTruncated"], false);
    }

    let summary_id = format!("{RUN}:progress");
    let summary =
        json!({"id":summary_id,"kind":"progress","state":"Working","output":"Public summary."});
    assert!(matches!(
        snapshot.publish(summary.clone(), true),
        Some(Op::UpsertItem { .. })
    ));
    assert_eq!(
        snapshot.chat["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["kind"] == "activity")
            .count(),
        1
    );
    snapshot.finish(session_store::Status::Completed, None);
    assert!(snapshot.publish(summary, true).is_none());
    Ok(())
}

fn queue_test_message(
    fixture: &WorkspaceFixture,
    id: &str,
    after: &str,
    text: &str,
) -> Result<Value> {
    let draft = fixture.call("read_session_draft", json!({}))?;
    let references = draft["references"].clone();
    let context = if references.as_array().is_some_and(|refs| !refs.is_empty()) {
        "\n\nDocument context\n\nReferences stay attached."
    } else {
        ""
    };
    let mut item = submission(fixture, id, 0);
    item.prompt = format!("{text}{context}");
    item.user_item = json!({
        "id":id,"kind":"user","text":item.prompt,"displayText":text,
        "images":draft["images"],"references":references,
    });
    fixture.call(
        "queue_followup",
        json!({
            "afterRun":after,"draftVersion":draft["version"],"submission":item,
        }),
    )
}

#[test]
fn queue_migration_preserves_the_legacy_item_and_pause() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let item = submission(&fixture, NEXT_RUN, 0);
    let mut db = folders(&fixture.data)?;
    assert!(session_store::downgrade(&fixture.data)?);
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "DROP TABLE session_followups;
         DROP TABLE session_queue_state;
         PRAGMA user_version=5;
         CREATE TABLE session_followups(
            session TEXT PRIMARY KEY, run_id TEXT NOT NULL, after_run TEXT NOT NULL,
            submission TEXT NOT NULL, draft TEXT NOT NULL, attempt_run TEXT, blocked TEXT
         );",
    )?;
    tx.execute(
        "INSERT INTO session_followups VALUES (?,?,?,?,?,?,?)",
        rusqlite::params![
            CHAT,
            NEXT_RUN,
            RUN,
            serde_json::to_string(&item)?,
            json!({"text":"legacy text","references":[]}).to_string(),
            NEXT_RUN,
            "Review legacy delivery"
        ],
    )?;
    tx.commit()?;
    drop(db);

    let snapshot = fixture.snapshot()?;
    assert_eq!(snapshot["queuePausedReason"], "Review legacy delivery");
    assert_eq!(snapshot["queue"][0]["id"], NEXT_RUN);
    assert_eq!(snapshot["queue"][0]["text"], "legacy text");
    assert_eq!(snapshot["queue"][0]["sending"], false);
    let reopened = folders(&fixture.data)?;
    let saved = session_followup::queued(&reopened, CHAT, None)?.context("missing migrated row")?;
    assert_eq!(saved.attempt_run.as_deref(), Some(NEXT_RUN));
    assert_eq!(saved.submission.user_item, item.user_item);
    assert!(session_store::downgrade(&fixture.data)?);
    reopened.execute_batch(
        "ALTER TABLE session_followups DROP COLUMN steer_for_run; PRAGMA user_version=6;",
    )?;
    drop(reopened);
    let upgraded = fixture.snapshot()?;
    assert_eq!(upgraded["queue"], snapshot["queue"]);
    assert_eq!(upgraded["queuePausedReason"], snapshot["queuePausedReason"]);
    Ok(())
}

#[test]
fn queue_edits_reorder_and_remove_preserve_feedback_and_clean_images() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let (_db, _claim, _) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let feedback = json!([
        {"id":"note","number":1,"comment":"Check [@2]."},
        {"id":"section","number":2,"excerpt":"The original"}
    ]);
    fixture.call(
        "save_session_draft",
        json!({
            "text":"First [@1]","textId":"first","references":feedback,"version":"first",
        }),
    )?;
    let images = fixture.call(
        "add_session_image",
        json!({"image":{
            "name":"diagram.png","mime":"image/png","data":"iVBORw0KGgo="
        }}),
    )?;
    let image_id = &images["images"][0]["id"];
    let cleared = queue_test_message(&fixture, NEXT_RUN, RUN, "First [@1]")?;
    assert_eq!(cleared["draft"]["text"], "");
    assert_eq!(cleared["draft"]["images"], json!([]));
    let third = "00000000-0000-4000-8000-000000000004";
    queue_test_message(&fixture, third, RUN, "Second")?;
    assert_eq!(fixture.snapshot()?["queue"][0]["id"], NEXT_RUN);
    fixture.call(
        "edit_followup",
        json!({"id":NEXT_RUN,"text":"Revised [@1]"}),
    )?;
    fixture.call("reorder_followup", json!({"id":third,"beforeId":NEXT_RUN}))?;
    let snapshot = fixture.snapshot()?;
    assert_eq!(snapshot["queue"][0]["id"], third);
    assert_eq!(snapshot["queue"][1]["text"], "Revised [@1]");
    assert_eq!(snapshot["queue"][1]["images"][0]["id"], *image_id);
    assert_eq!(snapshot["queue"][1]["commentCount"], 1);
    let db = folders(&fixture.data)?;
    let queued = session_followup::queued(&db, CHAT, Some(NEXT_RUN))?.unwrap();
    assert_eq!(
        queued.submission.prompt,
        "Revised [@1]\n\nDocument context\n\nReferences stay attached."
    );
    assert_eq!(queued.submission.user_item["references"], feedback);

    fixture.call(
        "save_session_draft",
        json!({
            "text":"Keep [@1]","textId":"new","version":"new",
            "references":[{"id":"other","number":1,"excerpt":"The other passage"}],
        }),
    )?;
    let removed = fixture.call("remove_followup", json!({"id":NEXT_RUN}))?;
    assert_eq!(removed["removedDrafts"][0]["text"], "Revised [@1]");
    assert_eq!(removed["draft"]["text"], "Keep [@1]");
    assert_eq!(removed["draft"]["references"][1]["comment"], "Check [@3].");
    assert_eq!(removed["draft"]["references"][2]["id"], "section");
    assert!(fixture
        .call("read_session_image", json!({"id":image_id}))
        .is_err());
    fixture.call("clear_queue", json!({}))?;
    assert_eq!(fixture.snapshot()?["queue"], json!([]));
    Ok(())
}

#[test]
fn queue_acceptance_removes_only_the_claimed_item_and_crash_pauses_the_rest() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let (mut db, claim, starting) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let third = "00000000-0000-4000-8000-000000000004";
    let folder = fixture.repo.to_str().unwrap();
    store::create_document_in(&mut db, "doc", folder, "codex", "create", "Doc", "Text")?;
    store::record_comment(
        &db,
        "doc",
        "root",
        CHAT,
        "earlier",
        &json!({"id":"root","docId":"doc","comment":"Original question?"}),
        None,
    )?;
    for (id, text) in [
        (NEXT_RUN, "First queued turn"),
        (third, "Second queued turn"),
    ] {
        session_store::save_session_draft(
            &db,
            CHAT,
            text,
            id,
            &json!([{"id":id,"docId":"doc","replyToCommentId":"root","comment":text}]),
            id,
            &[],
        )?;
        queue_test_message(&fixture, id, RUN, text)?;
    }
    assert!(store::addressed_comments_in(&db, "doc")?.is_empty());
    let mut completed = starting.clone();
    completed.accept("codex", false);
    completed.turn_mut().state = session_store::Status::Completed;
    session_store::update(&mut db, CHAT, &starting, &mut completed)?;
    drop(claim);

    let queued = session_followup::queued(&db, CHAT, None)?.unwrap();
    assert_eq!(queued.submission.run_id, NEXT_RUN);
    let mut item = queued.submission.clone();
    item.expected_revision = completed.revision;
    let deadline = Instant::now() + Duration::from_secs(5);
    let lock = loop {
        if let Some(lock) = session_store::lock(&fixture.data, CHAT)? {
            break lock;
        }
        ensure!(
            Instant::now() < deadline,
            "The preceding turn remained locked."
        );
        thread::sleep(Duration::from_millis(20));
    };
    let (identity, artifact_db) = {
        let session = fixture.host.session(CHAT).unwrap();
        let workspace = session.workspace.lock().unwrap();
        (
            workspace.folder_identity.clone().unwrap(),
            workspace.db.clone().unwrap(),
        )
    };
    let (sending, _) = session_store::claim(
        &mut db,
        CHAT,
        &Intent {
            submission: &item,
            folder: &fixture.repo,
            folder_identity: &identity,
            artifact_db: &artifact_db,
            resume: None,
            external: false,
        },
        Some(&queued.claim(NEXT_RUN, session_followup::Dispatch::Automatic)),
        None,
    )?;
    assert!(store::addressed_comments_in(&db, "doc")?.is_empty());
    assert_eq!(fixture.snapshot()?["queue"][0]["sending"], true);
    assert!(fixture
        .call("remove_followup", json!({"id":NEXT_RUN}))
        .is_err());
    let mut accepted = sending.clone();
    accepted.accept("codex", false);
    session_store::update(&mut db, CHAT, &sending, &mut accepted)?;
    assert_eq!(fixture.snapshot()?["queue"][0]["id"], third);
    let replies = store::addressed_comments_in(&db, "doc")?;
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["reply"], "First queued turn");
    let retained = session_followup::queued(&db, CHAT, Some(third))?.unwrap();
    assert_eq!(
        retained.submission.user_item["references"][0]["replyToCommentId"],
        "root"
    );

    drop(lock);
    let recovered = fixture.wait(|snapshot| snapshot["turn"]["state"] == "interrupted")?;
    assert!(recovered["queuePausedReason"].is_string());
    assert_eq!(recovered["queue"][0]["id"], third);
    fixture.call("clear_queue", json!({}))?;
    let cleared = fixture.snapshot()?;
    assert_eq!(cleared["queue"], json!([]));
    assert!(cleared["queuePausedReason"].is_null());
    Ok(())
}

#[test]
fn queue_caps_items_while_awaiting_input_and_failure_requires_resume() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let (mut db, _lock, starting) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let mut waiting = starting.clone();
    waiting.turn_mut().state = session_store::Status::AwaitingInput;
    session_store::update(&mut db, CHAT, &starting, &mut waiting)?;
    for index in 10..26 {
        let id = format!("00000000-0000-4000-8000-{index:012}");
        queue_test_message(&fixture, &id, RUN, "Queued during approval")?;
    }
    fixture.call(
        "save_session_draft",
        json!({
            "text":"Keep after the cap","textId":"cap","references":[],"version":"cap",
        }),
    )?;
    let error = queue_test_message(&fixture, NEXT_RUN, RUN, "Keep after the cap").unwrap_err();
    assert!(error.to_string().contains("Queue up to 16"));
    assert_eq!(
        fixture.call("read_session_draft", json!({}))?["text"],
        "Keep after the cap"
    );

    let mut failed = waiting.clone();
    failed.turn_mut().state = session_store::Status::Failed;
    session_store::update(&mut db, CHAT, &waiting, &mut failed)?;
    let paused = fixture.snapshot()?;
    assert!(paused["queuePausedReason"].is_string());
    assert_eq!(paused["queue"].as_array().unwrap().len(), 16);
    let head = session_followup::queued(&db, CHAT, None)?.unwrap();
    assert!(head
        .claim(NEXT_RUN, session_followup::Dispatch::Automatic)
        .record(&db, CHAT)
        .is_err());
    // The resume claim clears the pause only after it reserves the head.
    let tx = db.transaction()?;
    head.claim(NEXT_RUN, session_followup::Dispatch::Resume)
        .record(&tx, CHAT)?;
    assert!(session_followup::paused_reason(&tx, CHAT)?.is_none());
    tx.rollback()?;
    assert!(session_followup::paused_reason(&db, CHAT)?.is_some());
    Ok(())
}

fn start_steering_fixture(
    fixture: &WorkspaceFixture,
    first: &Submission,
    script: &str,
) -> Result<()> {
    let (db, claim, snapshot) = fixture.claim(first)?;
    let kind = ProviderKind::try_from(first.harness.as_str()).map_err(anyhow::Error::msg)?;
    let provider = Provider::new(kind, fixture.repo.clone(), None, first.settings.clone())
        .map_err(anyhow::Error::msg)?;
    let mut command = process::Command::new("/bin/sh");
    command
        .args(["-c", script, "steering-fixture"])
        .arg(&fixture.home);
    let session = fixture.host.session(CHAT).unwrap();
    let mut workspace = session.workspace.lock().unwrap();
    workspace.turn = Some(session_runtime::start(session_runtime::Start {
        db,
        updates: fixture.host.chat_updates.clone(),
        root: fixture.data.clone(),
        folder: fixture.repo.clone(),
        identity: workspace.folder_identity.clone().unwrap(),
        session: CHAT.into(),
        harness: first.harness.clone(),
        external: false,
        prompt: first.prompt.clone(),
        provider,
        command: Ok(command),
        snapshot,
        claims: (claim, None),
        after_turn: None,
    })?);
    Ok(())
}

#[test]
fn native_steer_commands_guard_the_turn_and_preserve_the_draft_on_rejection() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let mut db = folders(&fixture.data)?;
    store::create_document_in(
        &mut db,
        "doc",
        fixture.repo.to_str().unwrap(),
        "codex",
        "create",
        "Doc",
        "Text",
    )?;
    store::record_comment(
        &db,
        "doc",
        "root",
        CHAT,
        "earlier",
        &json!({"id":"root","docId":"doc","comment":"Original question?"}),
        None,
    )?;
    let original = submission(&fixture, RUN, 0);
    start_steering_fixture(
        &fixture,
        &original,
        r#"
        while IFS= read -r line; do
            case "$line" in
                *'"method":"initialize"'*)
                    printf '%s\n' '{"id":1,"result":{}}' ;;
                *'"method":"thread/start"'*)
                    printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread"},"model":"original-model","approvalPolicy":"on-request"}}' ;;
                *'"method":"turn/start"'*)
                    while [ ! -f "$1/start" ]; do /bin/sleep 0.02; done
                    printf '%s\n' '{"id":3,"result":{"turn":{"id":"native-turn"}}}' ;;
                *'"id":"workspace-steer-1"'*)
                    while [ ! -f "$1/reject" ]; do /bin/sleep 0.02; done
                    printf '%s\n' '{"id":"workspace-steer-1","error":{"message":"This review turn cannot be steered."}}' ;;
                *'"id":"workspace-steer-2"'*)
                    while [ ! -f "$1/accept" ]; do /bin/sleep 0.02; done
                    printf '%s\n' '{"id":"workspace-steer-2","result":{"turnId":"native-turn"}}' ;;
                *'"id":"workspace-steer-3"'*)
                    printf '%s\n' '{"id":"workspace-steer-3","result":{"turnId":"native-turn"}}'
                    printf '%s\n' '{"id":77,"method":"item/tool/requestUserInput","params":{"threadId":"thread","turnId":"native-turn","questions":[{"id":"detail","header":"Detail","question":"Which detail?","isOther":true}]}}' ;;
            esac
        done
    "#,
    )?;
    let third = "00000000-0000-4000-8000-000000000004";
    let fresh = "00000000-0000-4000-8000-000000000005";
    queue_test_message(&fixture, NEXT_RUN, RUN, "First queued turn")?;
    queue_test_message(&fixture, third, RUN, "Second queued turn")?;
    let draft = fixture.call(
        "add_session_image",
        json!({"image":{
            "name":"figure.png","mime":"image/png","data":"iVBORw0KGgo="
        }}),
    )?;
    let image_id = draft["images"][0]["id"].as_str().unwrap();
    let references = json!([{
        "id":"follow-up","docId":"doc","replyToCommentId":"root","comment":"A steered follow-up."
    }]);
    let draft = fixture.call(
        "save_session_draft",
        json!({
            "text":"Keep this draft","textId":"steer-draft","version":"steer-version",
            "references":references
        }),
    )?;
    assert!(draft.is_null());
    let mut item = submission(&fixture, fresh, 0);
    item.user_item["references"] = references.clone();
    item.user_item["images"] = fixture.call("read_session_draft", json!({}))?["images"].clone();
    let steer = |item: &Submission, run: &str| {
        fixture.call(
            "turn_steer",
            json!({
                "targetRunId":run,"draftVersion":"steer-version","submission":item
            }),
        )
    };
    let promote = |id: &str, target: &str| {
        fixture.call(
            "promote_followup_to_steer",
            json!({"targetRunId":target,"id":id}),
        )
    };
    assert!(steer(&item, RUN).unwrap_err().to_string().contains("start"));
    fs::write(fixture.home.join("start"), "")?;
    fixture.wait(|shot| shot["turn"]["accepted"] == true)?;
    assert!(steer(&item, NEXT_RUN).is_err());
    assert!(promote(third, NEXT_RUN).is_err());
    for settings in [
        json!({"model":"different-model"}),
        json!({"permissionMode":"never"}),
    ] {
        item.settings = settings;
        assert!(steer(&item, RUN)
            .unwrap_err()
            .to_string()
            .contains("new turn"));
    }
    item.settings = json!({"model":"original-model","permissionMode":"on-request"});
    let pending = steer(&item, RUN)?;
    assert_eq!(pending["pendingSteer"]["id"], fresh);
    assert_eq!(
        pending["pendingSteer"]["commentFollowups"][0]["replyToCommentId"],
        "root"
    );
    assert!(store::addressed_comments_in(&db, "doc")?.is_empty());
    let duplicate = "00000000-0000-4000-8000-000000000006";
    assert!(
        queue_test_message(&fixture, duplicate, RUN, "Keep this draft")
            .unwrap_err()
            .to_string()
            .contains("being steered")
    );
    let removed = fixture.call_from(
        &Shared::default(),
        "remove_session_image",
        json!({"id":image_id}),
    )?;
    assert_eq!(removed["images"][0]["id"], image_id);
    assert!(promote(third, RUN)
        .unwrap_err()
        .to_string()
        .contains("confirming"));
    fs::write(fixture.home.join("reject"), "")?;
    fixture.wait(|shot| shot["turn"]["lastSteerError"]["id"] == fresh)?;
    let saved = fixture.call("read_session_draft", json!({}))?;
    assert_eq!(saved["text"], "Keep this draft");
    assert_eq!(saved["images"][0]["id"], image_id);
    assert_eq!(saved["references"], references);
    assert!(store::addressed_comments_in(&db, "doc")?.is_empty());

    assert_eq!(promote(third, RUN)?["pendingSteer"]["id"], third);
    assert_eq!(fixture.snapshot()?["queue"][0]["sending"], true);
    assert!(fixture
        .call("edit_followup", json!({"id":third,"text":"Changed"}))
        .is_err());
    assert!(fixture
        .call("reorder_followup", json!({"id":third}))
        .is_err());
    assert!(fixture
        .call("remove_followup", json!({"id":third}))
        .is_err());
    fs::write(fixture.home.join("accept"), "")?;
    let accepted = fixture.wait(|shot| shot["chat"]["items"][1]["id"] == third)?;
    assert_eq!(accepted["chat"]["items"][1]["steered"], true);
    assert_eq!(accepted["queue"].as_array().unwrap().len(), 1);
    assert_eq!(accepted["queue"][0]["id"], NEXT_RUN);
    assert_eq!(fixture.call("read_session_draft", json!({}))?, saved);

    steer(&item, RUN)?;
    let waiting = fixture.wait(|shot| shot["turn"]["state"] == "awaiting_input")?;
    assert_eq!(waiting["chat"]["items"][2]["id"], fresh);
    assert_eq!(waiting["chat"]["items"][2]["steered"], true);
    let replies = store::addressed_comments_in(&db, "doc")?;
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["reply"], "A steered follow-up.");
    assert_eq!(replies[0]["turn_id"], fresh);
    assert_eq!(fixture.call("read_session_draft", json!({}))?["text"], "");
    assert!(steer(&item, RUN)
        .unwrap_err()
        .to_string()
        .contains("pending request"));
    assert!(promote(NEXT_RUN, RUN)
        .unwrap_err()
        .to_string()
        .contains("pending request"));
    Ok(())
}

#[test]
fn claude_steer_preserves_partial_text_and_prioritizes_the_followup_unless_stopped() -> Result<()> {
    for manual_stop in [false, true] {
        let fixture = WorkspaceFixture::new()?;
        let mut original = submission(&fixture, RUN, 0);
        original.harness = "claude".into();
        start_steering_fixture(
            &fixture,
            &original,
            r#"
            while IFS= read -r line; do
                case "$line" in
                    *'"type":"user"'*)
                        printf '%s\n' '{"type":"system","subtype":"init","session_id":"b660dc5f-cc7b-4b59-b856-79c0aeb4b3df"}'
                        printf '%s\n' '{"type":"assistant","message":{"id":"reply","content":[{"type":"text","text":"Partial response."}]}}' ;;
                    *'"subtype":"interrupt"'*)
                        while [ ! -f "$1/finish" ]; do /bin/sleep 0.02; done
                        printf '%s\n' '{"type":"result","subtype":"success","is_error":false}' ;;
                esac
            done
        "#,
        )?;
        fixture.wait(|shot| shot["chat"]["items"][1]["text"] == "Partial response.")?;
        let third = "00000000-0000-4000-8000-000000000004";
        let queue = |id, text| {
            let draft = fixture.call("read_session_draft", json!({}))?;
            let mut item = submission(&fixture, id, 0);
            item.harness = "claude".into();
            item.prompt = text;
            fixture.call(
                "queue_followup",
                json!({"afterRun":RUN,"draftVersion":draft["version"],"submission":item}),
            )
        };
        queue(NEXT_RUN, "Earlier queue row".into())?;
        queue(third, "Promoted row".into())?;
        let stopping = fixture.call(
            "promote_followup_to_steer",
            json!({"targetRunId":RUN,"id":third}),
        )?;
        assert_eq!(stopping["turn"]["steeredStop"], true);
        assert_eq!(fixture.snapshot()?["queue"][0]["id"], third);
        if manual_stop {
            fixture.call("turn_stop", json!({"runId":RUN}))?;
        }
        fs::write(fixture.home.join("finish"), "")?;
        let finished = fixture.wait(|shot| shot["turn"]["state"] == "interrupted")?;
        assert_eq!(finished["chat"]["items"][1]["text"], "Partial response.");
        let db = folders(&fixture.data)?;
        let front = session_followup::queued(&db, CHAT, None)?.unwrap();
        assert_eq!(front.submission.run_id, third);
        assert_eq!(finished["queue"][1]["id"], NEXT_RUN);
        if manual_stop {
            assert!(finished["turn"]["steeredStop"].is_null());
            assert!(finished["queuePausedReason"].is_string());
            assert!(front.steer_for_run.is_none());
        } else {
            assert_eq!(finished["turn"]["steeredStop"], true);
            assert_eq!(finished["chat"]["items"].as_array().unwrap().len(), 2);
            assert!(finished["queuePausedReason"].is_null());
            assert_eq!(front.steer_for_run.as_deref(), Some(RUN));
            front
                .claim(third, session_followup::Dispatch::Automatic)
                .record(&db, CHAT)?;
        }
    }
    Ok(())
}

#[test]
fn existing_v7_workspace_can_finish_a_turn_after_the_output_image_upgrade() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let db = folders(&fixture.data)?;
    assert!(session_store::downgrade(&fixture.data)?);
    db.execute_batch("DROP TABLE preview_receipts; PRAGMA user_version=7;")?;
    drop(db);

    let (mut db, _claim, previous) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let mut next = previous.clone();
    next.accept("codex", false);
    next.finish(session_store::Status::Completed, None);
    session_store::update(&mut db, CHAT, &previous, &mut next)?;
    assert_eq!(fixture.snapshot()?["turn"]["state"], "completed");
    Ok(())
}

#[test]
fn unread_completions_survive_upgrade_restart_and_stale_acknowledgements() -> Result<()> {
    use session_store::Status;
    const OTHER: &str = "00000000-0000-4000-8000-000000000004";
    const OTHER_RUN: &str = "00000000-0000-4000-8000-000000000005";
    const FAILED_RUN: &str = "00000000-0000-4000-8000-000000000006";
    const AGAIN: &str = "00000000-0000-4000-8000-000000000007";

    let fixture = WorkspaceFixture::new()?;
    let finish = |db: &mut rusqlite::Connection, session, start: &session_store::Snapshot| {
        let mut finished = start.clone();
        finished.accept("codex", false);
        finished.finish(Status::Completed, None);
        session_store::update(db, session, start, &mut finished)?;
        Ok::<_, anyhow::Error>(finished.revision)
    };
    let (mut db, claim, start) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let revision = finish(&mut db, CHAT, &start)?;
    assert!(session_store::downgrade(&fixture.data)?);
    db.execute_batch("DROP TABLE unread_completions; PRAGMA user_version=8;")?;
    drop((claim, db));

    let catalog = || fixture.call("list_sessions", json!({}));
    let unread = |id: &str| -> Result<Option<i64>> {
        Ok(catalog()?["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|record| record["id"] == id)
            .and_then(|record| record["unreadCompletion"].as_i64()))
    };
    assert_eq!(fixture.snapshot()?["turn"]["state"], "completed");
    assert_eq!(unread(CHAT)?, None);

    dispatch(
        &fixture.data,
        &fixture.host,
        OTHER,
        Command::UseFolder {
            source_id: CHAT.into(),
            expected_folder: None,
        },
    )
    .map_err(|error| anyhow!(error))?;
    let other_submission = submission(&fixture, OTHER_RUN, 0);
    let mut other_db = folders(&fixture.data)?;
    let session = fixture.host.session(OTHER).unwrap();
    let workspace = session.workspace.lock().unwrap();
    let (other, _) = session_store::claim(
        &mut other_db,
        OTHER,
        &Intent {
            submission: &other_submission,
            folder: &fixture.repo,
            folder_identity: workspace.folder_identity.as_deref().unwrap(),
            artifact_db: workspace.db.as_deref().unwrap(),
            resume: None,
            external: false,
        },
        None,
        None,
    )?;
    drop(workspace);
    let (mut db, claim, start) = fixture.claim(&submission(&fixture, NEXT_RUN, revision))?;
    let revision = finish(&mut db, CHAT, &start)?;
    finish(&mut other_db, OTHER, &other)?;
    drop((db, other_db, claim));

    let oldest = unread(CHAT)?.unwrap();
    let newest = unread(OTHER)?.unwrap();
    assert!(newest > oldest);
    let fresh_host = Shared::default();
    let retained = fixture.call_from(&fresh_host, "turn_snapshot", json!({}))?;
    assert_eq!(
        retained["unreadCompletion"],
        json!({"id": oldest, "runId": NEXT_RUN})
    );

    let (mut db, claim, start) = fixture.claim(&submission(&fixture, FAILED_RUN, revision))?;
    let mut failed = start.clone();
    failed.finish(Status::Failed, Some("Fixture failure".into()));
    session_store::update(&mut db, CHAT, &start, &mut failed)?;
    drop((claim, db));
    assert_eq!(unread(CHAT)?, Some(oldest));
    assert_eq!(fixture.snapshot()?["unreadCompletion"]["runId"], NEXT_RUN);

    let (mut db, _claim, start) = fixture.claim(&submission(&fixture, AGAIN, failed.revision))?;
    let barrier = std::sync::Barrier::new(2);
    let ack_db = folders(&fixture.data)?;
    thread::scope(|scope| {
        let ack_barrier = &barrier;
        let race = scope.spawn(move || {
            ack_barrier.wait();
            session_store::acknowledge_completion(&ack_db, CHAT, oldest)
        });
        barrier.wait();
        finish(&mut db, CHAT, &start)?;
        race.join().unwrap()?;
        Ok::<_, anyhow::Error>(())
    })?;
    let latest = unread(CHAT)?.unwrap();
    assert!(latest > newest);
    let acknowledge = |id| fixture.call("acknowledge_completion", json!({"id":id}));
    assert_eq!(acknowledge(oldest)?, false);
    assert_eq!(acknowledge(newest)?, false);
    assert_eq!(unread(CHAT)?, Some(latest));
    assert_eq!(acknowledge(latest)?, true);
    assert_eq!(acknowledge(latest)?, false);
    assert_eq!(unread(CHAT)?, None);
    assert_eq!(unread(OTHER)?, Some(newest));
    Ok(())
}

#[test]
fn turn_saves_convert_a_legacy_chat_and_write_only_changed_item_positions() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let mut db = folders(&fixture.data)?;
    let legacy = json!({
        "title": "Saved conversation", "harness": "codex",
        "items": [
            {"id": "duplicate", "kind": "user", "text": "Question", "images": [{"id": "attachment", "name": "chart.png"}]},
            {"id": "duplicate", "kind": "assistant", "text": "Answer"},
            {"kind": "activity", "state": "Done"},
        ]
    });
    let imported = session_store::import(&mut db, CHAT, &legacy.to_string(), Some(0))?;
    assert_eq!(imported.chat, legacy);
    assert!(session_store::downgrade(&fixture.data)?);
    drop(db);

    let (mut db, _claim, initial) = fixture.claim(&submission(&fixture, RUN, imported.revision))?;
    assert_eq!(initial.chat, legacy);
    db.execute_batch(
        "CREATE TEMP TABLE item_writes(operation TEXT, position INTEGER);
         CREATE TEMP TRIGGER item_insert AFTER INSERT ON main.chat_items
         BEGIN INSERT INTO item_writes VALUES ('insert', new.position); END;
         CREATE TEMP TRIGGER item_update AFTER UPDATE ON main.chat_items
         BEGIN INSERT INTO item_writes VALUES ('update', new.position); END;
         CREATE TEMP TRIGGER item_delete AFTER DELETE ON main.chat_items
         BEGIN INSERT INTO item_writes VALUES ('delete', old.position); END;",
    )?;
    let writes = |db: &rusqlite::Connection| -> Result<Vec<(String, i64)>> {
        let mut stmt = db.prepare("SELECT operation, position FROM item_writes ORDER BY rowid")?;
        let written = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        db.execute("DELETE FROM item_writes", [])?;
        Ok(written)
    };
    let mut accepted = initial.clone();
    accepted.accept("codex", false);
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_conversion BEFORE INSERT ON main.chat_items
         WHEN new.position=2 BEGIN SELECT RAISE(ABORT, 'conversion interrupted'); END;",
    )?;
    assert!(
        session_store::update(&mut db, CHAT, &initial, &mut accepted)
            .unwrap_err()
            .to_string()
            .contains("conversion interrupted")
    );
    assert!(writes(&db)?.is_empty());
    let reopened = folders(&fixture.data)?;
    assert!(session_store::read(&reopened, CHAT)? == initial);
    assert_eq!(
        reopened.query_row(
            "SELECT count(*) FROM chat_item_layouts WHERE session=?",
            [CHAT],
            |row| row.get::<_, usize>(0),
        )?,
        0
    );
    drop(reopened);
    db.execute_batch("DROP TRIGGER fail_conversion")?;
    session_store::update(&mut db, CHAT, &initial, &mut accepted)?;
    assert_eq!(
        writes(&db)?,
        (0..4)
            .map(|position| ("insert".into(), position))
            .collect::<Vec<_>>()
    );
    let stored_metadata: String = db.query_row(
        "SELECT data FROM chat_records WHERE session=?",
        [CHAT],
        |row| row.get(0),
    )?;
    assert!(serde_json::from_str::<Value>(&stored_metadata)?
        .get("items")
        .is_none());
    assert!(session_store::read(&db, CHAT)? == accepted);

    db.execute(
        "INSERT INTO session_images VALUES (?, 'attachment', 'chart.png', 'image/png', x'00', 0, 0)",
        [CHAT],
    )?;
    crate::session_images::delete_if_unused(&db, CHAT, &accepted.chat["items"][0])?;
    assert!(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM session_images WHERE session=? AND id='attachment')",
        [CHAT],
        |row| row.get::<_, bool>(0)
    )?);

    let reply = json!({"id":format!("{RUN}:reply"),"kind":"assistant","text":"Latest"});
    let mut appended = accepted.clone();
    assert!(appended.publish(reply.clone(), false).is_some());
    session_store::update(&mut db, CHAT, &accepted, &mut appended)?;
    assert_eq!(writes(&db)?, [("insert".into(), 4)]);
    let mut streamed = appended.clone();
    assert!(streamed.publish(reply, true).is_some());
    session_store::update(&mut db, CHAT, &appended, &mut streamed)?;
    assert_eq!(writes(&db)?, [("update".into(), 4)]);

    let mut stale = appended.clone();
    stale.chat["items"][0]["text"] = json!("Stale change");
    assert!(session_store::update(&mut db, CHAT, &appended, &mut stale).is_err());
    assert!(writes(&db)?.is_empty());
    assert!(session_store::read(&db, CHAT)? == streamed);

    let mut edited = streamed.clone();
    let items = edited.chat["items"].as_array_mut().unwrap();
    items.swap(0, 1);
    items[1]["text"] = json!("Updated question");
    items.pop();
    session_store::update(&mut db, CHAT, &streamed, &mut edited)?;
    assert_eq!(
        writes(&db)?,
        [
            ("update".into(), 0),
            ("update".into(), 1),
            ("delete".into(), 4)
        ]
    );
    drop(db);
    assert!(session_store::read(&folders(&fixture.data)?, CHAT)? == edited);
    let raw = fixture.call("read_chat", json!({}))?;
    assert_eq!(
        serde_json::from_str::<Value>(raw.as_str().unwrap())?,
        edited.chat
    );
    Ok(())
}

#[test]
fn transcript_schema_migration_rolls_back_and_retries_on_reopen() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = folders(root.path())?;
    assert!(session_store::downgrade(root.path())?);
    let saved = r#"{"title":"Before upgrade","items":[{"text":"Original"}]}"#;
    db.execute("INSERT INTO chats VALUES ('legacy',?)", [saved])?;
    // Fail after the compatibility tables have been renamed.
    db.execute_batch("CREATE TABLE chat_items (fixture INTEGER);")?;
    assert!(folders(root.path()).is_err());
    let reopened = store::connect(&session_store::db_path(root.path()))?;
    assert_eq!(store::schema_version(&reopened)?, 9);
    let legacy: String =
        reopened.query_row("SELECT data FROM chats WHERE session='legacy'", [], |row| {
            row.get(0)
        })?;
    assert_eq!(legacy, saved);
    reopened.prepare("SELECT source FROM migrated_sources")?;
    assert!(reopened
        .prepare("SELECT session FROM chat_item_layouts")
        .is_err());
    reopened.execute_batch("DROP TABLE chat_items")?;
    let upgraded = folders(root.path())?;
    assert_eq!(store::schema_version(&upgraded)?, 10);
    assert_eq!(
        session_store::read_chat_data(&upgraded, "legacy")?.as_deref(),
        Some(saved)
    );
    Ok(())
}

#[test]
fn downgrade_restores_current_transcripts_and_allows_prior_writes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = folders(root.path())?;
    let first = json!({"items":[{"id":"image","images":[{"id":"blob"}]},null],"title":"first"});
    let second = json!({"items":[{"text":"second"}],"metadata":{"unknown":37}});
    for (session, chat) in [("a", &first), ("b", &second)] {
        session_store::import(&mut db, session, &chat.to_string(), Some(0))?;
    }
    db.execute_batch(
        "INSERT INTO chat_records VALUES ('untouched', '{\"items\":[{}]}');
         INSERT INTO session_images VALUES ('a','blob','chart.png','image/png',x'000102',0,0);
         INSERT INTO chat_heads VALUES ('a', 12, NULL);
         CREATE TRIGGER abort_downgrade BEFORE UPDATE ON chat_records WHEN new.session='b'
         BEGIN SELECT RAISE(ABORT, 'downgrade interrupted'); END;",
    )?;
    // The previous binary checks migrated_sources even with user_version=10.
    let prior_open = |db: &rusqlite::Connection| {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM migrated_sources WHERE source = 'legacy:workspace-files-v1')",
            [], |row| row.get::<_, bool>(0),
        )
    };
    let prior_write = |db: &rusqlite::Connection, chat: &Value| {
        db.execute(
            "INSERT INTO chats VALUES (?,?) ON CONFLICT(session) DO UPDATE SET data=excluded.data",
            ["a", &chat.to_string()],
        )
    };
    assert!(prior_open(&db).is_err());
    assert!(prior_write(&db, &json!({"items":[]})).is_err());
    assert!(session_store::downgrade(root.path())
        .unwrap_err()
        .to_string()
        .contains("downgrade interrupted"));
    let reopened = folders(root.path())?;
    assert_eq!(store::schema_version(&reopened)?, 10);
    assert_eq!(session_store::read(&reopened, "a")?.chat, first);
    assert!(prior_open(&reopened).is_err());
    let split_metadata: String = reopened.query_row(
        "SELECT data FROM chat_records WHERE session='a'",
        [],
        |row| row.get(0),
    )?;
    assert!(serde_json::from_str::<Value>(&split_metadata)?
        .get("items")
        .is_none());
    reopened.execute_batch("DROP TRIGGER abort_downgrade")?;

    assert!(session_store::downgrade(root.path())?);
    assert!(!session_store::downgrade(root.path())?);
    let legacy = store::connect(&session_store::db_path(root.path()))?;
    assert!(prior_open(&legacy)?);
    assert_eq!(store::schema_version(&legacy)?, 9);
    for (session, expected) in [
        ("a", first),
        ("b", second),
        ("untouched", json!({"items":[{}]})),
    ] {
        let data: String =
            legacy.query_row("SELECT data FROM chats WHERE session=?", [session], |row| {
                row.get(0)
            })?;
        assert_eq!(serde_json::from_str::<Value>(&data)?, expected);
    }
    let bytes: Vec<u8> = legacy.query_row(
        "SELECT bytes FROM session_images WHERE session='a' AND id='blob'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(bytes, [0, 1, 2]);
    let newer = json!({"items":[{"text":"Saved by the older app"}]});
    prior_write(&legacy, &newer)?;
    let upgraded_again = folders(root.path())?;
    let snapshot = session_store::read(&upgraded_again, "a")?;
    assert_eq!(snapshot.chat, newer);
    assert_eq!(snapshot.revision, 12);
    Ok(())
}

#[test]
fn output_image_slots_survive_rollback_replay_source_rename_and_restart() -> Result<()> {
    use crate::output_images::{Content, Output, Part, Source, Unavailable};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use image::{codecs::png::PngEncoder, ImageEncoder};

    let fixture = WorkspaceFixture::new()?;
    let mut png = Vec::new();
    PngEncoder::new(&mut png).write_image(
        &[32, 96, 128, 255],
        1,
        1,
        image::ExtendedColorType::Rgba8,
    )?;
    fs::write(fixture.repo.join("chart.png"), &png)?;
    let upload = fixture.call(
        "add_session_image",
        json!({"image":{
            "name":"draft.png","mime":"image/png","data":STANDARD.encode(&png)
        }}),
    )?;
    let draft = upload["images"][0]["id"].as_str().unwrap();
    let (mut db, claim, original) = fixture.claim(&submission(&fixture, RUN, 0))?;
    db.execute(
        "INSERT INTO session_catalog(session,title,folder) VALUES (?,?,?) ON CONFLICT(session) DO NOTHING",
        rusqlite::params![CHAT, "Image fixture", fixture.repo.to_str().unwrap()],
    )?;
    let identity = folder_identity(&fixture.repo)?;
    let folder = (fixture.repo.as_path(), identity.as_str());
    let parent = format!("{RUN}:shared-id");
    let child = format!("{RUN}:subagent:\"child\":entry:shared-id");
    let mut snapshot = original.clone();
    snapshot.accept("codex", false);
    snapshot.publish(
        json!({"id":parent,"kind":"assistant","text":"Legacy text"}),
        false,
    );
    snapshot.publish(json!({"id":child,"kind":"activity","childId":format!("{RUN}:subagent:\"child\""),"state":"Done"}), false);
    let source = |path: &str, sha256: Option<String>| Source::Workspace {
        path: path.into(),
        sha256,
    };
    let image = |slot, source| Part {
        slot,
        content: Content::Image {
            source,
            caption: Some(format!("Chart {slot}")),
        },
    };
    let outputs = [
        (
            parent.clone(),
            Output::Parts(vec![
                image(2, source("chart.png", None)),
                Part {
                    slot: 0,
                    content: Content::Text("Read this first.".into()),
                },
                image(1, source("chart.png", None)),
                image(3, source("chart.png", Some("wrong digest".into()))),
                image(4, source("absent.png", None)),
                image(5, Source::Unavailable(Unavailable::Unsupported)),
                image(
                    6,
                    Source::Inline {
                        mime: "image/png".into(),
                        base64: "iVBORw0KGgo=".into(),
                    },
                ),
                image(
                    7,
                    Source::Inline {
                        mime: "image/png".into(),
                        base64: "A".repeat(crate::output_images::MAX_ENCODED + 1),
                    },
                ),
            ]),
        ),
        (
            child.clone(),
            Output::Parts(vec![image(0, source("chart.png", None))]),
        ),
    ];
    let write = |db: &mut rusqlite::Connection,
                 previous: &session_store::Snapshot,
                 next: &mut session_store::Snapshot| {
        session_store::update_with_output(db, CHAT, previous, next, folder, &outputs)
    };
    db.execute_batch("CREATE TRIGGER force_output_rollback BEFORE INSERT ON chat_items BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;")?;
    assert!(write(&mut db, &original, &mut snapshot)
        .unwrap_err()
        .to_string()
        .contains("fixture rollback"));
    assert_eq!(session_store::read(&db, CHAT)?.revision, original.revision);
    let count = |db: &rusqlite::Connection| {
        db.query_row(
            "SELECT count(*) FROM session_images WHERE id GLOB 'out-*'",
            [],
            |row| row.get::<_, usize>(0),
        )
    };
    assert_eq!(count(&db)?, 0);
    db.execute_batch("DROP TRIGGER force_output_rollback")?;
    write(&mut db, &original, &mut snapshot)?;
    assert_eq!(count(&db)?, 1);
    assert!(
        write(&mut db, &original, &mut snapshot).is_err(),
        "stale revision committed"
    );
    let items = &snapshot.chat["items"];
    let parts = &items[1]["parts"];
    let id = parts[1]["imageId"].as_str().unwrap();
    assert_eq!(
        parts[0],
        json!({"type":"text","slot":0,"text":"Read this first."})
    );
    assert_eq!(parts[1]["caption"], "Chart 1");
    assert_eq!(parts[2]["caption"], "Chart 2");
    assert_eq!(parts[2]["imageId"], id);
    assert_eq!(items[2]["parts"][0]["imageId"], id);
    assert_eq!(
        parts[3]["reason"],
        "Image source changed before it could be saved."
    );
    assert_eq!(parts[4]["reason"], "Image content is unavailable.");
    assert_eq!(parts[5]["reason"], "Unsupported image source or format.");
    assert_eq!(parts[6]["reason"], "Invalid or corrupt image.");
    assert_eq!(parts[7]["reason"], "Image exceeds the output size limit.");
    assert!(!snapshot.chat.to_string().contains(&STANDARD.encode(&png)));
    let id = id.to_owned();
    let saved_parts = parts.clone();
    fs::rename(
        fixture.repo.join("chart.png"),
        fixture.repo.join("moved.png"),
    )?;
    let mut next = snapshot.clone();
    next.publish(
        json!({"id":parent,"kind":"assistant","text":" continued."}),
        true,
    );
    next.publish(
        json!({"id":child,"kind":"activity","state":"Interrupted"}),
        false,
    );
    write(&mut db, &snapshot, &mut next)?;
    assert_eq!(
        &next.chat["items"][1]["parts"].as_array().unwrap()[..3],
        &saved_parts.as_array().unwrap()[..3]
    );
    assert_eq!(next.chat["items"][1]["text"], "Legacy text continued.");
    assert_eq!(next.chat["items"][2]["parts"][0]["imageId"], id);
    assert_eq!(count(&db)?, 1);
    next.finish(session_store::Status::Completed, None);
    let previous = session_store::read(&db, CHAT)?;
    session_store::update(&mut db, CHAT, &previous, &mut next)?;
    drop(db);
    drop(claim);

    let host = Shared::default();
    let snapshot = fixture.call_from(&host, "turn_snapshot", json!({}))?;
    assert_eq!(snapshot["chat"]["items"][1]["parts"][1]["imageId"], id);
    let read = fixture.call_from(&host, "read_session_image", json!({"id":id}))?;
    assert_eq!(
        read["url"],
        format!("data:image/png;base64,{}", STANDARD.encode(&png))
    );
    assert_eq!(
        fixture.call_from(&host, "read_session_draft", json!({}))?["images"][0]["id"],
        draft
    );
    let request = serde_json::from_value(json!({"command":"read_session_image","args":{"id":id}}))?;
    assert!(dispatch(&fixture.data, &host, NEXT_RUN, request).is_err());
    fixture.call_from(
        &host,
        "manage_session",
        json!({"operation":{"kind":"delete"}}),
    )?;
    assert!(fixture
        .call_from(&host, "read_session_image", json!({"id":id}))
        .is_err());
    assert_eq!(count(&session_store::open(&fixture.data)?)?, 0);
    Ok(())
}

#[test]
fn preview_receipts_isolate_claims_and_discard_abandoned_results_on_recovery() -> Result<()> {
    use crate::{diagram_preview::Preview, preview_receipts};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use image::{codecs::png::PngEncoder, ImageEncoder};

    let fixture = WorkspaceFixture::new()?;
    let (mut db, claim, _) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let mut bytes = Vec::new();
    PngEncoder::new(&mut bytes).write_image(
        &[0, 0, 0, 255],
        1,
        1,
        image::ExtendedColorType::Rgba8,
    )?;
    let mut preview = Preview {
        png: STANDARD.encode(bytes),
        report: json!({"diagramId":"fixture","image":{"width":1,"height":1}}),
    };
    preview_receipts::stage(&mut db, CHAT, RUN, None, &mut preview)?;
    let content = json!([{"type":"text","text":preview.report.to_string()}]);
    let completion = preview_receipts::Completion::from_content(None, &content);
    let tx = db.transaction()?;
    assert!(preview_receipts::claim(&tx, NEXT_RUN, RUN, "item", &completion)?.is_none());
    assert!(preview_receipts::claim(&tx, CHAT, NEXT_RUN, "item", &completion)?.is_none());
    assert!(preview_receipts::claim(&tx, CHAT, RUN, "item", &completion)?.is_some());
    assert!(preview_receipts::claim(&tx, CHAT, RUN, "item", &completion)?.is_some());
    assert!(preview_receipts::claim(&tx, CHAT, RUN, "other-item", &completion)?.is_none());
    tx.commit()?;
    preview
        .report
        .as_object_mut()
        .unwrap()
        .remove(preview_receipts::REPORT_KEY);
    preview_receipts::stage(&mut db, CHAT, RUN, Some("abandoned"), &mut preview)?;
    let recovered = session_store::recover_locked(&mut db, &fixture.data, CHAT)?;
    drop(claim);
    assert!(!recovered.active());
    let remaining: usize = db.query_row("SELECT count(*) FROM preview_receipts", [], |row| {
        row.get(0)
    })?;
    assert_eq!(remaining, 0);
    assert!(preview_receipts::stage(&mut db, CHAT, RUN, None, &mut preview).is_err());
    Ok(())
}

#[test]
fn completed_markdown_images_reuse_only_authorized_native_images() -> Result<()> {
    use crate::output_images::{Content, Output, Part, Source};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use image::{codecs::png::PngEncoder, ImageEncoder};

    let fixture = WorkspaceFixture::new()?;
    let mut png = Vec::new();
    PngEncoder::new(&mut png).write_image(
        &[32, 96, 128, 255],
        1,
        1,
        image::ExtendedColorType::Rgba8,
    )?;
    fs::write(fixture.repo.join("local (x).png"), &png)?;
    fs::write(fixture.home.join("provider.png"), &png)?;
    let outside = fixture.home.join("provider.png");
    let alias = fixture.home.join("outside-alias.png");
    fs::write(&alias, &png)?;
    std::os::unix::fs::symlink(&alias, fixture.repo.join("escape.png"))?;
    let text = format!(
        "Before ![inline](local%20\\(x\\).png) between ![repeat](local%20\\(x\\).png).\n\n\
         ![authorized](<{}>) ![outside](<{}>) ![symlink](escape.png)\n\n\
         `![inline code](ignored.png)`\n\n```md\n![code block](ignored.png)\n```",
        outside.display(),
        alias.display()
    );
    let (mut db, _lock, original) = fixture.claim(&submission(&fixture, RUN, 0))?;
    let identity = folder_identity(&fixture.repo)?;
    let folder = (fixture.repo.as_path(), identity.as_str());
    let answer = format!("{RUN}:answer");
    let mut active = original.clone();
    active.accept("codex", false);
    active.publish(json!({"id":answer,"kind":"assistant","text":text}), false);
    session_store::update_with_output(
        &mut db,
        CHAT,
        &original,
        &mut active,
        folder,
        &[(
            answer,
            Output::Parts(vec![Part {
                slot: 0,
                content: Content::Image {
                    source: Source::Inline {
                        mime: "image/png".into(),
                        base64: STANDARD.encode(&png),
                    },
                    caption: Some("Native chart".into()),
                },
            }]),
        )],
    )?;
    let native_id = active.chat["items"][1]["parts"][0]["imageId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(active.chat["items"][1]["markdownImages"].is_null());
    let mut complete = active.clone();
    complete.chat["items"][1]["parts"][0]["sourcePath"] = json!(outside);
    fs::write(
        &outside,
        "The provider replaced the file after saving its output.",
    )?;
    complete.finish(session_store::Status::Completed, None);
    session_store::update_with_output(&mut db, CHAT, &active, &mut complete, folder, &[])?;
    let item = &complete.chat["items"][1];
    assert_eq!(item["text"], text);
    assert_eq!(item["parts"][0]["caption"], "Native chart");
    assert_eq!(item["parts"][0]["slot"], 0);
    let bindings = item["markdownImages"].as_array().unwrap();
    assert_eq!(bindings.len(), 5);
    for (slot, binding) in bindings.iter().take(3).enumerate() {
        assert_eq!(binding["imageId"], native_id);
        assert_eq!(binding["slot"], slot);
    }
    assert_ne!(bindings[0]["destination"], bindings[2]["destination"]);
    for binding in &bindings[3..] {
        assert!(binding["reason"].is_string());
        assert!(binding["imageId"].is_null());
    }
    fs::remove_file(fixture.repo.join("local (x).png"))?;
    let stored = session_store::read(&db, CHAT)?;
    assert_eq!(stored.chat["items"][1], *item);
    Ok(())
}
