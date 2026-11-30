use super::*;

pub(super) static REGISTRATION: Registration = Registration {
    id: "codex",
    label: "Codex",
    different_session:
        "Codex opened a different thread. The original session could not be confirmed.",
    valid_resume_id,
    permission_modes: &[
        ("untrusted", "Ask for untrusted actions"),
        ("on-request", "Ask when requested"),
    ],
    adapter: || Box::new(Codex::default()),
    discover_commands: None,
    sessions: Some(SessionDiscovery::Native {
        list: crate::codex_sessions::list,
        read: crate::codex_sessions::read,
    }),
};

const INIT: i64 = 1;
const THREAD: i64 = 2;
const TURN: i64 = 3;
const SKILLS: i64 = 4;
const INTERRUPT: i64 = 5;
const REQUIREMENTS: i64 = 6;
const EARLY_LIMIT: usize = 256;

pub(super) fn valid_resume_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

#[derive(Default)]
pub(super) struct Codex {
    prompt: String,
    initialized: bool,
    skills: Option<Vec<Value>>,
    turn_id: Option<String>,
    early_events: Vec<Value>,
}

impl Adapter for Codex {
    fn launch(&self, cmd: &mut Command, _: &Context, app: &Path, args: Value) {
        cmd.arg("app-server")
            .arg("-c")
            .arg(format!(
                "mcp_servers.workspace_artifacts.command={}",
                json!(app)
            ))
            .arg("-c")
            .arg(format!("mcp_servers.workspace_artifacts.args={args}"));
    }

