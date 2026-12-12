use super::*;
use crate::{
    session_store::{self, FolderBinding, Intent, Submission},
    workspace::{self, Shared},
};
use anyhow::{anyhow, Result};
use std::{fs, os::unix::fs::PermissionsExt};

#[test]
fn native_sentinels_are_omitted_by_both_launch_protocols() {
    for value in [Value::Null, json!(""), json!("  AuTo "), json!("DEFAULT")] {
        let options = json!({"model":value,"effort":value});
        let claude =
            Provider::new(ProviderKind::Claude, "/repo".into(), None, options.clone()).unwrap();
        let cmd = claude.launch(
            "/claude".as_ref(),
            "/app".as_ref(),
            "/db".as_ref(),
            "s",
            "r",
        );
        assert!(!cmd
            .get_args()
            .any(|arg| arg == "--model" || arg == "--effort"));

        let mut codex = Provider::new(ProviderKind::Codex, "/repo".into(), None, options).unwrap();
        let (thread, turn, _) = codex_protocol(&mut codex);
        assert!(thread["params"].get("model").is_none());
        assert!(turn["params"].get("effort").is_none());
    }
}

#[test]
fn explicit_model_and_effort_reach_claude_and_codex() {
    let claude = Provider::new(
        ProviderKind::Claude,
        "/repo".into(),
        None,
        json!({"model":"sonnet","effort":"high"}),
    )
    .unwrap();
    let cmd = claude.launch(
        "/claude".as_ref(),
        "/app".as_ref(),
        "/db".as_ref(),
        "s",
        "r",
    );
    let args = cmd.get_args().collect::<Vec<_>>();
    assert!(args
        .windows(2)
        .any(|args| args[0] == "--model" && args[1] == "sonnet"));
    assert!(args
        .windows(2)
        .any(|args| args[0] == "--effort" && args[1] == "high"));

    for resume in [None, Some(CODEX_THREAD.into())] {
        let mut codex = Provider::new(
            ProviderKind::Codex,
            "/repo".into(),
            resume.clone(),
            json!({"model":"gpt-5.4","effort":"xhigh"}),
        )
        .unwrap();
        let (thread, turn, accepted) = codex_protocol(&mut codex);
        assert_eq!(
            thread["method"],
            if resume.is_some() {
                "thread/resume"
            } else {
                "thread/start"
            }
        );
        assert_eq!(thread["params"]["model"], "gpt-5.4");
        assert!(thread["params"].get("effort").is_none());
        assert_eq!(turn["params"]["effort"], "xhigh");
        assert_eq!(settings(&accepted)["effort"], "xhigh");
    }
    assert!(Provider::new(
        ProviderKind::Claude,
        "/repo".into(),
        None,
        json!({"effort":"extreme"})
    )
    .is_err());
}

fn codex_protocol(provider: &mut Provider) -> (Value, Value, Vec<Action>) {
    provider.start("Hello").unwrap();
    let thread = provider
        .receive(json!({"id":1,"result":{}}))
        .into_iter()
        .find_map(|action| match action {
            Action::Write(message)
                if matches!(
                    message["method"].as_str(),
                    Some("thread/start" | "thread/resume")
                ) =>
            {
                Some(message)
            }
            _ => None,
        })
        .unwrap();
    let delivery = provider.receive(json!({"id":2,"result":{"thread":{"id":CODEX_THREAD}}}));
    let accepted = provider.receive(json!({"id":3,"result":{"turn":{"id":"turn"}}}));
    assert!(accepted.contains(&Action::Accepted));
    (thread, write(&delivery).clone(), accepted)
}

