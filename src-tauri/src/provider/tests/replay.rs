use super::*;

#[test]
fn launcher_scopes_artifact_tools_to_the_session_and_run() {
    for kind in [ProviderKind::Codex, ProviderKind::Claude] {
        let provider = Provider::new(
            kind,
            PathBuf::from("/repo"),
            Some(CLAUDE_SESSION.into()),
            Value::Null,
        )
        .unwrap();
        let cmd = provider.launch(
            Path::new("/harness"),
            Path::new("/app"),
            Path::new("/data/db"),
            "session",
            "run",
        );
        let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap()).collect();
        assert_eq!(cmd.get_current_dir(), Some(Path::new("/repo")));
        let expected = json!([
            "--artifact-mcp",
            "/data/db",
            kind.as_str(),
            "session",
            "run",
            "/repo"
        ]);
        match kind {
            ProviderKind::Codex => {
                assert_eq!(args[0], "app-server");
                assert!(args.contains(
                    &format!("mcp_servers.workspace_artifacts.args={expected}").as_str()
                ));
            }
            ProviderKind::Claude => {
                let args_at = args.iter().position(|arg| *arg == "--mcp-config").unwrap();
                let config: Value = serde_json::from_str(args[args_at + 1]).unwrap();
                assert_eq!(
                    config["mcpServers"]["workspace_artifacts"]["args"],
                    expected
                );
                assert!(args
                    .windows(2)
                    .any(|args| args == ["--resume", CLAUDE_SESSION]));
            }
            _ => unreachable!("only the built-in adapters are covered here"),
        }
    }
}

const CODEX_THREAD: &str = "fixture-thread";
const CLAUDE_SESSION: &str = "12345678-1234-4234-8234-123456789abc";

fn adapter(kind: ProviderKind, resume: Option<&str>, mode: Option<&str>) -> Provider {
    Provider::new(
        kind,
        PathBuf::from("/repo"),
        resume.map(str::to_owned),
        json!({"permissionMode":mode}),
    )
    .unwrap()
}

fn fixture(source: &str) -> Vec<Value> {
    source
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn write(actions: &[Action]) -> &Value {
    actions
        .iter()
        .find_map(|action| match action {
            Action::Write(value) => Some(value),
            _ => None,
        })
        .expect("native write")
}

fn request(actions: &[Action]) -> &Value {
    actions
        .iter()
        .find_map(|action| match action {
            Action::Request(value) => Some(value),
            _ => None,
        })
        .expect("native request")
}

fn settings(actions: &[Action]) -> &Value {
    actions
        .iter()
        .rev()
        .find_map(|action| match action {
            Action::Settings(value) => Some(value),
            _ => None,
        })
        .expect("native settings receipt")
}

fn error(actions: &[Action]) -> &str {
    actions
        .iter()
        .find_map(|action| match action {
            Action::Finished { error: Some(error) } | Action::Rejected(error) => {
                Some(error.as_str())
            }
            _ => None,
        })
        .expect("terminal failure")
}

fn item<'a>(actions: &'a [Action], id: &str) -> (&'a Value, bool) {
    actions
        .iter()
        .find_map(|action| match action {
            Action::Item { item, append } if item["id"] == id => Some((item, *append)),
            _ => None,
        })
        .expect("normalized item")
}

fn replay_items_into_store(actions: &[Vec<Action>]) -> anyhow::Result<Value> {
    use crate::session_store::{ensure_schema, read_chat_data, save_chat, Snapshot};

    let mut snapshot = Snapshot {
        chat: json!({"items":[{"id":"legacy","kind":"activity","state":"Done","title":"Old tool"}]}),
        revision: 0,
        turn: None,
        unread_completion: None,
        stream_cursor: None,
        pending_steer: None,
        native_handoff: false,
        delivery: false,
    };
    for action in actions.iter().flatten() {
        if let Action::Item { item, append } = action {
            snapshot.publish(item.clone(), *append);
        }
    }
    let mut db = rusqlite::Connection::open_in_memory()?;
    ensure_schema(&db)?;
    let transaction = db.transaction()?;
    save_chat(&transaction, "fixture", &Value::Null, &snapshot.chat)?;
    transaction.commit()?;
    let saved: Value = serde_json::from_str(&read_chat_data(&db, "fixture")?.unwrap())?;
    assert_eq!(saved, snapshot.chat);
    assert!(saved["items"][0].get("activityLabel").is_none());
    Ok(saved)
}

fn saved_item<'a>(chat: &'a Value, id: &str) -> &'a Value {
    elements(&chat["items"])
        .find(|item| item["id"] == id)
        .unwrap()
}

fn codex_initialized(adapter: &mut Provider) {
    assert_eq!(
        write(&adapter.start("Inspect the design").unwrap())["method"],
        "initialize"
    );
    adapter.receive(json!({"id":1,"result":{"userAgent":"codex/0.166.0"}}));
}

