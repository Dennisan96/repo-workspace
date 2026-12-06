use super::*;

pub(super) static REGISTRATION: Registration = Registration {
    steer_mode: SteerMode::NativeInTurn,
    terminal_resume: None,
    confirm_resume: None,
    id: "fixture-stream",
    label: "Fixture Stream",
    different_session: "Fixture Stream returned the wrong review ID.",
    valid_resume_id: |id| id.starts_with("review-"),
    permission_modes: &[("review", "Review each action")],
    adapter: || Box::new(Fixture),
    discover_commands: None,
    discover_settings: None,
    sessions: None,
};

struct Fixture;

impl Adapter for Fixture {
    fn launch(&self, command: &mut Command, cx: &Context, _: &Path, arguments: Value) {
        command
            .arg("stream")
            .arg(cx.requested_mode.as_deref().unwrap_or_default())
            .arg(arguments.to_string());
    }

    fn start(&mut self, cx: &mut Context, prompt: &str, out: &mut Vec<Action>) {
        cx.deliver(json!({"submit":prompt,"review":cx.expected_id}), out);
    }

    fn receive(&mut self, cx: &mut Context, message: Value, out: &mut Vec<Action>) {
        if let Some(review) = string(&message["review"]) {
            if let Err(error) = cx.verify_identity(review) {
                cx.finish(Some(error), out);
                return;
            }
            cx.identify(review, out);
            cx.accept(out);
        }
        if let Some(fragment) = string(&message["fragment"]) {
            let id = string(&message["fragmentId"]).unwrap_or("reply");
            cx.items.text(id, fragment, true, false, out);
        }
        if let Some(id) = string(&message["steerAck"]) {
            out.push(Action::SteerAccepted { id: id.into() });
        }
        if let (Some(id), Some(reason)) = (
            string(&message["steerError"]["id"]),
            string(&message["steerError"]["reason"]),
        ) {
            out.push(Action::SteerRejected {
                id: id.into(),
                reason: reason.into(),
                retry_as_next_turn: message["steerError"]["retryAsNextTurn"] == true,
            });
        }
        if let Some(request) = message.get("confirm") {
            cx.approve(
                request,
                Approval {
                    title: "Review fixture action",
                    detail: "Fixture details",
                    allow: true,
                },
                |id, allow| json!({"confirmation":id,"approved":allow}),
                out,
            );
        }
        if message["finished"] == true {
            cx.finish(None, out);
        }
    }

    fn interrupt(&mut self, _: &Context, out: &mut Vec<Action>) {
        out.push(Action::Write(json!({"stop":true})));
    }

    fn steer(
        &mut self,
        _: &mut Context,
        steer: SteerInput,
        out: &mut Vec<Action>,
    ) -> Result<(), String> {
        out.push(Action::Write(
            json!({"steer":steer.id,"prompt":steer.prompt}),
        ));
        Ok(())
    }
}

#[test]
fn a_registered_adapter_owns_its_stream_launch_and_approval_format() {
    let kind = ProviderKind::try_from("fixture-stream").unwrap();
    let mut agent = Provider::new(
        kind,
        PathBuf::from("/workspace"),
        Some("review-1".into()),
        json!({"permissionMode":"review"}),
    )
    .unwrap();
    let command = agent.launch(
        Path::new("/fixture"),
        Path::new("/app"),
        Path::new("/registry"),
        "session",
        "run",
    );
    assert_eq!(command.get_current_dir(), Some(Path::new("/workspace")));
    assert_eq!(
        command.get_args().take(2).collect::<Vec<_>>(),
        ["stream", "review"]
    );
    assert_eq!(
        agent.start("Inspect this design").unwrap(),
        [
            Action::Delivery,
            Action::Write(json!({"submit":"Inspect this design","review":"review-1"})),
        ]
    );
    assert_eq!(
        agent.receive(json!({"review":"review-1","fragment":"Checking."})),
        [
            Action::Identity("review-1".into()),
            Action::Accepted,
            Action::Item {
                item: json!({"id":"reply","kind":"assistant","text":"Checking."}),
                append: true
            },
        ]
    );

    let request = agent.receive(json!({"confirm":42}));
    let [Action::Request(request)] = request.as_slice() else {
        panic!("Expected a normalized approval");
    };
    assert_eq!(request["title"], "Review fixture action");
    let id = request["id"].as_str().unwrap();
    assert_eq!(
        agent.answer(id, json!(false)).unwrap(),
        [
            Action::Write(json!({"confirmation":42,"approved":false})),
            Action::RequestClosed(id.into()),
        ]
    );
    assert!(agent.answer(id, json!(true)).is_err());
    assert_eq!(
        agent.interrupt().unwrap(),
        [Action::Write(json!({"stop":true}))]
    );
    assert_eq!(
        agent.receive(json!({"finished":true})),
        [Action::Finished { error: None }]
    );

    assert!(Provider::new(
        kind,
        PathBuf::from("/workspace"),
        None,
        json!({"permissionMode":"plan"})
    )
    .is_err());
}