#[test]
fn codex_limits_model_retry_to_confirmed_rejections() {
    for (detail, rejected) in [
        (
            "The 'codex-native' model is not supported when using Codex with a ChatGPT account.",
            true,
        ),
        ("The model is unavailable for this account.", true),
        ("The selected effort is not supported by this model.", false),
        ("The model connection timed out.", false),
        ("Unsupported model parameter: effort.", false),
        ("The model is unavailable. Try again later.", false),
        (
            "The thread does not exist or you do not have access to it.",
            false,
        ),
    ] {
        let mut provider = adapter(ProviderKind::Codex, None, None);
        codex_protocol(&mut provider);
        let params = json!({"threadId":CODEX_THREAD,"turnId":"turn","error":{"message":detail},"willRetry":true});
        let retrying = provider.receive(json!({"method":"error","params":params}));
        assert!(retrying.is_empty());
        let failed = provider.receive(json!({"method":"turn/completed","params":{
            "threadId":CODEX_THREAD,"turn":{"id":"turn","status":"failed","error":{"message":detail}}
        }}));
        assert_eq!(
            matches!(failed.as_slice(), [Action::ModelRejected { .. }]),
            rejected
        );
        assert!(provider
            .receive(json!({"method":"error","params":params}))
            .is_empty());
    }
}

fn native_fixture(folder: &Path, kind: ProviderKind) -> Result<PathBuf> {
    let binary = folder.join(kind.as_str());
    fs::write(
        &binary,
        include_str!("../../../../tests/fixtures/native-settings.cjs"),
    )?;
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700))?;
    Ok(binary)
}

#[test]
fn fixture_discovers_native_defaults_and_effort_and_generates_private_titles() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path();
    for kind in [ProviderKind::Claude, ProviderKind::Codex] {
        let binary = native_fixture(path, kind)?;
        let discovery = kind.discover_settings(path, |_| Ok(binary.clone()))?;
        let options = discovery["modelOptions"].as_array().unwrap();
        assert!(options
            .iter()
            .all(|item| !is_native_default_model(item["value"].as_str().unwrap())));
        let first = &options[0];
        assert_eq!(first["supportedEffortLevels"], json!(["low", "high"]));
        assert_eq!(first["supportsEffort"], true);
        if kind == ProviderKind::Claude {
            assert_eq!(discovery["defaultModelLabel"], "Automatic Claude");
            assert_eq!(discovery["defaultModel"], "claude-native");
            assert_eq!(first["resolvedModel"], "claude-resolved");
            assert_eq!(first["defaultEffort"], "high");
            assert_eq!(first["description"], "Fixture Claude model");
        } else {
            assert_eq!(discovery["defaultModel"], "codex-native");
            assert_eq!(first["value"], "codex-selected");
            assert!(discovery["defaultEffort"].is_null());
            assert_eq!(first["isDefault"], true);
            assert_eq!(first["defaultEffort"], "low");
            assert_eq!(first["description"], "Fixture model");
            assert!(options.iter().any(|item| item["value"] == "codex-extra"));
            assert!(!options.iter().any(|item| item["value"] == "codex-hidden"));
        }
        assert_eq!(
            title_gen::generate(kind, &binary, path, &discovery, &"é".repeat(1300)).as_deref(),
            Some("Plan the delivery service")
        );
    }
    assert_eq!(
        title_gen::generate(
            ProviderKind::Codex,
            &path.join("codex"),
            path,
            &Value::Null,
            "Find the delivery metrics"
        )
        .as_deref(),
        Some("Plan the delivery service")
    );
    let audit = fixture(&fs::read_to_string(path.join("title-audit"))?);
    assert_eq!(audit[0]["model"], "haiku");
    assert_eq!(audit[0]["tools"], "");
    assert_eq!(audit[0]["hooks"], r#"{"disableAllHooks":true}"#);
    assert_eq!(
        audit[0]["prompt"]
            .as_str()
            .unwrap()
            .split("\n\n")
            .last()
            .unwrap()
            .chars()
            .count(),
        1200
    );
    assert_eq!(audit[1]["model"], "codex-mini");
    assert_eq!(audit[1]["ephemeral"], true);
    assert_eq!(audit[1]["approvalPolicy"], "never");
    assert_eq!(audit[1]["mcp"]["fixture"]["enabled"], false);
    assert!(audit[2].get("effort").is_none());
    assert!(audit[3].get("model").is_none());
    assert_eq!(audit[4]["effort"], "low");
    fs::write(path.join("haiku-unavailable"), "")?;
    assert_eq!(
        title_gen::generate(
            ProviderKind::Claude,
            &path.join("claude"),
            path,
            &Value::Null,
            "Plan deliveries"
        )
        .as_deref(),
        Some("Plan the delivery service")
    );
    let audit = fixture(&fs::read_to_string(path.join("title-audit"))?);
    assert_eq!(audit[5]["model"], "haiku");
    assert!(audit[6].get("model").is_none());
    Ok(())
}