#[test]
fn codex_replays_skill_selection_confirmed_settings_approvals_questions_and_completion() {
    let mut provider = adapter(ProviderKind::Codex, Some(CODEX_THREAD), Some("untrusted"));
    let replay = fixture(include_str!("fixtures/codex.ndjson"));
    assert_eq!(
        write(&provider.start("/review delivery").unwrap())["method"],
        "initialize"
    );
    let init = provider.receive(replay[0].clone());
    let resume = init
        .iter()
        .find_map(|a| match a {
            Action::Write(msg) if msg["method"] == "thread/resume" => Some(msg),
            _ => None,
        })
        .unwrap();
    assert_eq!(resume["params"]["threadId"], CODEX_THREAD);
    assert_eq!(resume["params"]["approvalPolicy"], "untrusted");
    assert!(!resume["params"]["developerInstructions"]
        .as_str()
        .unwrap()
        .is_empty());
    let requirements = provider.receive(replay[1].clone());
    assert_eq!(
        settings(&requirements)["permissionOptions"],
        json!([{"value":"untrusted","label":"Ask for untrusted actions"}])
    );
    assert_eq!(settings(&requirements)["model"], Value::Null);
    let native_config = provider.receive(replay[2].clone());
    assert!(native_config.contains(&Action::Identity(CODEX_THREAD.into())));
    assert!(!native_config.contains(&Action::Delivery));
    assert_eq!(settings(&native_config)["model"], "gpt-6.1-sol");
    assert_eq!(settings(&native_config)["sandbox"], "workspaceWrite");
    assert_eq!(settings(&native_config)["permissionMode"], "untrusted");
    let deliver = provider.receive(replay[3].clone());
    assert_eq!(deliver[1], Action::Delivery);
    assert_eq!(
        write(&deliver)["params"]["input"][1]["path"],
        "/repo/.agents/skills/review/SKILL.md"
    );
    assert!(provider.receive(replay[4].clone()).is_empty());
    assert!(provider.receive(replay[5].clone()).is_empty());
    let first = provider.receive(replay[6].clone());
    assert_eq!(first[0], Action::Accepted);
    assert_eq!(first.len(), 2);
    assert_eq!(item(&first, "answer").0["text"], "Reviewing ");
    assert!(item(&first, "answer").1);

    let approval = provider.receive(replay[7].clone());
    let id = request(&approval)["id"].as_str().unwrap();
    assert_eq!(request(&approval)["allow"], false);
    assert!(provider.answer(id, json!(true)).is_err());
    assert_eq!(
        write(&provider.answer(id, json!(false)).unwrap()),
        &json!({"id":12,"result":{"decision":"decline"}})
    );
    assert!(provider.answer(id, json!(false)).is_err());
    assert!(provider.receive(replay[7].clone()).is_empty());

    let approval = provider.receive(replay[8].clone());
    let id = request(&approval)["id"].as_str().unwrap();
    assert_eq!(
        write(&provider.answer(id, json!(true)).unwrap()),
        &json!({"id":"approve-files","result":{"decision":"accept"}})
    );
    let permission = provider.receive(replay[9].clone());
    let id = request(&permission)["id"].as_str().unwrap();
    assert_eq!(
        write(&provider.answer(id, json!(false)).unwrap())["result"],
        json!({"permissions":{},"scope":"turn"})
    );

    let question = provider.receive(replay[10].clone());
    let id = request(&question)["id"].as_str().unwrap();
    assert_eq!(request(&question)["kind"], "question");
    assert!(provider
        .answer(id, json!({"focus":"Invalid option"}))
        .is_err());
    assert_eq!(
        write(
            &provider
                .answer(id, json!({"focus":"Architecture"}))
                .unwrap()
        ),
        &json!({"id":"requirements-question","result":{"answers":{"focus":{"answers":["Architecture"]}}}})
    );

    for frame in &replay[11..13] {
        assert_eq!(
            item(&provider.receive(frame.clone()), "tool-command").0["state"],
            "Declined"
        );
    }
    let full_text = provider.receive(replay[13].clone());
    assert_eq!(
        item(&full_text, "answer").0["text"],
        "Reviewing the architecture."
    );
    assert!(!item(&full_text, "answer").1);
    assert!(provider.receive(replay[14].clone()).is_empty());
    let spawned = provider.receive(replay[15].clone());
    assert_eq!(
        item(&spawned, r#"subagent:"child-thread""#).0["state"],
        "Running"
    );
    assert!(spawned.iter().any(
        |action| matches!(action, Action::Item {item, ..} if item["taskLabel"] == "/root/review")
    ));
    assert_eq!(
        item(
            &provider.receive(replay[16].clone()),
            r#"subagent:"child-thread""#
        )
        .0["state"],
        "Done"
    );
    assert!(provider.receive(replay[17].clone()).is_empty());
    assert!(provider.settle_deadline().is_some());
    assert_eq!(provider.settle(), vec![Action::Finished { error: None }]);
    assert!(provider.receive(replay[17].clone()).is_empty());
}

#[test]
fn codex_submits_only_the_selected_enabled_skill_path() {
    let path = "/repo/tools/skills/review/SKILL.md";
    let catalog = |enabled| {
        json!({"id":4,"result":{"data":[
            {"cwd":"/other","skills":[{"name":"review","path":path,"enabled":true}]},
            {"cwd":"/repo","skills":[
                {"name":"review","path":"/repo/.agents/skills/review/SKILL.md","enabled":true},
                {"name":"review","path":path,"enabled":enabled}
            ]}
        ]}})
    };
    let replay = fixture(include_str!("fixtures/codex.ndjson"));
    for enabled in [true, false] {
        let mut provider = adapter(ProviderKind::Codex, Some(CODEX_THREAD), Some("untrusted"))
            .with_skills(vec![SkillInput {
                name: "review".into(),
                path: path.into(),
            }]);
        provider.start("/review delivery").unwrap();
        provider.receive(replay[0].clone());
        provider.receive(catalog(enabled));
        let actions = provider.receive(replay[2].clone());
        if enabled {
            assert_eq!(
                write(&actions)["params"]["input"],
                json!([
                    {"type":"text","text":"/review delivery","text_elements":[]},
                    {"type":"skill","name":"review","path":path}
                ])
            );
        } else {
            assert!(!actions.contains(&Action::Delivery));
            assert!(actions.iter().any(|action| matches!(action,
                Action::Finished { error: Some(error) } if error.contains("skill `review` is unavailable")
            )));
        }
    }
}

#[test]
fn codex_rejects_the_wrong_or_busy_thread_and_unconfirmed_overrides_before_delivery() {
    for (thread, mode, message) in [
        (json!({"id":"replacement"}), "untrusted", "different thread"),
        (
            json!({"id":CODEX_THREAD,"status":{"type":"active"}}),
            "untrusted",
            "already running",
        ),
        (json!({"id":CODEX_THREAD}), "on-request", "did not confirm"),
    ] {
        let mut provider = adapter(ProviderKind::Codex, Some(CODEX_THREAD), Some("untrusted"));
        codex_initialized(&mut provider);
        let actions =
            provider.receive(json!({"id":2,"result":{"thread":thread,"approvalPolicy":mode}}));
        assert!(error(&actions).contains(message));
        assert!(!actions.contains(&Action::Delivery));
        assert!(!actions.contains(&Action::Accepted));
    }
}

#[test]
fn codex_rejects_before_acceptance_and_handles_absent_or_unknown_native_fields() {
    let mut provider = adapter(ProviderKind::Codex, None, None);
    codex_initialized(&mut provider);
    assert!(provider
        .receive(json!({"id":6,"error":{"code":-32601,"message":"Method not found"}}))
        .is_empty());
    let opened = provider.receive(json!({"id":2,"result":{"thread":{"id":CODEX_THREAD}}}));
    assert_eq!(settings(&opened)["model"], Value::Null);
    assert_eq!(settings(&opened)["permissionMode"], Value::Null);
    assert_eq!(settings(&opened)["permissionOptions"], json!([]));
    assert!(opened.contains(&Action::Delivery));
    let failed = provider.receive(json!({"id":3,"error":{"code":401,"message":"Not logged in"}}));
    assert!(error(&failed).contains("codex login"));
    assert!(matches!(failed.as_slice(), [Action::Rejected(_)]));
    assert!(!failed.contains(&Action::Accepted));
    assert!(provider
        .receive(json!({"id":3,"result":{"turn":{"id":"unexpected"}}}))
        .is_empty());
}

#[test]
fn codex_interrupts_with_the_accepted_turn_id_even_when_stop_arrives_before_ack() {
    let mut provider = adapter(ProviderKind::Codex, Some(CODEX_THREAD), None);
    codex_initialized(&mut provider);
    provider.receive(json!({"id":2,"result":{"thread":{"id":CODEX_THREAD}}}));
    assert!(provider.interrupt().unwrap().is_empty());
    let accepted = provider
        .receive(json!({"id":3,"result":{"turn":{"id":"turn-to-stop","status":"inProgress"}}}));
    assert!(accepted.contains(&Action::Accepted));
    assert_eq!(
        write(&accepted),
        &json!({"id":5,"method":"turn/interrupt","params":{"threadId":CODEX_THREAD,"turnId":"turn-to-stop"}})
    );
    assert!(provider.receive(json!({"id":5,"result":{}})).is_empty());
    let finished = provider.receive(json!({"method":"turn/completed","params":{"threadId":CODEX_THREAD,"turn":{"id":"turn-to-stop","status":"interrupted"}}}));
    assert_eq!(finished, vec![Action::Interrupted("Turn stopped.".into())]);

    let mut resumed = adapter(ProviderKind::Codex, Some(CODEX_THREAD), None);
    codex_initialized(&mut resumed);
    let confirmed = resumed.receive(json!({"id":2,"result":{"thread":{"id":CODEX_THREAD}}}));
    assert!(confirmed.contains(&Action::Identity(CODEX_THREAD.into())));
    assert_eq!(write(&confirmed)["params"]["threadId"], CODEX_THREAD);
}

#[test]
fn claude_replays_streaming_tools_questions_request_cancellation_and_task_updates() {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), Some("plan"));
    let launch = provider.launch(
        Path::new("/claude"),
        Path::new("/app"),
        Path::new("/db"),
        "chat",
        "run",
    );
    assert!(launch
        .get_args()
        .collect::<Vec<_>>()
        .windows(2)
        .any(|args| args == ["--permission-mode", "plan"]));
    let replay = fixture(include_str!("fixtures/claude.ndjson"));
    let delivery = provider.start("Review the design").unwrap();
    assert_eq!(delivery[0], Action::Delivery);
    assert_eq!(write(&delivery)["message"]["content"], "Review the design");
    assert!(provider.receive(replay[0].clone()).is_empty());
    let initialized = provider.receive(replay[1].clone());
    assert_eq!(settings(&initialized)["permissionMode"], "plan");
    assert_eq!(settings(&initialized)["model"], "claude-sonnet-fixture");
    assert_eq!(
        settings(&initialized)["permissionOptions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(initialized.contains(&Action::Commands(
        json!([{"name":"review"},{"name":"compact"}])
    )));
    assert_eq!(
        initialized.first(),
        Some(&Action::Identity(CLAUDE_SESSION.into()))
    );
    assert_eq!(initialized.last(), Some(&Action::Accepted));
    assert!(item(&provider.receive(replay[2].clone()), "msg_01:0").1);

    let approval = provider.receive(replay[3].clone());
    let id = request(&approval)["id"].as_str().unwrap();
    let answer = provider.answer(id, json!(true)).unwrap();
    assert_eq!(
        write(&answer),
        &json!({"type":"control_response","response":{"subtype":"success","request_id":"request-read","response":{"behavior":"allow","updatedInput":{"file_path":"/repo/README.md"}}}})
    );
    let denial = provider.receive(replay[4].clone());
    let id = request(&denial)["id"].as_str().unwrap();
    let answer = provider.answer(id, json!(false)).unwrap();
    assert_eq!(write(&answer)["response"]["response"]["behavior"], "deny");

    let question = provider.receive(replay[5].clone());
    let id = request(&question)["id"].as_str().unwrap();
    assert_eq!(request(&question)["questions"][0]["multiSelect"], true);
    let answer = provider
        .answer(id, json!({"1":["Architecture","Rollout"]}))
        .unwrap();
    assert_eq!(
        write(&answer)["response"]["response"]["updatedInput"]["answers"],
        json!({"Which sections should I review?":"Architecture, Rollout"})
    );

    for frame in &replay[6..8] {
        assert_eq!(
            item(&provider.receive(frame.clone()), "tool-edit").0["state"],
            "Failed"
        );
    }
    assert_eq!(
        item(&provider.receive(replay[8].clone()), "tool-agent").0["state"],
        "Working"
    );
    assert_eq!(
        item(&provider.receive(replay[9].clone()), "tool-agent").0["state"],
        "Done"
    );
    let cancelled = provider.receive(replay[10].clone());
    let id = request(&cancelled)["id"].as_str().unwrap();
    assert_eq!(
        provider.receive(replay[11].clone()),
        vec![Action::RequestClosed(id.into())]
    );
    assert!(provider.answer(id, json!(true)).is_err());
    assert_eq!(
        provider.receive(replay[12].clone()),
        vec![Action::Finished { error: None }]
    );
}

