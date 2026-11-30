use super::*;

pub(super) static REGISTRATION: Registration = Registration {
    id: "claude",
    label: "Claude Code",
    different_session:
        "Claude Code opened a different session. The original session could not be confirmed.",
    valid_resume_id,
    permission_modes: &[("default", "Default"), ("plan", "Plan mode")],
    adapter: || Box::new(Claude::default()),
    discover_commands: Some(crate::claude_commands::list),
    sessions: Some(SessionDiscovery::Local {
        list: crate::claude_sessions::list,
        read: crate::claude_sessions::read,
    }),
};

const INTERRUPT: &str = "repo-workspace-interrupt";
const SIGN_IN: &str =
    "Run claude auth login in a terminal to sign in to Claude Code, then send your message again.";
const EARLY_LIMIT: usize = 256;

pub(super) use crate::claude_sessions::valid_id as valid_resume_id;

#[derive(Default)]
pub(super) struct Claude {
    root_stream: Option<String>,
    early_events: Vec<Value>,
    task_tools: HashMap<String, String>,
}

impl Adapter for Claude {
    fn launch(&self, cmd: &mut Command, cx: &Context, app: &Path, args: Value) {
        cmd.args([
            "--append-system-prompt",
            ARTIFACT_INSTRUCTIONS,
            "-p",
            "--verbose",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
            "--mcp-config",
        ])
        .arg(json!({"mcpServers":{"workspace_artifacts":{"command":app,"args":args}}}).to_string());
        if let Some(id) = &cx.expected_id {
            cmd.arg("--resume").arg(id);
        }
        if let Some(mode) = &cx.requested_mode {
            cmd.arg("--permission-mode").arg(mode);
        }
    }

    fn start(&mut self, cx: &mut Context, prompt: &str, out: &mut Vec<Action>) {
        cx.deliver(json!({"type":"user","message":{"role":"user","content":prompt},"parent_tool_use_id":null}), out);
    }

    fn interrupt(&mut self, _: &Context, out: &mut Vec<Action>) {
        out.push(Action::Write(json!({"type":"control_request","request_id":INTERRUPT,"request":{"subtype":"interrupt"}})));
    }

    fn receive(&mut self, cx: &mut Context, m: Value, out: &mut Vec<Action>) {
        let message_type = str_or_empty(&m["type"]);
        let subtype = str_or_empty(&m["subtype"]);
        let parent = string(&m["parent_tool_use_id"]);
        let init = message_type == "system" && subtype == "init";
        if let Some(error) = failure(&m, parent.is_none()) {
            match error {
                Failure::SignIn if cx.phase != Phase::Accepted => cx.reject(SIGN_IN.into(), out),
                Failure::SignIn => cx.finish(Some(SIGN_IN.into()), out),
                Failure::Other(error) => cx.finish(Some(error), out),
            }
            return;
        }
        if parent.is_none() {
            if let Some(id) = string(&m["session_id"]) {
                if let Err(error) = cx.verify_identity(id) {
                    cx.finish(Some(error), out);
                    return;
                }
                cx.identify(id, out);
            }
        }
        if init {
            cx.settings.model = string(&m["model"]).map(str::to_owned);
            Self::mode(cx, &m["permissionMode"], out);
            if string(&m["permissionMode"]).is_none() {
                cx.settings(out);
            }
            if cx.phase != Phase::Accepted
                && cx.requested_mode.is_some()
                && cx.requested_mode != cx.settings.mode
            {
                cx.finish(
                    Some("Claude Code did not confirm the requested permission mode.".into()),
                    out,
                );
                return;
            }
            if let Some(commands) = m["slash_commands"].as_array() {
                out.push(Action::Commands(json!(commands
                    .iter()
                    .filter_map(|command| {
                        Some(json!({"name":string(command)?.trim_start_matches('/')}))
                    })
                    .collect::<Vec<_>>())));
            }
        }
        if message_type == "control_response" {
            // An interrupt receipt only confirms receipt of the control message.
            // The turn can still report its final text and tools before the result.
            return;
        }
        if cx.identity.is_none() {
            if message_type == "control_request" {
                out.push(control_error(
                    &m["request_id"],
                    "Could not verify the Claude Code session identity.",
                ));
            }
            if message_type == "result"
                || message_type == "control_request"
                || self.early_events.len() >= EARLY_LIMIT
            {
                cx.finish(
                    Some("Claude Code did not confirm a session identity.".into()),
                    out,
                );
            } else if is_turn_message(&m) {
                self.early_events.push(m);
            }
            return;
        }
        for early in std::mem::take(&mut self.early_events) {
            self.event(cx, &early, out);
            if cx.phase == Phase::Finished {
                return;
            }
        }
        self.event(cx, &m, out);
    }
}