#[test]
fn title_output_is_sanitized_and_bounded() {
    assert_eq!(
        title_gen::sanitize("```text\n - “Review   the\n delivery plan!”\n```").as_deref(),
        Some("Review the delivery plan"),
    );
    assert_eq!(title_gen::sanitize("   - `...`    "), None);
    assert_eq!(
        title_gen::sanitize(&"é".repeat(90))
            .unwrap()
            .chars()
            .count(),
        80
    );
}

const SESSION: &str = "a0000000-0000-4000-8000-000000000001";
const RUN: &str = "a0000000-0000-4000-8000-000000000002";

fn request_host(data: &Path, state: &Shared, command: &str, args: Value) -> Result<Value> {
    let command = serde_json::from_value(json!({"command":command,"args":args}))?;
    workspace::dispatch(data, state, SESSION, command).map_err(|error| anyhow!(error))
}

#[test]
fn unbound_overrides_carry_over_and_global_defaults_are_durable() -> Result<()> {
    let data = tempfile::tempdir()?;
    let folder = tempfile::tempdir()?;
    let state = Shared::default();
    let call = |command, args| request_host(data.path(), &state, command, args);
    let unbound = |field, value| {
        call(
            "set_agent_setting",
            json!({"harness":"claude","field":field,"value":value}),
        )
    };
    unbound("model", "sonnet")?;
    unbound("effort", "high")?;
    assert_eq!(
        call(
            "read_agent_settings",
            json!({"binding":null,"harness":"claude"})
        )?,
        json!({"model":"sonnet","effort":"high"})
    );
    let binding = call("bind_folder", json!({"path":folder.path()}))?;
    let read = || {
        call(
            "read_agent_settings",
            json!({"binding":binding,"harness":"claude"}),
        )
    };
    assert_eq!(read()?, json!({"model":"sonnet","effort":"high"}));
    call(
        "set_agent_setting",
        json!({"harness":"claude","binding":binding,"field":"model","value":" aUtO  "}),
    )?;
    assert_eq!(read()?, json!({"effort":"high"}));
    assert_eq!(
        call("read_agent_settings", json!({"harness":"claude"}))?["model"],
        "sonnet"
    );
    call(
        "set_workspace_pref",
        json!({"key":"defaultHarness","value":"claude"}),
    )?;
    call(
        "set_workspace_pref",
        json!({"key":"autoThreadTitles","value":"false"}),
    )?;
    call(
        "set_workspace_pref",
        json!({"key":"lastModel:codex","value":"gpt-5.4"}),
    )?;
    let fresh = Shared::default();
    let listed = request_host(data.path(), &fresh, "list_sessions", json!({}))?;
    assert_eq!(
        listed["agentDefaults"],
        json!({
            "harness":"claude", "autoThreadTitles":false,
            "models":{"claude":null,"codex":"gpt-5.4"},
            "efforts":{"claude":"high","codex":null}
        })
    );
    assert_eq!(
        call("upsert_session", json!({"session":{}}))?["harness"],
        "claude"
    );
    Ok(())
}