#[test]
fn claude_sign_in_rejection_clears_its_provisional_identity_without_acceptance() {
    let mut provider = adapter(ProviderKind::Claude, None, None);
    provider.start("Review the design").unwrap();
    let init =
        provider.receive(json!({"type":"system","subtype":"init","session_id":CLAUDE_SESSION}));
    assert_eq!(settings(&init)["permissionMode"], Value::Null);
    assert!(!init.contains(&Action::Accepted));
    assert!(init.contains(&Action::Identity(CLAUDE_SESSION.into())));
    let sign_in = provider.receive(json!({"type":"assistant","is_api_error_message":true,
        "error":"authentication_failed","session_id":CLAUDE_SESSION,"message":{"content":[
            {"type":"text","text":"Not logged in · Please run /login"}]}}));
    assert!(error(&sign_in).contains("claude auth login"));
    assert!(matches!(sign_in.as_slice(), [Action::Rejected(_)]));
    assert!(provider
        .receive(json!({"type":"result","subtype":"error_during_execution","is_error":true}))
        .is_empty());
}

#[test]
fn claude_rejects_identity_mismatch_and_missing_native_confirmation() {
    let mut wrong_id = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    wrong_id.start("Review the design").unwrap();
    let rejection = wrong_id.receive(json!({"type":"system","subtype":"init","session_id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}));
    assert!(error(&rejection).contains("different session"));
    assert!(!rejection.contains(&Action::Accepted));

    let mut wrong_mode = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), Some("plan"));
    wrong_mode.start("Review the design").unwrap();
    let rejection = wrong_mode.receive(json!({"type":"system","subtype":"init","session_id":CLAUDE_SESSION,"permissionMode":"default"}));
    assert_eq!(settings(&rejection)["permissionMode"], "default");
    assert!(error(&rejection).contains("did not confirm"));
    assert!(!rejection.contains(&Action::Accepted));

    let mut missing = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    missing.start("Review the design").unwrap();
    let rejection = missing.receive(json!({"type":"result","subtype":"success","is_error":false}));
    assert!(error(&rejection).contains("did not confirm a session identity"));
}

#[test]
fn claude_waits_for_terminal_result_after_interrupt_and_resumes_the_same_identity() {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), Some("plan"));
    provider.start("Review the design").unwrap();
    let replay = fixture(include_str!("fixtures/claude.ndjson"));
    let started = provider.receive(replay[1].clone());
    assert!(!started.contains(&Action::Accepted));
    let approval = provider.receive(replay[3].clone());
    assert!(approval.contains(&Action::Accepted));
    let id = request(&approval)["id"].as_str().unwrap();
    let actions = provider.interrupt().unwrap();
    assert!(actions.contains(&Action::RequestClosed(id.into())));
    assert_eq!(write(&actions)["request"]["subtype"], "interrupt");
    let request_id = write(&actions)["request_id"].clone();
    assert!(provider.receive(json!({"type":"control_response","response":{"subtype":"success","request_id":request_id}})).is_empty());
    assert_eq!(
        error(&provider.receive(replay[12].clone())),
        "Turn stopped."
    );
    let mut resumed = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    resumed.start("Continue the design").unwrap();
    let identity = resumed.receive(replay[1].clone());
    assert!(identity.contains(&Action::Identity(CLAUDE_SESSION.into())));
    let accepted = resumed.receive(replay[12].clone());
    assert_eq!(accepted.first(), Some(&Action::Accepted));
}

