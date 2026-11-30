use super::*;
use std::{
    fs, process, thread,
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
        let sessions = self.host.lock().unwrap();
        let workspace = sessions.get(CHAT).unwrap();
        let snapshot = session_store::claim(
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
        self.host.lock().unwrap().clear();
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
        .call("turn_submit", serde_json::to_value(submission(&fixture, RUN, 0))?)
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
    let interrupted = fixture.call_from(
        &attached,
        "turn_snapshot",
        json!({"since":starting.revision}),
    )?;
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
fn worker_flushes_partial_text_and_delivers_each_answer_once_across_clients() -> Result<()> {
    let fixture = WorkspaceFixture::new()?;
    let submission = submission(&fixture, RUN, 0);
    let (db, claim, snapshot) = fixture.claim(&submission)?;
    let gate = fixture.home.join("client-saw-partial");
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
                    printf '%s\n' \
                        '{"method":"item/agentMessage/delta","params":{"threadId":"original","turnId":"provider-turn","itemId":"reply","delta":"Streaming "}}' \
                        '{"method":"item/agentMessage/delta","params":{"threadId":"original","turnId":"provider-turn","itemId":"reply","delta":"before input."}}'
                    while [ ! -f "$1" ]; do /bin/sleep 0.02; done
                    printf '%s\n' '{"id":77,"method":"item/tool/requestUserInput","params":{"threadId":"original","turnId":"provider-turn","questions":[{"id":"token","header":"Token","question":"Enter the token","isSecret":true,"isOther":true}]}}' ;;
                *'"id":77,'*)
                    case "$line" in *'workspace-secret-answer'*) printf '%s\n' accepted >> "$2" ;; esac ;;
                *'"method":"turn/interrupt"'*)
                    printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original","turn":{"id":"provider-turn","status":"interrupted"}}}' ;;
            esac
        done
    "#, "workspace-fixture"]).arg(&gate).arg(&counter);
    let provider = Provider::new(ProviderKind::Codex, fixture.repo.clone(), None, json!({}))
        .map_err(|error| anyhow!(error))?;
    {
        let mut sessions = fixture.host.lock().unwrap();
        let workspace = sessions.get_mut(CHAT).unwrap();
        workspace.turn = Some(session_runtime::start(session_runtime::Start {
            db,
            root: fixture.data.clone(),
            artifact_db: workspace.db.clone().unwrap(),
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
        })?);
    }
    let streaming =
        fixture.wait(|shot| shot["chat"]["items"][1]["text"] == "Streaming before input.")?;
    assert_eq!(streaming["turn"]["state"], "running");
    assert_eq!(streaming["chat"]["items"][0], submission.user_item);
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
    assert!(fixture.call("turn_answer", answer).is_err());

    fixture.call("turn_stop", json!({"runId":RUN}))?;
    let stopped = fixture.wait(|shot| shot["turn"]["state"] == "interrupted")?;
    assert_eq!(fs::read_to_string(counter)?, "accepted\n");
    assert_eq!(
        stopped["chat"]["items"][1]["text"],
        "Streaming before input."
    );
    assert_eq!(stopped["turn"]["accepted"], true);
    assert_eq!(fixture.call("turn_stop", json!({"runId":RUN}))?, stopped);
    for file in [
        fixture.data.join("session-folders.sqlite"),
        fixture
            .data
            .join("session-events")
            .join(format!("{CHAT}.jsonl")),
    ] {
        assert!(!String::from_utf8_lossy(&fs::read(file)?).contains("workspace-secret-answer"));
    }
    Ok(())
}

fn start_identity_fixture(
    fixture: &WorkspaceFixture,
    submission: &Submission,
    native_reply: &str,
) -> Result<()> {
    fixture.wait(|_| !fixture.host.lock().unwrap().get(CHAT).unwrap().running())?;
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
    let mut sessions = fixture.host.lock().unwrap();
    let workspace = sessions.get_mut(CHAT).unwrap();
    workspace.turn = Some(session_runtime::start(session_runtime::Start {
        db,
        root: fixture.data.clone(),
        artifact_db: workspace.db.clone().unwrap(),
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
    let mut retry = submission(&fixture, NEXT_RUN, acknowledged["revision"].as_i64().unwrap());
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
        let rejected = fixture.call_from(state, "set_document_harness", json!({
            "harness":"claude","expectedRevision":0,"binding":stale.binding
        })).unwrap_err();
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

    let lost = fixture.snapshot()?;
    assert_eq!(lost["turn"]["state"], "uncertain");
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
    assert_eq!(
        fixture.call_from(&reopened, "turn_snapshot", json!({}))?,
        acknowledged
    );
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