#[test]
fn reopening_migrates_legacy_sentinels_and_adds_a_title_column() -> Result<()> {
    let data = tempfile::tempdir()?;
    let db = session_store::open(data.path())?;
    db.execute(
        "INSERT INTO session_agent_settings VALUES (?, '', '', 'codex', 'model', ' Auto '),
                    (?, '', '', 'codex', 'effort', 'default')",
        [SESSION, SESSION],
    )?;
    assert_eq!(
        session_store::read_agent_settings(&db, SESSION, None, "codex")?,
        json!({})
    );
    db.execute_batch(
        "ALTER TABLE session_catalog DROP COLUMN generated_title;
                      DELETE FROM workspace_migrations WHERE source='settings:native-aliases-v1';",
    )?;
    drop(db);
    let db = session_store::open(data.path())?;
    db.prepare("SELECT generated_title FROM session_catalog")?;
    let count: i64 = db.query_row(
        "SELECT count(*) FROM session_agent_settings WHERE value IS NOT NULL",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(count, 0);
    assert_eq!(
        session_store::list_sessions(&db, data.path())?["agentDefaults"]["autoThreadTitles"],
        true
    );
    Ok(())
}

#[test]
fn harness_selection_updates_unstarted_chat_snapshots() -> Result<()> {
    let data = tempfile::tempdir()?;
    let state = Shared::default();
    let mut db = session_store::open(data.path())?;
    session_store::upsert_session(&db, SESSION, &json!({"harness":"codex"}))?;
    let old = session_store::import(
        &mut db,
        SESSION,
        &json!({
            "harness":"codex","items":[],"settings":{"harness":"codex"}
        })
        .to_string(),
        None,
    )?;
    request_host(
        data.path(),
        &state,
        "upsert_session",
        json!({"session":{"harness":"claude"}}),
    )?;
    let next = request_host(
        data.path(),
        &state,
        "turn_snapshot",
        json!({"since":old.revision}),
    )?;
    assert_eq!(next["chat"]["harness"], "claude");
    assert!(next["chat"]["settings"].is_null());
    Ok(())
}

#[test]
fn generated_title_survives_a_turn_checkpoint_and_respects_manual_titles() -> Result<()> {
    let data = tempfile::tempdir()?;
    let folder = tempfile::tempdir()?;
    let state = Shared::default();
    let binding: FolderBinding = serde_json::from_value(request_host(
        data.path(),
        &state,
        "bind_folder",
        json!({"path":folder.path()}),
    )?)?;
    let mut db = session_store::open(data.path())?;
    session_store::upsert_session(&db, SESSION, &json!({}))?;
    let submission: Submission = serde_json::from_value(json!({
        "runId":RUN,"harness":"codex","binding":binding,"expectedRevision":0,
        "prompt":"First message","userItem":{"id":RUN,"kind":"user","text":"First message"}
    }))?;
    let (initial, _) = session_store::claim(
        &mut db,
        SESSION,
        &Intent {
            submission: &submission,
            folder: Path::new(&binding.folder),
            folder_identity: &binding.identity,
            artifact_db: &session_store::db_path(data.path()),
            resume: None,
            external: false,
        },
        None,
        None,
    )?;
    let mut accepted = initial.clone();
    accepted.accept("codex", false);
    session_store::update(&mut db, SESSION, &initial, &mut accepted)?;
    let titles = session_store::open(data.path())?;
    assert!(session_store::can_generate_title(&titles, SESSION)?);
    assert!(session_store::set_generated_title(
        &titles,
        SESSION,
        "Review the delivery plan"
    )?);
    assert!(!session_store::set_generated_title(
        &titles,
        SESSION,
        "Never replace this"
    )?);
    let mut checkpoint = accepted.clone();
    checkpoint.chat["title"] = json!("Fallback saved after title");
    session_store::update(&mut db, SESSION, &accepted, &mut checkpoint)?;
    let catalog = || session_store::list_sessions(&titles, data.path());
    assert_eq!(
        catalog()?["sessions"][0]["title"],
        "Review the delivery plan"
    );
    assert_eq!(catalog()?["sessions"][0]["generatedTitle"], true);
    let result = request_host(
        data.path(),
        &state,
        "manage_session",
        json!({"operation":{"kind":"rename","title":"Manual title"}}),
    )?;
    assert_eq!(result["generatedTitle"], false);
    assert_eq!(catalog()?["sessions"][0]["title"], "Manual title");
    titles.execute(
        "UPDATE session_catalog SET generated_title=NULL WHERE session=?",
        [SESSION],
    )?;
    assert!(!session_store::set_generated_title(
        &titles,
        SESSION,
        "Late generated title"
    )?);
    Ok(())
}