#[test]
fn provider_registry_preserves_native_session_identity_limits_and_lazy_discovery() {
    let mut catalog = catalog();
    for (kind, entry) in ProviderKind::all().zip(catalog.as_array_mut().unwrap()) {
        assert_eq!(entry["available"], crate::workspace::binary(kind).is_ok());
        let models = entry["fallbackModels"].as_array().unwrap();
        if let Some(title_model) = kind.title_model() {
            assert_eq!(entry["titleModel"], title_model);
            assert!(models.iter().any(|model| model["value"] == title_model));
            assert!(models.iter().any(|model| model["supportsEffort"] == true));
        } else {
            assert!(models.is_empty());
            assert!(entry["titleModel"].is_null());
        }
        let object = entry.as_object_mut().unwrap();
        for field in ["available", "fallbackModels", "titleModel"] {
            object.remove(field);
        }
    }
    assert_eq!(
        catalog,
        json!([
            {"id":"codex","label":"Codex","steerMode":"native_in_turn","canDiscoverCommands":true,"canListSessions":true,"canResumeInTerminal":true},
            {"id":"claude","label":"Claude Code","steerMode":"interrupt_and_resume","canDiscoverCommands":true,"canListSessions":true,"canResumeInTerminal":true},
            {"id":"fixture-stream","label":"Fixture Stream","steerMode":"native_in_turn","canDiscoverCommands":false,"canListSessions":false,"canResumeInTerminal":false}
        ])
    );
    assert_eq!(
        ProviderKind::all()
            .map(ProviderKind::as_str)
            .collect::<Vec<_>>(),
        vec!["codex", "claude", "fixture-stream"]
    );
    assert!(ProviderKind::Codex.valid_resume_id(&"a".repeat(256)));
    assert!(!ProviderKind::Codex.valid_resume_id(&"a".repeat(257)));
    assert!(!ProviderKind::Codex.valid_resume_id("session\nid"));
    assert!(ProviderKind::Claude.valid_resume_id(CLAUDE_SESSION));
    assert!(!ProviderKind::Claude.valid_resume_id("12345678-1234-4234-8234-123456789ab-"));
    let avoid_binary = |_| panic!("This operation must not resolve a binary");
    assert!(ProviderKind::try_from("fixture-stream")
        .unwrap()
        .discover_commands(Path::new("/repo"), avoid_binary)
        .is_err());
    let missing_project = ProviderKind::Claude
        .list_sessions(Path::new("/nonexistent-fixture-repo"), None, avoid_binary)
        .unwrap_err();
    assert!(missing_project.to_string().contains("selected folder"));
    assert!(ProviderKind::Codex
        .read_session(Path::new("/repo"), "", None, avoid_binary)
        .is_err());
}

#[test]
fn codex_does_not_hydrate_foreign_or_inherited_child_turns() {
    let mut provider = adapter(ProviderKind::Codex, Some(CODEX_THREAD), None);
    codex_initialized(&mut provider);
    provider.receive(json!({"id":2,"result":{"thread":{"id":CODEX_THREAD}}}));
    provider.receive(json!({"id":3,"result":{"turn":{"id":"parent-turn"}}}));

    let wrong_lineage = json!({"method":"thread/started","params":{"thread":{
        "id":"other","parentThreadId":"other-parent","agentNickname":"Other"
    }}});
    assert!(provider.receive(wrong_lineage).is_empty());
    let nested = json!({"method":"item/started","params":{"threadId":CODEX_THREAD,"turnId":"parent-turn","item":{
        "id":"nested-event","type":"subAgentActivity","kind":"started","agentThreadId":"nested",
        "agentPath":"/root/reviewer/nested"
    }}});
    assert!(provider.receive(nested).is_empty());

    let registered = provider.receive(json!({"method":"thread/started","params":{"thread":{
        "id":"child","parentThreadId":CODEX_THREAD,"agentNickname":"Reviewer"
    }}}));
    let attachment = write(&registered)["id"].clone();
    assert_eq!(write(&registered)["params"]["threadId"], "child");
    let recovered = provider.receive(json!({"id":attachment,"result":{
        "thread":{"id":"child","parentThreadId":CODEX_THREAD},
        "initialTurnsPage":{"data":[
            {"id":"parent-turn","status":"completed","items":[{"type":"agentMessage","id":"private","text":"Inherited parent text"}]},
            {"id":"live-child","status":"inProgress","items":[{"type":"userMessage","id":"prompt","content":[{"type":"text","text":"Review the rollout."}]}]}
        ]}
    }}));
    assert!(!recovered.iter().any(|action| matches!(action, Action::Item {item, ..} if item["text"] == "Inherited parent text")));
    assert!(recovered.iter().any(
        |action| matches!(action, Action::Item {item, ..} if item["task"] == "Review the rollout.")
    ));
    let stale_child = json!({"method":"item/agentMessage/delta","params":{"threadId":"child","turnId":"stale","itemId":"private","delta":"Unrelated"}});
    assert!(provider.receive(stale_child).is_empty());
}