    fn start(&mut self, _: &mut Context, prompt: &str, out: &mut Vec<Action>) {
        self.prompt = prompt.into();
        out.push(rpc(INIT, "initialize", json!({
            "clientInfo":{"name":"repo_workspace", "title":"Repo Workspace", "version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true,"requiredHumanApproval":true}
        })));
    }

    fn receive(&mut self, cx: &mut Context, m: Value, out: &mut Vec<Action>) {
        if m.get("method").is_none() {
            self.response(cx, m, out);
            return;
        }
        let thread_id = string(&m["params"]["threadId"]);
        if cx.identity.is_none() || thread_id.is_some_and(|id| Some(id) != cx.identity.as_deref()) {
            return;
        }
        match cx.phase {
            Phase::Delivered if self.early_events.len() < EARLY_LIMIT => self.early_events.push(m),
            Phase::Delivered => cx.finish(
                Some("Codex sent too many events before accepting the prompt.".into()),
                out,
            ),
            Phase::Accepted => self.event(cx, &m, out),
            _ => {}
        }
    }

    fn interrupt(&mut self, cx: &Context, out: &mut Vec<Action>) {
        if let (Some(thread), Some(turn)) = (&cx.identity, &self.turn_id) {
            out.push(rpc(
                INTERRUPT,
                "turn/interrupt",
                json!({"threadId":thread,"turnId":turn}),
            ));
        }
    }
}

impl Codex {
    fn response(&mut self, cx: &mut Context, m: Value, out: &mut Vec<Action>) {
        let id = m["id"].as_i64();
        let result = &m["result"];
        match id {
            Some(SKILLS) if self.initialized && self.skills.is_none() => {
                let skills: Vec<_> = elements(&result["data"])
                    .flat_map(|entry| elements(&entry["skills"]))
                    .filter(|skill| skill["enabled"] == true)
                    .filter_map(|skill| {
                        Some(json!({"name":string(&skill["name"])?,"path":string(&skill["path"])?}))
                    })
                    .collect();
                if result["data"].is_array() {
                    out.push(Action::Commands(json!(&skills)));
                }
                self.skills = Some(skills);
                self.deliver(cx, out);
            }
            Some(REQUIREMENTS) if self.initialized => {
                if let Some(requirements) = result.get("requirements") {
                    let allowed = &requirements["allowedApprovalPolicies"];
                    cx.settings.options = cx
                        .permission_modes()
                        .iter()
                        .copied()
                        .filter(|(value, _)| {
                            (requirements.is_null() || requirements.is_object())
                                && (allowed.is_null()
                                    || elements(allowed).any(|policy| policy == *value))
                        })
                        .collect();
                    cx.settings(out);
                }
            }
            Some(INIT) if !self.initialized && cx.phase == Phase::Starting => {
                if !result.is_object() {
                    cx.finish(
                        Some(codex_error(&m["error"], "Could not initialize Codex.")),
                        out,
                    );
                    return;
                }
                self.initialized = true;
                out.push(Action::Write(json!({"method":"initialized"})));
                out.push(rpc(SKILLS, "skills/list", json!({"cwds":[cx.cwd]})));
                out.push(rpc(REQUIREMENTS, "configRequirements/read", json!(null)));
                let mut params =
                    json!({"cwd":cx.cwd,"developerInstructions":ARTIFACT_INSTRUCTIONS});
                if let Some(mode) = &cx.requested_mode {
                    params["approvalPolicy"] = json!(mode);
                }
                let method = if let Some(id) = &cx.expected_id {
                    params["threadId"] = json!(id);
                    params["excludeTurns"] = json!(true);
                    "thread/resume"
                } else {
                    "thread/start"
                };
                out.push(rpc(THREAD, method, params));
            }
            Some(THREAD)
                if self.initialized && cx.identity.is_none() && cx.phase == Phase::Starting =>
            {
                let Some(id) = string(&result["thread"]["id"]) else {
                    cx.finish(
                        Some(codex_error(
                            &m["error"],
                            "Codex did not confirm a thread identity.",
                        )),
                        out,
                    );
                    return;
                };
                if let Err(error) = cx.verify_identity(id) {
                    cx.finish(Some(error), out);
                    return;
                }
                if result["thread"]["status"]["type"] == "active" {
                    cx.finish(Some("Codex is already running a turn in this thread. Finish or stop it in that client and then try again.".into()), out);
                    return;
                }
                cx.identify(id, out);
                cx.settings.model = string(&result["model"])
                    .or_else(|| string(&result["thread"]["model"]))
                    .map(str::to_owned);
                cx.settings.mode = if result["approvalPolicy"]["granular"].is_object() {
                    Some("granular".into())
                } else {
                    string(&result["approvalPolicy"]).map(str::to_owned)
                };
                cx.settings.sandbox = string(&result["sandbox"]["type"]).map(str::to_owned);
                cx.settings.reviewer = string(&result["approvalsReviewer"]).map(str::to_owned);
                cx.settings(out);
                if cx.requested_mode.is_some() && cx.requested_mode != cx.settings.mode {
                    cx.finish(
                        Some("Codex did not confirm the requested approval policy.".into()),
                        out,
                    );
                    return;
                }
                self.deliver(cx, out);
            }
            Some(TURN) if cx.phase == Phase::Delivered => {
                let Some(turn_id) = string(&result["turn"]["id"]) else {
                    let error =
                        codex_error(&m["error"], "Codex did not confirm acceptance of the turn.");
                    if m["error"].is_object() {
                        cx.reject(error, out);
                    } else {
                        cx.finish(Some(error), out);
                    }
                    return;
                };
                self.turn_id = Some(turn_id.into());
                cx.accept(out);
                if cx.stopping {
                    self.interrupt(cx, out);
                }
                for event in std::mem::take(&mut self.early_events) {
                    if cx.phase == Phase::Finished {
                        break;
                    }
                    self.event(cx, &event, out);
                }
                if cx.phase != Phase::Finished
                    && matches!(
                        result["turn"]["status"].as_str(),
                        Some("completed" | "failed" | "interrupted")
                    )
                {
                    self.complete(cx, &result["turn"], out);
                }
            }
            _ => {}
        }
    }

    fn deliver(&self, cx: &mut Context, out: &mut Vec<Action>) {
        let Some(thread_id) = cx.identity.as_deref() else {
            return;
        };
        let mut input = vec![json!({"type":"text","text":self.prompt,"text_elements":[]})];
        if let Some(name) = self
            .prompt
            .split_whitespace()
            .next()
            .and_then(|word| word.strip_prefix('/'))
        {
            // Discovery can finish after thread/start. Keep the skill association in either ordering.
            let Some(skills) = &self.skills else { return };
            if let Some(skill) = skills.iter().find(|skill| skill["name"] == name) {
                input.push(json!({"type":"skill","name":skill["name"],"path":skill["path"]}));
            }
        }
        cx.deliver(
            rpc_value(
                TURN,
                "turn/start",
                json!({"threadId":thread_id,"input":input}),
            ),
            out,
        );
    }