impl Claude {
    fn accept(cx: &mut Context, out: &mut Vec<Action>) -> bool {
        if cx.phase != Phase::Accepted
            && cx.requested_mode.is_some()
            && cx.requested_mode != cx.settings.mode
        {
            cx.finish(
                Some("Claude Code did not confirm the requested permission mode.".into()),
                out,
            );
            return false;
        }
        cx.accept(out);
        cx.phase == Phase::Accepted
    }

    fn event(&mut self, cx: &mut Context, m: &Value, out: &mut Vec<Action>) {
        let root = string(&m["parent_tool_use_id"]).is_none();
        match m["type"].as_str() {
            Some("control_request") if m["request"]["subtype"] == "can_use_tool" => {
                if Self::accept(cx, out) {
                    request(cx, m, out);
                }
            }
            Some("control_request") => {
                out.push(control_error(
                    &m["request_id"],
                    "Unsupported control request",
                ));
            }
            Some("control_cancel_request") => cx.close_request(&m["request_id"], out),
            Some("stream_event") if root => self.stream(cx, &m["event"], out),
            Some("assistant") => {
                if (root && Self::accept(cx, out)) || (!root && cx.phase == Phase::Accepted) {
                    assistant(cx, &m["message"], root, out);
                }
            }
            Some("user") => {
                for result in
                    elements(&m["message"]["content"]).filter(|part| part["type"] == "tool_result")
                {
                    if let Some(id) = string(&result["tool_use_id"]) {
                        let state = if result["is_error"] == true {
                            "Failed"
                        } else {
                            "Done"
                        };
                        if state == "Failed" || !self.task_tools.values().any(|tool| tool == id) {
                            cx.items.activity(id, None, "", state, out);
                        }
                    }
                }
            }
            Some("system") => match m["subtype"].as_str() {
                Some("task_started" | "task_progress" | "task_notification" | "task_updated") => {
                    self.task(cx, m, out)
                }
                Some("status") => Self::mode(cx, &m["permissionMode"], out),
                _ => {}
            },
            Some("result") => {
                if Self::accept(cx, out) {
                    if let Some(text) = string(&m["result"]).filter(|_| !cx.items.showed_text) {
                        cx.items.text("result", text, false, true, out);
                    }
                    let error = cx.stopping.then(|| "Turn stopped.".to_owned());
                    cx.finish(error, out);
                }
            }
            _ => {}
        }
    }

    fn mode(cx: &mut Context, mode: &Value, out: &mut Vec<Action>) {
        if let Some(mode) = string(mode) {
            cx.settings.mode = Some(mode.into());
            if matches!(
                mode,
                "default" | "plan" | "acceptEdits" | "dontAsk" | "bypassPermissions" | "auto"
            ) {
                cx.settings.options = cx.permission_modes().to_vec();
            }
            cx.settings(out);
        }
    }