#[test]
fn claude_attributes_early_child_messages_and_only_the_verified_child_request() {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    provider.start("Delegate a review").unwrap();
    provider.receive(json!({"type":"system","subtype":"init","session_id":CLAUDE_SESSION}));
    let start = provider.receive(json!({"type":"system","subtype":"task_started",
        "session_id":CLAUDE_SESSION,"task_id":"agent-1","tool_use_id":"delegation","subagent_type":"reviewer"
    }));
    assert!(start.is_empty());
    let early = provider.receive(
        json!({"type":"assistant","session_id":CLAUDE_SESSION,"parent_tool_use_id":"delegation",
            "message":{"id":"child-message","content":[{"type":"text","text":"Child response"}]}
        }),
    );
    assert!(early.is_empty());
    let registered = provider.receive(json!({"type":"assistant","session_id":CLAUDE_SESSION,"parent_tool_use_id":null,
        "message":{"id":"parent-message","content":[{"type":"tool_use","id":"delegation","name":"Agent",
            "input":{"name":"Reviewer","description":"Review retries","prompt":"Check the retry design"}
        }]}}));
    let child_id = r#"subagent:"delegation""#;
    assert!(registered.iter().any(|action| matches!(action, Action::Item {item, ..} if item["id"] == child_id && item["state"] == "Running")));
    assert!(registered.iter().any(|action| matches!(action, Action::Item {item, ..} if item["childId"] == child_id && item["text"] == "Child response")));

    let approval = provider.receive(json!({"type":"control_request","request_id":"accept-read","request":{
        "subtype":"can_use_tool","agent_id":"agent-1","tool_name":"Read","tool_use_id":"read","input":{"file_path":"/repo/README.md"}
    }}));
    assert_eq!(request(&approval)["childId"], child_id);
    let request_id = request(&approval)["id"].as_str().unwrap();
    let answer = provider.answer(request_id, json!(true)).unwrap();
    assert_eq!(write(&answer)["response"]["request_id"], "accept-read");
    assert!(provider.answer(request_id, json!(true)).is_err());

    let event = |status| {
        json!({"type":"system","session_id":CLAUDE_SESSION,"subtype":"task_updated",
            "task_id":"agent-1","patch":{"status":status}
        })
    };
    let done = provider.receive(event("completed"));
    assert_eq!(item(&done, child_id).0["state"], "Done");
    assert!(provider.receive(event("running")).is_empty());
    provider.receive(json!({"type":"assistant","session_id":CLAUDE_SESSION,
        "message":{"id":"followup","content":[{"type":"tool_use","id":"send","name":"SendMessage","input":{"to":"agent-1","message":"Continue the review"}}]}
    }));
    let resumed = provider.receive(json!({"type":"user","session_id":CLAUDE_SESSION,
        "message":{"content":[{"type":"tool_result","tool_use_id":"send","content":"Resumed"}]},
        "tool_use_result":{"success":true,"resumedAgentId":"agent-1"}
    }));
    assert_eq!(item(&resumed, child_id).0["state"], "Running");

    provider.receive(json!({"type":"assistant","session_id":CLAUDE_SESSION,
        "message":{"id":"new","content":[{"type":"tool_use","id":"new-tool","name":"Agent","input":{"name":"Second reviewer"}}]}
    }));
    let active_without_status = provider.receive(json!({"type":"assistant","session_id":CLAUDE_SESSION,
        "parent_tool_use_id":"new-tool","message":{"id":"answer","content":[{"type":"text","text":"Starting the second review."}]}
    }));
    assert_eq!(
        item(&active_without_status, r#"subagent:"new-tool""#).0["state"],
        "Running"
    );
}

#[test]
fn codex_replays_scoped_command_output_and_public_summaries() -> anyhow::Result<()> {
    let mut provider = adapter(ProviderKind::Codex, Some(CODEX_THREAD), None);
    codex_initialized(&mut provider);
    provider.receive(json!({"id":2,"result":{"thread":{"id":CODEX_THREAD}}}));
    provider.receive(json!({"id":3,"result":{"turn":{"id":"parent-turn"}}}));

    let events = fixture(include_str!("fixtures/codex-output.ndjson"));
    let mut duplicate = events[1].clone();
    duplicate["params"]["item"]["aggregatedOutput"] = json!("stale");
    duplicate["params"]["item"]["commandActions"] =
        json!([{"type":"read","path":"src/main.rs","name":"main.rs","command":"cat src/main.rs"}]);
    let mut refined = Vec::new();
    let actions: Vec<_> = events
        .into_iter()
        .enumerate()
        .map(|(index, event)| {
            let actions = provider.receive(event);
            if index == 4 {
                refined = provider.receive(duplicate.clone());
                assert!(provider.receive(duplicate.clone()).is_empty());
            }
            actions
        })
        .collect();
    let child = "subagent:\"child\":entry:\"shell\"";
    assert_eq!(
        item(&actions[1], "shell").0["activityLabel"],
        json!({"verb":"Running","target":"cat src/main.rs"})
    );
    let (item_update, append) = item(&refined, "shell");
    assert!(!append);
    assert_eq!(
        item_update["activityLabel"],
        json!({"verb":"Reading","target":"src/main.rs"})
    );
    assert!(item_update.get("output").is_none());
    assert_eq!(
        item(&actions[2], child).0["activityLabel"],
        json!({"verb":"Running","target":"printf child"})
    );
    for (at, id, expected) in [(3, "shell", "parent\n"), (4, child, "child\n")] {
        let (delta, append) = item(&actions[at], id);
        assert!(append);
        assert_eq!(delta["kind"], "activity");
        assert_eq!(delta["output"], expected);
    }
    assert_eq!(item(&actions[4], child).0["childId"], "subagent:\"child\"");

    let (summary, append) = item(&actions[5], "progress:reason:0");
    assert!(append);
    assert_eq!(summary["kind"], "progress");
    assert_eq!(summary["output"], "Checking build output.");
    assert!(actions[6].is_empty());
    let (summary, append) = item(&actions[7], "progress:reason:0");
    assert!(!append);
    assert_eq!(summary["output"], "Checked build output.");
    assert_eq!(summary["kind"], "progress");

    let (parent, append) = item(&actions[8], "shell");
    assert!(!append);
    assert_eq!(parent["state"], "Done");
    assert_eq!(parent["output"], "authoritative parent\n");
    let (child, append) = item(&actions[9], child);
    assert!(!append);
    assert_eq!(child["state"], "Declined");
    assert_eq!(child["output"], "");
    assert!(actions[10..].iter().all(Vec::is_empty));

    let output = format!("{}end", "🌿".repeat(crate::chat_updates::OUTPUT_LIMIT));
    let completed = provider.receive(json!({"method":"item/completed","params":{
        "threadId":CODEX_THREAD,"turnId":"parent-turn","item":{
            "id":"large","type":"commandExecution","status":"failed","aggregatedOutput":output
        }
    }}));
    let (large, _) = item(&completed, "large");
    let tail = large["output"].as_str().unwrap();
    assert!(tail.ends_with("end"));
    assert_eq!(
        tail.encode_utf16().count(),
        crate::chat_updates::OUTPUT_LIMIT - 1
    );
    assert_eq!(large["outputTruncated"], true);

    let refined_label = item_update["activityLabel"].clone();
    let mut actions = actions;
    actions.insert(5, refined);
    let saved = replay_items_into_store(&actions)?;
    let shell = saved_item(&saved, "shell");
    assert_eq!(shell["activityLabel"], refined_label);
    assert_eq!(shell["output"], "authoritative parent\n");
    assert_eq!(shell["detail"], "cat src/main.rs");
    let child = saved_item(&saved, "subagent:\"child\":entry:\"shell\"");
    assert_eq!(child["childId"], "subagent:\"child\"");
    assert_eq!(
        child["activityLabel"],
        json!({"verb":"Running","target":"printf child"})
    );
    assert_eq!(child["output"], "");
    Ok(())
}

#[test]
fn claude_replays_streamed_tool_input_and_authoritative_tool_results() -> anyhow::Result<()> {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    provider.start("Run the fixture").unwrap();
    provider.receive(json!({"type":"system","subtype":"init","session_id":CLAUDE_SESSION}));
    let events = fixture(include_str!("fixtures/claude-output.ndjson"));
    let actions: Vec<_> = events
        .clone()
        .into_iter()
        .map(|event| provider.receive(event))
        .collect();

    assert_eq!(item(&actions[1], "tool").0["title"], "Bash");
    assert_eq!(item(&actions[1], "tool").0["state"], "Working");
    assert_eq!(
        item(&actions[1], "tool").0["activityLabel"],
        json!({"verb":"Running","target":""})
    );
    let (delta, append) = item(&actions[2], "tool");
    assert!(append);
    assert_eq!(delta["output"], "{\"command\":\"printf");
    assert!(actions[4].is_empty());
    let (refined, append) = item(&actions[5], "tool");
    assert!(!append);
    assert_eq!(
        refined["activityLabel"],
        json!({"verb":"Running","target":"printf hello"})
    );
    assert!(refined.get("output").is_none());
    assert!(actions[6].is_empty());
    let (input, append) = item(&actions[7], "tool");
    assert!(!append);
    assert!(input["detail"].as_str().unwrap().contains("printf hello"));
    assert_eq!(input["output"], "");
    let (result, append) = item(&actions[8], "tool");
    assert!(!append);
    assert_eq!(result["state"], "Failed");
    assert_eq!(result["output"], "Command failed.\nExit code 1");
    let (summary, append) = item(&actions[9], "progress:8aebfa9f-5c03-41f3-b095-0cdb43ab74ce");
    assert!(!append);
    assert_eq!(summary["kind"], "progress");
    assert_eq!(summary["output"], "Checked the command result.");
    assert!(provider.receive(events[7].clone()).is_empty());

    let saved = replay_items_into_store(&actions)?;
    let tool = saved_item(&saved, "tool");
    assert_eq!(tool["activityLabel"], refined["activityLabel"]);
    assert_eq!(tool["title"], "Bash");
    assert_eq!(tool["detail"], input["detail"]);
    assert_eq!(tool["state"], "Failed");
    assert_eq!(tool["output"], "Command failed.\nExit code 1");
    Ok(())
}

#[test]
fn codex_activity_labels_use_structured_targets_and_keep_details() {
    let (mut provider, replay) = codex_before_acceptance();
    provider.receive(replay[6].clone());
    let long_command = format!("echo {}\nsecret second line", "🌿".repeat(100));
    for (entry, verb, target) in [
        (
            json!({"type":"commandExecution","command":"rg pending src","commandActions":[
                {"type":"search","command":"rg pending src","query":"pending","path":"src"}]}),
            "Searching",
            "pending",
        ),
        (
            json!({"type":"commandExecution","command":"ls src","commandActions":[
                {"type":"listFiles","command":"ls src","path":"src"}]}),
            "Listing",
            "src",
        ),
        (
            json!({"type":"fileChange","changes":[{"path":"src/main.rs","diff":"+private patch"}]}),
            "Editing",
            "src/main.rs",
        ),
        (
            json!({"type":"mcpToolCall","server":"workspace_artifacts","tool":"list_documents",
                "arguments":{"prompt":"private text"}}),
            "Calling",
            "list_documents",
        ),
        (
            json!({"type":"dynamicToolCall","tool":"get_status","arguments":{"query":"internal"}}),
            "Calling",
            "get_status",
        ),
        (
            json!({"type":"webSearch","action":{"type":"openPage","url":"https://example.com"}}),
            "Opening",
            "https://example.com",
        ),
        (
            json!({"type":"imageGeneration","revisedPrompt":"private prompt"}),
            "Generating",
            "image",
        ),
        (
            json!({"type":"commandExecution","aggregatedOutput":"Contents of src/main.rs"}),
            "Running",
            "",
        ),
        (
            json!({"type":"commandExecution","command":long_command}),
            "Running",
            &format!("echo {}…", "🌿".repeat(75)),
        ),
    ]
    .into_iter()
    .enumerate()
    .map(|(index, (mut entry, verb, target))| {
        entry["id"] = json!(format!("activity-{index}"));
        (entry, verb, target)
    }) {
        let actions = provider.receive(json!({"method":"item/completed","params":{
            "threadId": CODEX_THREAD, "turnId":"fixture-turn","item":entry
        }}));
        let (stored, _) = item(&actions, entry["id"].as_str().unwrap());
        assert_eq!(
            stored["activityLabel"],
            json!({"verb":verb,"target":target})
        );
        if entry["command"] == long_command {
            assert_eq!(stored["detail"], long_command);
        }
    }
}

#[test]
fn claude_activity_labels_follow_child_tool_use_and_interruption() -> anyhow::Result<()> {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    provider.start("Run the fixture").unwrap();
    provider.receive(json!({"type":"system","subtype":"init","session_id":CLAUDE_SESSION}));
    let parent = provider.receive(json!({"type":"assistant","session_id":CLAUDE_SESSION,
        "message":{"id":"parent","content":[{"type":"tool_use","id":"delegate","name":"Agent",
            "input":{"name":"Reviewer","prompt":"Private task prompt"}}]}}));
    let child = provider.receive(json!({"type":"assistant","session_id":CLAUDE_SESSION,
        "parent_tool_use_id":"delegate","message":{"id":"child","content":[
            {"type":"tool_use","id":"read","name":"Read","input":{"file_path":"src/main.rs"}},
            {"type":"tool_use","id":"grep","name":"Grep","input":{"pattern":"pending","path":"src"}},
            {"type":"tool_use","id":"edit","name":"Edit","input":{"file_path":"src/main.rs","new_string":"private edit"}},
            {"type":"tool_use","id":"mcp","name":"mcp__docs__list","input":{"prompt":"private query"}}
        ]}}));
    let result = provider.receive(json!({"type":"user","session_id":CLAUDE_SESSION,
    "parent_tool_use_id":"delegate","message":{"content":[
        {"type":"tool_result","tool_use_id":"read","content":"One file read"}
    ]}}));
    let stopped = provider.interrupt().unwrap();
    let saved = replay_items_into_store(&[parent, child, result, stopped])?;
    let child_id = r#"subagent:"delegate""#;
    for (id, verb, target, state) in [
        ("read", "Reading", "src/main.rs", "Done"),
        ("grep", "Searching", "pending", "Interrupted"),
        ("edit", "Editing", "src/main.rs", "Interrupted"),
        ("mcp", "Calling", "mcp__docs__list", "Interrupted"),
    ] {
        let activity = saved_item(&saved, &format!(r#"{child_id}:entry:"{id}""#));
        assert_eq!(
            activity["activityLabel"],
            json!({"verb":verb,"target":target})
        );
        assert_eq!(activity["childId"], child_id);
        assert_eq!(activity["state"], state);
    }
    assert_eq!(
        saved_item(&saved, "delegate")["activityLabel"],
        json!({"verb":"Starting","target":"Reviewer"})
    );
    Ok(())
}

fn steer_input(id: &str) -> SteerInput {
    SteerInput {
        id: id.into(),
        prompt: "Check the second attachment".into(),
        images: Vec::new(),
        skills: Vec::new(),
    }
}

fn codex_before_acceptance() -> (Provider, Vec<Value>) {
    let mut provider = adapter(ProviderKind::Codex, Some(CODEX_THREAD), Some("untrusted"));
    let replay = fixture(include_str!("fixtures/codex.ndjson"));
    codex_initialized(&mut provider);
    for message in &replay[1..4] {
        provider.receive(message.clone());
    }
    (provider, replay)
}

#[test]
fn codex_steers_the_confirmed_turn_with_rich_input_and_ignores_the_echo() {
    let (mut provider, replay) = codex_before_acceptance();
    provider.receive(replay[6].clone());
    let mut steer = steer_input("follow-up");
    steer.prompt = "/review the second attachment".into();
    steer.skills = vec![SkillInput {
        name: "review".into(),
        path: "/missing/SKILL.md".into(),
    }];
    assert!(provider.steer(steer).err().unwrap().contains("unavailable"));

    let mut steer = steer_input("follow-up");
    steer.prompt = "/review the second attachment".into();
    steer.skills = vec![SkillInput {
        name: "review".into(),
        path: "/repo/.agents/skills/review/SKILL.md".into(),
    }];
    steer.images = vec![crate::session_images::Image {
        mime: "image/png".into(),
        base64: "aW1hZ2U=".into(),
    }];
    let actions = provider.steer(steer).unwrap();
    let message = write(&actions);
    let id = message["id"].as_str().expect("string RPC id");
    assert_eq!(
        message,
        &json!({"id":id,"method":"turn/steer","params":{
            "threadId": CODEX_THREAD, "expectedTurnId": "fixture-turn",
            "clientUserMessageId":"follow-up",
            "input":[
                {"type":"text","text":"/review the second attachment","text_elements":[]},
                {"type":"skill","name":"review","path":"/repo/.agents/skills/review/SKILL.md"},
                {"type":"image","url":"data:image/png;base64,aW1hZ2U="}
            ]
        }})
    );
    assert!(provider.steer(steer_input("while-pending")).is_err());
    assert!(provider
        .receive(json!({"id":"unrelated","result":{"turnId":"fixture-turn"}}))
        .is_empty());
    assert!(provider.receive(json!({"method":"item/completed","params":{
        "threadId": CODEX_THREAD, "turnId":"fixture-turn",
        "item":{"id":"provider-user-item","type":"userMessage","content":message["params"]["input"]}
    }})).is_empty());
    assert_eq!(
        provider.receive(json!({"id":id,"result":{"turnId":"fixture-turn"}})),
        [Action::SteerAccepted {
            id: "follow-up".into()
        }]
    );
    assert!(provider
        .receive(json!({"id":id,"result":{"turnId":"fixture-turn"}}))
        .is_empty());

    let mut steer = steer_input("manual");
    steer.prompt = "/review the second attachment".into();
    let next = provider.steer(steer).unwrap();
    assert_ne!(write(&next)["id"], id);
    assert_eq!(
        write(&next)["params"]["input"][1],
        message["params"]["input"][1]
    );
}

#[test]
fn codex_only_retries_steer_rejections_from_a_turn_race() {
    let (mut provider, replay) = codex_before_acceptance();
    provider.receive(replay[6].clone());
    for (reason, retry_as_next_turn) in [
        (
            "expected active turn id `fixture-turn` but found `new-turn`",
            true,
        ),
        ("no active turn to steer", true),
        ("cannot steer a review turn", false),
        ("cannot steer a compact turn", false),
        ("expectedTurnId must not be empty", false),
    ] {
        let actions = provider.steer(steer_input("follow-up")).unwrap();
        let response = json!({"id":write(&actions)["id"],"error":{"code":-32600,"message":reason}});
        assert_eq!(
            provider.receive(response),
            [Action::SteerRejected {
                id: "follow-up".into(),
                reason: reason.into(),
                retry_as_next_turn,
            }]
        );
    }
    let actions = provider.steer(steer_input("follow-up")).unwrap();
    assert_eq!(
        provider.receive(json!({"id":write(&actions)["id"],"result":{}})),
        [Action::SteerRejected {
            id: "follow-up".into(),
            reason: "Codex did not confirm the steer.".into(),
            retry_as_next_turn: false,
        }]
    );
}

#[test]
fn steer_requires_acceptance_and_waits_for_input_and_stops() {
    let (mut provider, replay) = codex_before_acceptance();
    assert!(provider.steer(steer_input("early")).is_err());
    provider.receive(replay[6].clone());
    provider.receive(replay[7].clone());
    assert_eq!(
        provider.steer(steer_input("needs-approval")).unwrap_err(),
        "Answer the pending request before steering."
    );
    provider.interrupt().unwrap();
    assert_eq!(
        provider.steer(steer_input("stopping")).unwrap_err(),
        "This turn is stopping."
    );

    let (mut provider, replay) = codex_before_acceptance();
    provider.receive(replay[6].clone());
    provider.receive(json!({"method":"turn/completed","params":{
        "threadId":CODEX_THREAD,"turn":{"id":"fixture-turn","status":"completed"}
    }}));
    assert!(provider.steer(steer_input("late")).is_err());
}

// Claude graceful interrupt hardening.

#[test]
fn claude_interrupt_preserves_streamed_text_and_tool_results_until_terminal_result() {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), Some("plan"));
    let replay = fixture(include_str!("fixtures/claude.ndjson"));
    provider.start("Review the design").unwrap();
    let initialized = provider.receive(replay[1].clone());
    assert!(initialized.contains(&Action::Identity(CLAUDE_SESSION.into())));
    assert!(provider
        .receive(replay[0].clone())
        .contains(&Action::Accepted));
    let mut tool = replay[7].clone();
    tool["message"]["content"] = json!([
        {"type":"tool_use","id":"tool-edit","name":"Edit","input":{"file_path":"/repo/README.md"}}
    ]);
    assert_eq!(
        item(&provider.receive(tool), "tool-edit").0["state"],
        "Working"
    );

    let stopped = provider.interrupt().unwrap();
    let id = &write(&stopped)["request_id"];
    assert!(provider
        .receive(
            json!({"type":"control_response","response":{"subtype":"success","request_id":id}})
        )
        .is_empty());
    let partial = provider.receive(replay[2].clone());
    let (entry, append) = item(&partial, "msg_01:0");
    assert_eq!(entry["text"], "Reviewing ");
    assert!(append);

    let tool = provider.receive(replay[6].clone());
    assert_eq!(item(&tool, "tool-edit").0["state"], "Failed");
    assert!(provider
        .receive(json!({
            "type":"assistant","is_api_error_message":true,"error":"aborted",
            "message":{"id":"abort","content":[{"type":"text","text":"Request aborted"}]}
        }))
        .is_empty());
    let result = provider.receive(json!({
        "type":"result","subtype":"error_during_execution","is_error":true,
        "session_id":CLAUDE_SESSION,"errors":["Request aborted"]
    }));
    assert_eq!(
        result,
        vec![Action::Finished {
            error: Some("Turn stopped.".into())
        }]
    );
    assert_eq!(provider.context.identity.as_deref(), Some(CLAUDE_SESSION));
}

#[test]
fn claude_interrupt_immediately_answers_late_controls_without_opening_requests() {
    let replay = fixture(include_str!("fixtures/claude.ndjson"));
    for identified in [false, true] {
        let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
        provider.start("Review the design").unwrap();
        if identified {
            provider.receive(replay[1].clone());
            let opened = provider.receive(replay[5].clone());
            let id = request(&opened)["id"].as_str().unwrap();
            let stop = provider.interrupt().unwrap();
            assert!(stop.contains(&Action::RequestClosed(id.into())));
            assert!(provider.answer(id, json!({})).is_err());
        } else {
            provider.interrupt().unwrap();
        }

        let approval = provider.receive(replay[3].clone());
        assert_eq!(
            approval,
            vec![Action::Write(json!({
                "type":"control_response","response":{"subtype":"success","request_id":"request-read",
                    "response":{"behavior":"deny","message":"Turn stopped."}}
            }))]
        );
        for (control, id) in [
            (replay[5].clone(), "request-question"),
            (
                json!({"type":"control_request","request_id":"other","request":{"subtype":"other"}}),
                "other",
            ),
        ] {
            assert_eq!(
                provider.receive(control),
                vec![Action::Write(json!({
                    "type":"control_response","response":{"subtype":"error","request_id":id,"error":"Turn stopped."}
                }))]
            );
        }
        assert!(provider.context.requests.is_empty());
        assert_eq!(
            error(&provider.receive(replay[12].clone())),
            "Turn stopped."
        );
    }
}

#[test]
fn claude_interrupt_closes_active_and_late_child_subagents_and_their_tools() {
    let replay = fixture(include_str!("fixtures/claude.ndjson"));
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    provider.start("Delegate a review").unwrap();
    provider.receive(replay[1].clone());
    for (id, name) in [("done", "Agent"), ("active", "Task"), ("paused", "Agent")] {
        provider.receive(json!({
            "type":"assistant","message":{"id":id,"content":[{"type":"tool_use","id":id,"name":name,"input":{}}]}
        }));
        provider.receive(
            json!({"type":"system","subtype":"task_started","task_id":id,"tool_use_id":id}),
        );
    }
    let status = |id, state| json!({"type":"system","subtype":"task_updated","task_id":id,"patch":{"status":state}});
    provider.receive(status("done", "completed"));
    provider.receive(status("paused", "paused"));
    let child_tool = |tool: &str| {
        json!({
            "type":"assistant","parent_tool_use_id":"active",
            "message":{"id":tool,"content":[{"type":"tool_use","id":tool,"name":"Read","input":{}}]}
        })
    };
    provider.receive(child_tool("read"));
    provider.receive(child_tool("completed-read"));
    provider.receive(json!({
        "type":"user","parent_tool_use_id":"active",
        "message":{"content":[{"type":"tool_result","tool_use_id":"completed-read","content":"Read complete"}]}
    }));

    let stopped = provider.interrupt().unwrap();
    for id in [
        r#"subagent:"active""#,
        r#"subagent:"paused""#,
        r#"subagent:"active":entry:"read""#,
    ] {
        assert_eq!(item(&stopped, id).0["state"], "Interrupted");
    }
    assert_eq!(stopped.len(), 4); // One interrupt write and three changed items.
    assert!(provider.receive(status("active", "running")).is_empty());
    let late_tool = provider.receive(child_tool("late-read"));
    assert_eq!(
        late_tool.last(),
        Some(&Action::Item {
            item: json!({"id":r#"subagent:"active":entry:"late-read""#,"kind":"activity",
            "state":"Interrupted","childId":r#"subagent:"active""#}),
            append: false,
        })
    );

    let late_agent = provider.receive(json!({
        "type":"assistant","message":{"id":"late","content":[{"type":"tool_use","id":"late","name":"Agent","input":{}}]}
    }));
    assert!(late_agent
        .iter()
        .any(|action| matches!(action, Action::Item {item,..}
        if item["id"] == r#"subagent:"late""# && item["state"] == "Interrupted")));
    assert_eq!(
        provider.receive(replay[12].clone()).last(),
        Some(&Action::Finished {
            error: Some("Turn stopped.".into())
        })
    );
}

#[test]
fn claude_preview_fixture_routes_opaque_receipts_to_the_completed_tool() {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    provider.start("Preview the design").unwrap();
    provider.receive(fixture(include_str!("fixtures/claude.ndjson"))[1].clone());
    provider.receive(json!({
        "type":"assistant","session_id":CLAUDE_SESSION,"message":{"id":"preview-message","content":[
            {"type":"tool_use","id":"toolu_a","name":"mcp__workspace_artifacts__preview_diagram","input":{}},
            {"type":"tool_use","id":"toolu_b","name":"mcp__workspace_artifacts__preview_diagram","input":{}},
            {"type":"tool_use","id":"other","name":"Read","input":{}}
        ]}
    }));
    for (id, token) in [
        ("toolu_b", "b".repeat(32)),
        ("toolu_a", "a".repeat(32)),
        ("other", "a".repeat(32)),
    ] {
        let report = json!({"diagramId":id,"image":{},"_workspacePreviewReceipt":token});
        let actions = provider.receive(json!({
            "type":"user","session_id":CLAUDE_SESSION,"message":{"content":[
                {"type":"tool_result","tool_use_id":id,"content":[{"type":"text","text":report.to_string()}]}
            ]}
        }));
        let output = actions.iter().find_map(|action| match action {
            Action::Output {
                item_id,
                output: crate::output_images::Output::Preview(completion),
            } => Some((item_id, completion)),
            _ => None,
        });
        if id == "other" {
            assert!(output.is_none());
            assert_eq!(item(&actions, id).0["output"], report.to_string());
        } else {
            assert!(item(&actions, id).0.get("output").is_none());
            let (item, completion) = output.expect("preview output action");
            assert_eq!(item, id);
            assert!(completion.call_id.is_none());
            assert_eq!(completion.receipt.as_deref(), Some(token.as_str()));
            assert!(!completion
                .fallback_report
                .as_ref()
                .unwrap()
                .contains(&token));
        }
    }
}

#[path = "image_outputs.rs"]
mod image_outputs;

#[path = "native_settings.rs"]
mod native_settings;

#[test]
fn claude_capture_path_survives_streamed_and_complete_tool_errors() -> anyhow::Result<()> {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    provider.start("Cite the handler").unwrap();
    provider.receive(json!({"type":"system","subtype":"init","session_id":CLAUDE_SESSION}));
    let name = "mcp__workspace_artifacts__capture_code_evidence";
    let events = [
        json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"stream","model":"fixture"}}}),
        json!({"type":"stream_event","event":{"type":"content_block_start","index":0,
            "content_block":{"type":"tool_use","id":"streamed","name":name,"input":{}}}}),
        json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,
            "delta":{"type":"input_json_delta","partial_json":"{\"path\":\"src/delivery.js\"}"}}}),
        json!({"type":"stream_event","event":{"type":"content_block_stop","index":0}}),
        json!({"type":"assistant","message":{"id":"next","content":[
            {"type":"tool_use","id":"complete","name":name,"input":{"path":"notes.md"}},
            {"type":"tool_use","id":"other","name":"mcp__other__capture_code_evidence","input":{"path":"private.md"}}
        ]}}),
        json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"streamed","is_error":true,"content":"Declined"},
            {"type":"tool_result","tool_use_id":"complete","is_error":true,"content":"Out of scope"}
        ]}}),
    ];
    let saved = replay_items_into_store(&events.map(|event| provider.receive(event)))?;
    assert_eq!(
        saved_item(&saved, "streamed")["capturePath"],
        "src/delivery.js"
    );
    assert_eq!(saved_item(&saved, "streamed")["output"], "Declined");
    assert_eq!(saved_item(&saved, "complete")["capturePath"], "notes.md");
    assert_eq!(saved_item(&saved, "complete")["state"], "Failed");
    assert!(saved_item(&saved, "other").get("capturePath").is_none());
    Ok(())
}