    fn event(&mut self, cx: &mut Context, m: &Value, out: &mut Vec<Action>) {
        let method = str_or_empty(&m["method"]);
        let p = &m["params"];
        let turn_id = string(&p["turnId"]).or_else(|| string(&p["turn"]["id"]));
        if turn_id.is_some_and(|id| Some(id) != self.turn_id.as_deref()) {
            return;
        }
        if m["id"].is_string() || m["id"].as_i64().is_some() {
            request(cx, m, out);
            return;
        }
        match method {
            "serverRequest/resolved" => cx.close_request(&p["requestId"], out),
            "item/agentMessage/delta" | "item/plan/delta" => {
                if let (Some(id), Some(delta)) = (string(&p["itemId"]), p["delta"].as_str()) {
                    cx.items.text(id, delta, true, false, out);
                }
            }
            "item/started" | "item/completed" => {
                item(cx, &p["item"], method == "item/completed", out)
            }
            "turn/completed" => self.complete(cx, &p["turn"], out),
            "error" if p["willRetry"] != true => {
                cx.finish(Some(codex_error(&p["error"], "Codex failed.")), out);
            }
            "model/rerouted" => {
                if let Some(model) = string(&p["toModel"]) {
                    cx.settings.model = Some(model.into());
                    cx.settings(out);
                }
            }
            _ => {}
        }
    }

    fn complete(&self, cx: &mut Context, turn: &Value, out: &mut Vec<Action>) {
        for completed in elements(&turn["items"]) {
            item(cx, completed, true, out);
        }
        let error = match turn["status"].as_str() {
            Some("completed") => None,
            Some("interrupted") => {
                cx.end(Action::Interrupted(codex_error(&turn["error"], "Turn stopped.")), out);
                return;
            }
            Some("failed") => Some(codex_error(
                &turn["error"],
                "Codex could not finish the turn.",
            )),
            _ => Some("Codex did not report a recognized terminal turn status.".into()),
        };
        cx.finish(error, out);
    }
}

fn rpc(id: i64, method: &str, params: Value) -> Action {
    Action::Write(rpc_value(id, method, params))
}

fn rpc_value(id: i64, method: &str, params: Value) -> Value {
    if params.is_null() {
        json!({"id":id,"method":method})
    } else {
        json!({"id":id,"method":method,"params":params})
    }
}

fn codex_error(error: &Value, fallback: &str) -> String {
    let message = string(&error["message"]).unwrap_or(fallback);
    let normalized = message.to_ascii_lowercase();
    if error["codexErrorInfo"] == "unauthorized"
        || matches!(error["code"].as_i64(), Some(401))
        || normalized.contains("not logged in")
        || normalized.contains("codex login")
        || normalized.contains("unauthorized")
        || normalized.contains("status 401")
    {
        format!("{message}\nRun codex login in a terminal if your Codex sign-in has expired, then try again.")
    } else {
        message.into()
    }
}

fn request(cx: &mut Context, m: &Value, out: &mut Vec<Action>) {
    let method = str_or_empty(&m["method"]);
    let p = &m["params"];
    let id = &m["id"];
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            let decisions = &p["availableDecisions"];
            let allows = |decision: &str| {
                decisions.is_null() || elements(decisions).any(|entry| entry == decision)
            };
            let approval_kind = str_or_empty(&p["kind"]);
            let title = if method.contains("fileChange") {
                "Allow file changes"
            } else {
                "Run command"
            };
            let detail = join_details([
                str_or_empty(&p["command"]),
                str_or_empty(&p["reason"]),
                str_or_empty(&p["grantRoot"]),
                str_or_empty(&p["networkApprovalContext"]["host"]),
                str_or_empty(&p["cwd"]),
            ]);
            if (!allows("decline") && !allows("cancel"))
                || (approval_kind == "stdin" && string(&p["command"]).is_none())
            {
                return unsupported(cx, id, method, out);
            }
            let reject = if allows("decline") {
                "decline"
            } else {
                "cancel"
            };
            cx.approve(
                id,
                Approval {
                    title,
                    detail: &detail,
                    allow: allows("accept"),
                },
                move |id, allow| {
                    let decision = if allow { "accept" } else { reject };
                    json!({"id":id,"result":{"decision":decision}})
                },
                out,
            );
        }
        "item/permissions/requestApproval" if p["permissions"].is_object() => {
            let permissions = p["permissions"].clone();
            let detail = join_details([str_or_empty(&p["reason"]), &pretty(&permissions)]);
            cx.approve(
                id,
                Approval {
                    title: "Grant permissions",
                    detail: &detail,
                    allow: true,
                },
                move |id, allow| {
                    let grant = if allow {
                        permissions.clone()
                    } else {
                        json!({})
                    };
                    json!({"id":id,"result":{"permissions":grant,"scope":"turn"}})
                },
                out,
            );
        }
        "item/tool/requestUserInput" => {
            let Some(questions) = questions(&p["questions"]).filter(|_| !cx.stopping) else {
                return unsupported(cx, id, method, out);
            };
            cx.ask(
                id,
                questions,
                |id, questions, answer| {
                    let answers = questions
                        .iter()
                        .map(|q| Ok((q.id.clone(), json!({"answers":[q.answer(answer)?]}))))
                        .collect::<Result<serde_json::Map<_, _>, String>>()?;
                    Ok(json!({"id":id,"result":{"answers":answers}}))
                },
                out,
            );
        }
        "mcpServer/elicitation/request" => {
            cx.items.activity(
                &request_id(id),
                Some("MCP request"),
                str_or_empty(&p["message"]),
                "Unsupported",
                out,
            );
            out.push(Action::Write(
                json!({"id":id,"result":{"action":"decline","content":null,"_meta":null}}),
            ));
        }
        _ => unsupported(cx, id, method, out),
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
        .map(|question| {
            let id = string(&question["id"])?;
            if !seen.insert(id) {
                return None;
            }
            Some(Question {
                id: id.into(),
                question: string(&question["question"])?.into(),
                header: str_or_empty(&question["header"]).into(),
                options: choices(&question["options"]),
                is_other: question["isOther"] == true,
                is_secret: question["isSecret"] == true,
                multi_select: false,
            })
        })
        .collect()
}