    fn stream(&mut self, cx: &mut Context, event: &Value, out: &mut Vec<Action>) {
        match event["type"].as_str() {
            Some("message_start") if event["message"]["model"] != "<synthetic>" => {
                if let Some(id) = string(&event["message"]["id"]) {
                    if Self::accept(cx, out) {
                        self.root_stream = Some(id.into());
                        update_model(cx, &event["message"]["model"], out);
                    }
                }
            }
            Some("content_block_start" | "content_block_delta") => {
                let delta = event["type"] == "content_block_delta";
                let text = if delta && event["delta"]["type"] == "text_delta" {
                    event["delta"]["text"].as_str()
                } else if !delta && event["content_block"]["type"] == "text" {
                    event["content_block"]["text"].as_str()
                } else {
                    None
                };
                if let (Some(message), Some(index), Some(text)) =
                    (self.root_stream.as_deref(), event["index"].as_u64(), text)
                {
                    cx.items
                        .text(&format!("{message}:{index}"), text, delta, false, out);
                }
            }
            Some("message_stop") => self.root_stream = None,
            _ => {}
        }
    }

    fn task(&mut self, cx: &mut Context, m: &Value, out: &mut Vec<Action>) {
        let task_id = string(&m["task_id"]);
        let tool_id = string(&m["tool_use_id"]);
        if let (Some(task), Some(tool)) = (task_id, tool_id) {
            self.task_tools.insert(task.into(), tool.into());
        }
        let Some(id) = tool_id.or_else(|| {
            task_id.map(|id| self.task_tools.get(id).map(String::as_str).unwrap_or(id))
        }) else {
            return;
        };
        let title = string(&m["description"]).map(|name| format!("Subagent · {name}"));
        let state = match m["status"].as_str() {
            Some("completed") => "Done",
            Some("failed") => "Failed",
            Some("stopped" | "killed" | "interrupted") => "Interrupted",
            Some("paused") => "Waiting",
            _ => "Working",
        };
        let detail = string(&m["summary"])
            .or_else(|| string(&m["last_tool_name"]))
            .unwrap_or_default();
        cx.items.activity(id, title.as_deref(), detail, state, out);
    }
}

fn is_turn_message(m: &Value) -> bool {
    matches!(
        m["type"].as_str(),
        Some("assistant" | "stream_event" | "user" | "system")
    )
}

enum Failure {
    SignIn,
    Other(String),
}

fn failure(m: &Value, root: bool) -> Option<Failure> {
    if root
        && m["type"] == "assistant"
        && (m["is_api_error_message"] == true || string(&m["error"]).is_some())
    {
        let message = elements(&m["message"]["content"]).find_map(|part| {
            (part["type"] == "text")
                .then(|| string(&part["text"]))
                .flatten()
        });
        if m["error"] == "authentication_failed" || message.is_some_and(signed_out) {
            return Some(Failure::SignIn);
        }
        return Some(Failure::Other(
            message
                .or_else(|| string(&m["error"]))
                .unwrap_or("Claude Code reported an API error.")
                .into(),
        ));
    }
    if m["type"] == "result" {
        let subtype = str_or_empty(&m["subtype"]);
        let errors = join_details(elements(&m["errors"]).filter_map(string));
        let message = if errors.is_empty() {
            str_or_empty(&m["result"])
        } else {
            &errors
        };
        if m["is_error"] != false || !matches!(subtype, "" | "success") {
            if signed_out(message) {
                return Some(Failure::SignIn);
            }
            return Some(Failure::Other(if message.is_empty() {
                "Claude Code could not finish the turn.".into()
            } else {
                message.into()
            }));
        }
    }
    None
}

fn signed_out(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("not logged in") && lower.contains("/login")
        || lower.contains("authentication failed")
        || lower.contains("run claude auth login")
}

fn update_model(cx: &mut Context, raw: &Value, out: &mut Vec<Action>) {
    if let Some(model) = string(raw).filter(|model| !model.starts_with('<')) {
        if cx.settings.model.as_deref() != Some(model) {
            cx.settings.model = Some(model.into());
            cx.settings(out);
        }
    }
}