fn unsupported(cx: &mut Context, id: &Value, method: &str, out: &mut Vec<Action>) {
    cx.items.activity(
        &request_id(id),
        Some("Agent request"),
        method,
        "Unsupported",
        out,
    );
    out.push(Action::Write(json!({"id":id,"error":{"code":-32601,"message":format!("This workspace does not support {method}")}})));
}

fn item(cx: &mut Context, i: &Value, completed: bool, out: &mut Vec<Action>) {
    let Some(id) = string(&i["id"]) else { return };
    let state = if !completed {
        "Working"
    } else {
        match i["status"].as_str() {
            Some("failed" | "errored") => "Failed",
            Some("declined") => "Declined",
            Some("interrupted" | "cancelled") => "Interrupted",
            _ => "Done",
        }
    };
    let (title, detail) = match i["type"].as_str() {
        Some("agentMessage" | "plan") => {
            cx.items
                .text(id, str_or_empty(&i["text"]), false, completed, out);
            return;
        }
        Some("commandExecution") => (
            "Run command".into(),
            join_details([
                str_or_empty(&i["command"]),
                str_or_empty(&i["aggregatedOutput"]),
            ]),
        ),
        Some("fileChange") => (
            "Edit files".into(),
            join_details(elements(&i["changes"]).map(|change| str_or_empty(&change["path"]))),
        ),
        Some("mcpToolCall" | "dynamicToolCall") => (
            string(&i["tool"]).unwrap_or("Call tool").to_owned(),
            str_or_empty(&i["server"]).into(),
        ),
        Some("collabAgentToolCall") => {
            let agents = i["agentsStates"]
                .as_object()
                .into_iter()
                .flat_map(|agents| agents.values());
            let detail = join_details(std::iter::once(str_or_empty(&i["prompt"])).chain(
                agents.map(|agent| {
                    string(&agent["message"]).unwrap_or_else(|| str_or_empty(&agent["status"]))
                }),
            ));
            (
                format!("Subagent · {}", string(&i["tool"]).unwrap_or("Delegate")),
                detail,
            )
        }
        Some("subAgentActivity") => {
            let kind = str_or_empty(&i["kind"]);
            let state = match kind {
                "started" | "interacted" => "Working",
                "completed" => "Done",
                "interrupted" => "Interrupted",
                _ => state,
            };
            let agent_id = string(&i["agentThreadId"]).unwrap_or(id);
            let title = format!("Subagent · {}", string(&i["agentPath"]).unwrap_or(agent_id));
            cx.items.activity(
                &format!("subagent-{agent_id}"),
                Some(&title),
                kind,
                state,
                out,
            );
            return;
        }
        Some("webSearch") => ("Web search".into(), str_or_empty(&i["query"]).into()),
        _ => return,
    };
    cx.items.activity(id, Some(&title), &detail, state, out);
}