fn assistant(cx: &mut Context, message: &Value, root: bool, out: &mut Vec<Action>) {
    if root {
        update_model(cx, &message["model"], out);
    }
    for (index, part) in elements(&message["content"]).enumerate() {
        match part["type"].as_str() {
            Some("text") if root => {
                if let Some(id) = string(&message["id"]) {
                    cx.items.text(
                        &format!("{id}:{index}"),
                        str_or_empty(&part["text"]),
                        false,
                        true,
                        out,
                    );
                }
            }
            Some("tool_use") => {
                if let (Some(id), Some(name)) = (string(&part["id"]), string(&part["name"])) {
                    let input = &part["input"];
                    let (title, detail) = if matches!(name, "Agent" | "Task") {
                        (
                            format!(
                                "Subagent · {}",
                                string(&input["description"]).unwrap_or(name)
                            ),
                            str_or_empty(&input["prompt"]).to_owned(),
                        )
                    } else {
                        (name.to_owned(), pretty(input))
                    };
                    cx.items.activity(id, Some(&title), &detail, "Working", out);
                }
            }
            _ => {}
        }
    }
}

fn request(cx: &mut Context, m: &Value, out: &mut Vec<Action>) {
    let id = &m["request_id"];
    let request = &m["request"];
    let Some(tool) = string(&request["tool_name"]) else {
        out.push(control_error(
            id,
            "The permission request omitted its tool name.",
        ));
        return;
    };
    let input = &request["input"];
    if string(id).is_none() || !input.is_object() {
        out.push(control_error(
            id,
            "The permission request omitted its identifier or tool input.",
        ));
        return;
    }
    if tool == "AskUserQuestion" {
        let Some(questions) = questions(&input["questions"]).filter(|_| !cx.stopping) else {
            out.push(control_error(
                id,
                "The user question is invalid or the turn is stopping.",
            ));
            return;
        };
        let input = input.clone();
        cx.ask(
            id,
            questions,
            move |id, questions, answer| {
                let mut updated_input = input.clone();
                let answers = questions
                    .iter()
                    .map(|q| Ok((q.question.clone(), q.answer(answer)?)))
                    .collect::<Result<HashMap<_, _>, String>>()?;
                updated_input["answers"] = json!(answers);
                Ok(control_reply(
                    id,
                    json!({"behavior":"allow","updatedInput":updated_input}),
                ))
            },
            out,
        );
    } else {
        let detail = join_details([
            str_or_empty(&request["decision_reason"]),
            str_or_empty(&request["blocked_path"]),
            &pretty(input),
        ]);
        let title = format!("Allow {tool}");
        let input = input.clone();
        cx.approve(
            id,
            Approval {
                title: &title,
                detail: &detail,
                allow: true,
            },
            move |id, allow| {
                let response = if allow {
                    json!({"behavior":"allow","updatedInput":input})
                } else {
                    json!({"behavior":"deny","message":"Declined by user"})
                };
                control_reply(id, response)
            },
            out,
        );
    }
}

fn questions(raw: &Value) -> Option<Vec<Question>> {
    let mut seen = HashSet::new();
    let questions = raw.as_array()?;
    if questions.is_empty() {
        return None;
    }
    questions
        .iter()
        .enumerate()
        .map(|(index, question)| {
            let text = string(&question["question"])?;
            if !seen.insert(text) {
                return None;
            }
            Some(Question {
                id: (index + 1).to_string(),
                question: text.into(),
                header: str_or_empty(&question["header"]).into(),
                options: choices(&question["options"]),
                is_other: true,
                is_secret: question["isSecret"] == true,
                multi_select: question["multiSelect"] == true,
            })
        })
        .collect()
}

fn control_reply(id: &Value, response: Value) -> Value {
    json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":response}})
}

fn control_error(id: &Value, error: &str) -> Action {
    Action::Write(
        json!({"type":"control_response","response":{"subtype":"error","request_id":id,"error":error}}),
    )
}
