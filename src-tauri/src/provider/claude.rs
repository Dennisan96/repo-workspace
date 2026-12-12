use super::*;

pub(super) static REGISTRATION: Registration = Registration {
    steer_mode: SteerMode::InterruptAndResume,
    id: "claude",
    label: "Claude Code",
    different_session:
        "Claude Code opened a different session. The original session could not be confirmed.",
    valid_resume_id,
    permission_modes: &[("default", "Default mode"), ("plan", "Plan mode")],
    adapter: || Box::new(Claude::default()),
    terminal_resume: Some(&["--resume"]),
    confirm_resume: None,
    discover_commands: Some(crate::claude_commands::list),
    discover_settings: Some(discover_settings),
    sessions: Some(SessionDiscovery::Local {
        list: crate::claude_sessions::list,
        read: crate::claude_sessions::read,
    }),
};

const INTERRUPT: &str = "repo-workspace-interrupt";
const SIGN_IN: &str =
    "Run claude auth login in a terminal to sign in to Claude Code, then send your message again.";
const WRONG_MODE: &str = "Claude Code did not confirm the requested permission mode. Choose Native default under Permissions before sending another message.";
const EARLY_LIMIT: usize = 256;

pub(super) use crate::claude_sessions::valid_id as valid_resume_id;

fn discover_settings(exe: &Path, folder: &Path) -> anyhow::Result<Value> {
    let info = crate::claude_commands::initialize(exe, folder)?;
    let mut default_model = None;
    let mut default_label = None;
    let models = info["models"].as_array().map(|models| {
        models
            .iter()
            .filter_map(|entry| {
                let alias = entry["value"].as_str()?;
                if is_native_default_model(alias) {
                    let resolved = string(&entry["resolvedModel"])
                        .filter(|model| !is_native_default_model(model));
                    if default_label.is_none() || (default_model.is_none() && resolved.is_some()) {
                        default_model = resolved;
                        default_label = string(&entry["displayName"]);
                    }
                    return None;
                }
                let mut option = model_option(
                    &entry["value"],
                    &entry["displayName"],
                    &entry["resolvedModel"],
                )?;
                for field in [
                    "description",
                    "supportsEffort",
                    "supportedEffortLevels",
                    "defaultEffort",
                ] {
                    if let Some(value) = entry.get(field).filter(|value| !value.is_null()) {
                        option[field] = value.clone();
                    }
                }
                Some(option)
            })
            .collect::<Vec<_>>()
    });
    Ok(json!({
        "modelOptions":models, "permissionOptions":mode_options(REGISTRATION.permission_modes),
        "defaultModel":default_model, "defaultModelLabel":default_label
    }))
}

#[derive(Default)]
pub(super) struct Claude {
    root_stream: MessageStream,
    early_events: Vec<Value>,
    task_tools: HashMap<String, String>,
    root_tools: HashSet<String>,
    resume_tools: HashSet<String>,
    children: HashMap<String, ClaudeChild>,
    child_events: HashMap<String, Vec<Value>>,
    child_event_count: usize,
}

struct ClaudeChild {
    view: Child,
    stream: MessageStream,
    active_tools: HashSet<String>,
}

#[derive(Default)]
struct MessageStream {
    message: Option<String>,
    tool_blocks: HashMap<u64, ToolBlock>,
}

struct ToolBlock {
    id: String,
    name: String,
    partial_input: Option<String>,
}

impl Adapter for Claude {
    fn launch(&self, cmd: &mut Command, cx: &Context, app: &Path, args: Value) {
        cmd.args([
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
        ]);
        if cx.private {
            cmd.args([
                r#"{"mcpServers":{}}"#,
                "--strict-mcp-config",
                "--tools",
                "",
                "--no-session-persistence",
                "--disable-slash-commands",
                "--setting-sources",
                "user",
                "--settings",
                r#"{"disableAllHooks":true}"#,
            ]);
        } else {
            cmd.arg(
                json!({"mcpServers":{"workspace_artifacts":{"command":app,"args":args}}})
                    .to_string(),
            )
            .args(["--append-system-prompt", ARTIFACT_INSTRUCTIONS]);
        }
        if let Some(id) = &cx.expected_id {
            cmd.arg("--resume").arg(id);
        }
        if let Some(model) = cx
            .requested_model
            .as_deref()
            .filter(|m| !is_native_default_model(m))
        {
            cmd.arg("--model").arg(model);
        }
        if let Some(effort) = cx
            .requested_effort
            .as_deref()
            .filter(|e| !is_native_default_effort(e))
        {
            cmd.arg("--effort").arg(effort);
        }
        if let Some(mode) = &cx.requested_mode {
            cmd.arg("--permission-mode").arg(mode);
        }
    }

    fn start(&mut self, cx: &mut Context, prompt: &str, out: &mut Vec<Action>) {
        let images = std::mem::take(&mut cx.images);
        let content = if images.is_empty() {
            json!(prompt)
        } else {
            let mut blocks = vec![json!({"type":"text","text":prompt})];
            blocks.extend(images.into_iter().map(|image| json!({
                "type":"image","source":{"type":"base64","media_type":image.mime,"data":image.base64}
            })));
            json!(blocks)
        };
        cx.deliver(json!({"type":"user","message":{"role":"user","content":content},"parent_tool_use_id":null}), out);
    }

    fn interrupt(&mut self, _: &Context, out: &mut Vec<Action>) {
        out.push(Action::Write(json!({"type":"control_request","request_id":INTERRUPT,"request":{"subtype":"interrupt"}})));
        self.interrupt_children(out);
    }

    fn receive(&mut self, cx: &mut Context, m: Value, out: &mut Vec<Action>) {
        let message_type = str_or_empty(&m["type"]);
        if cx.stopping && message_type == "control_request" {
            let id = &m["request_id"];
            let request = &m["request"];
            out.push(
                if request["subtype"] == "can_use_tool"
                    && string(&request["tool_name"]).is_some_and(|tool| tool != "AskUserQuestion")
                {
                    Action::Write(control_reply(
                        id,
                        json!({"behavior":"deny","message":"Turn stopped."}),
                    ))
                } else {
                    control_error(id, "Turn stopped.")
                },
            );
            return;
        }
        let subtype = str_or_empty(&m["subtype"]);
        let parent = string(&m["parent_tool_use_id"]);
        let init = parent.is_none() && message_type == "system" && subtype == "init";
        if parent.is_some()
            && string(&m["session_id"]).is_some_and(|id| {
                cx.expected_id
                    .as_deref()
                    .or(cx.identity.as_deref())
                    .is_some_and(|parent| id != parent)
            })
        {
            return;
        }
        if let Some(error) =
            failure(&m, parent.is_none()).filter(|_| !cx.stopping || message_type != "result")
        {
            // An aborted API call can report an error before the terminal result.
            if cx.stopping {
                return;
            }
            match error {
                Failure::SignIn if cx.phase != Phase::Accepted => cx.reject(SIGN_IN.into(), out),
                Failure::SignIn => cx.finish(Some(SIGN_IN.into()), out),
                Failure::Other(error) => {
                    let recovery = cx.setting_recovery(error.clone());
                    if recovery != error && cx.phase != Phase::Accepted {
                        cx.reject(recovery, out);
                    } else {
                        cx.finish(Some(recovery), out);
                    }
                }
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
            cx.settings.effort = string(&m["effort"])
                .filter(|effort| valid_effort(effort))
                .map(str::to_owned)
                .or_else(|| cx.requested_effort.clone());
            Self::mode(cx, &m["permissionMode"], out);
            if string(&m["permissionMode"]).is_none() {
                cx.settings(out);
            }
            if cx.phase != Phase::Accepted
                && cx.requested_mode.is_some()
                && cx.requested_mode != cx.settings.mode
            {
                cx.finish(Some(WRONG_MODE.into()), out);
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
            cx.finish(Some(WRONG_MODE.into()), out);
            return false;
        }
        cx.accept(out);
        cx.phase == Phase::Accepted
    }

    fn event(&mut self, cx: &mut Context, m: &Value, out: &mut Vec<Action>) {
        let kind = m["type"].as_str();
        if let Some(parent) = string(&m["parent_tool_use_id"]) {
            if matches!(kind, Some("assistant" | "stream_event" | "user")) {
                if let Some(child) = self.children.get_mut(parent) {
                    child.event(m, cx.stopping, out);
                } else {
                    self.defer_child(parent, m);
                }
            }
            return;
        }
        match kind {
            Some("control_request") if m["request"]["subtype"] == "can_use_tool" => {
                if Self::accept(cx, out) {
                    let start = out.len();
                    request(cx, m, out);
                    let native = &m["request"];
                    let tool_id = string(&native["tool_use_id"]);
                    if let Some(child) = string(&native["agent_id"])
                        .and_then(|agent| self.task_tools.get(agent))
                        .and_then(|tool| self.children.get_mut(tool))
                    {
                        child
                            .view
                            .items
                            .claude_tools
                            .extend(tool_id.map(str::to_owned));
                        child.view.route(&mut out[start..]);
                    } else if native["agent_id"].is_null() {
                        cx.items.claude_tools.extend(tool_id.map(str::to_owned));
                    }
                }
            }
            Some("control_request") => {
                out.push(control_error(
                    &m["request_id"],
                    "Unsupported control request",
                ));
            }
            Some("control_cancel_request") => cx.close_request(&m["request_id"], out),
            Some("stream_event") => {
                let event = &m["event"];
                if event["type"] == "message_start"
                    && event["message"]["model"] != "<synthetic>"
                    && string(&event["message"]["id"]).is_some()
                    && Self::accept(cx, out)
                {
                    update_model(cx, &event["message"]["model"], out);
                }
                if cx.phase == Phase::Accepted {
                    stream(&mut cx.items, &mut self.root_stream, event, out);
                }
            }
            Some("assistant") if Self::accept(cx, out) => {
                let message = &m["message"];
                update_model(cx, &message["model"], out);
                assistant(&mut cx.items, message, out);
                for part in elements(&message["content"]).filter(|part| part["type"] == "tool_use")
                {
                    let Some(tool) = string(&part["id"]) else {
                        continue;
                    };
                    self.root_tools.insert(tool.into());
                    if matches!(part["name"].as_str(), Some("Agent" | "Task")) {
                        self.register_child(tool, &part["input"], out);
                    } else if part["name"] == "SendMessage" {
                        self.resume_tools.insert(tool.into());
                    }
                    if let Some(events) = self.child_events.remove(tool) {
                        self.child_event_count -= events.len();
                        for event in events {
                            self.event(cx, &event, out);
                        }
                    }
                }
                if cx.stopping {
                    self.interrupt_children(out);
                }
            }
            Some("user") => {
                for result in
                    elements(&m["message"]["content"]).filter(|part| part["type"] == "tool_result")
                {
                    let Some(id) = string(&result["tool_use_id"]) else {
                        continue;
                    };
                    if self.resume_tools.remove(id) && result["is_error"] != true && !cx.stopping {
                        self.resume_child(&m["tool_use_result"], out);
                    }
                    if let Some(child) = self.children.get_mut(id).filter(|_| !cx.stopping) {
                        if result["is_error"] == true {
                            child.view.header(None, None, Some("Failed"), out);
                        } else if m["tool_use_result"]["status"] == "completed"
                            && !child.view.is_terminal()
                        {
                            child.view.header(None, None, Some("Done"), out);
                        }
                    }
                    if result["is_error"] == true
                        || !self.task_tools.values().any(|tool| tool == id)
                    {
                        tool_result(&mut cx.items, result, out);
                    } else {
                        media::emit(id, media::blocks(&result["content"]), out);
                    }
                }
            }
            Some("tool_use_summary") if cx.phase == Phase::Accepted => tool_summary(m, out),
            Some("system") => match m["subtype"].as_str() {
                Some("task_started" | "task_progress" | "task_notification" | "task_updated") => {
                    self.task(cx, m, out)
                }
                Some("status") => Self::mode(cx, &m["permissionMode"], out),
                _ => {}
            },
            Some("result") => {
                // A failed interrupt result does not confirm an unaccepted turn.
                if (!cx.stopping || failure(m, true).is_none()) && Self::accept(cx, out) {
                    if let Some(text) = string(&m["result"]).filter(|_| !cx.items.showed_text) {
                        cx.items.text("result", text, false, true, out);
                    }
                }
                if cx.stopping {
                    self.interrupt_children(out);
                }
                if cx.phase != Phase::Finished {
                    cx.finish(cx.stopping.then(|| "Turn stopped.".into()), out);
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

    fn defer_child(&mut self, tool: &str, m: &Value) {
        if self.child_event_count < EARLY_LIMIT {
            self.child_events
                .entry(tool.into())
                .or_default()
                .push(m.clone());
            self.child_event_count += 1;
        }
    }

    fn register_child(&mut self, tool: &str, input: &Value, out: &mut Vec<Action>) {
        let child = self
            .children
            .entry(tool.into())
            .or_insert_with(|| ClaudeChild {
                view: Child::new(tool),
                stream: MessageStream::default(),
                active_tools: HashSet::new(),
            });
        let name = string(&input["name"])
            .or_else(|| string(&input["description"]))
            .or_else(|| string(&input["subagent_type"]));
        let task = string(&input["prompt"]).or_else(|| string(&input["description"]));
        child.view.header(name, task, None, out);
    }

    fn interrupt_children(&mut self, out: &mut Vec<Action>) {
        for child in self.children.values_mut() {
            child.interrupt(out);
        }
    }

    fn resume_child(&mut self, result: &Value, out: &mut Vec<Action>) {
        if result["success"] != true {
            return;
        }
        if let Some(child) = string(&result["resumedAgentId"])
            .and_then(|agent| self.task_tools.get(agent))
            .and_then(|tool| self.children.get_mut(tool))
            .filter(|child| child.view.is_terminal())
        {
            child.view.header(None, None, Some("Running"), out);
        }
    }

    fn task(&mut self, cx: &mut Context, m: &Value, out: &mut Vec<Action>) {
        let Some(task) = string(&m["task_id"]) else {
            return;
        };
        let started = m["subtype"] == "task_started";
        let native_tool = string(&m["tool_use_id"]);
        if started {
            if let Some(tool) = native_tool {
                if !self.root_tools.contains(tool) {
                    self.defer_child(tool, m);
                    return;
                }
                if self
                    .task_tools
                    .get(task)
                    .is_some_and(|previous| previous != tool)
                {
                    return;
                }
                self.task_tools.insert(task.into(), tool.into());
            }
        }
        let Some(tool) = self.task_tools.get(task) else {
            return;
        };
        if native_tool.is_some_and(|native| native != tool) {
            return;
        }
        let child = self.children.get_mut(tool);
        let stopped_child = cx.stopping && child.is_some();
        let terminal = child.as_ref().is_some_and(|child| child.view.is_terminal());
        let state = match m["patch"]["status"]
            .as_str()
            .or_else(|| m["status"].as_str())
        {
            Some("completed") => Some("Done"),
            Some("failed") => Some("Failed"),
            Some("stopped" | "killed" | "interrupted" | "cancelled") => Some("Interrupted"),
            Some("paused") if !terminal => Some("Paused"),
            Some("running" | "pending") if !terminal => Some("Running"),
            _ if started && !terminal => Some("Running"),
            _ => None,
        }
        .filter(|_| !stopped_child);
        let detail = string(&m["summary"]).or_else(|| string(&m["patch"]["error"]));
        let label = if let Some(child) = child {
            if state.is_some() {
                child.view.header(None, None, state, out);
            }
            if let Some(detail) = detail {
                child.view.summary("task-summary", detail, out);
            }
            "Subagent"
        } else {
            "Task"
        };
        let name = string(&m["description"]).map(|name| format!("{label} · {name}"));
        let activity_state = match state {
            Some("Running") => "Working",
            Some("Paused") => "Waiting",
            Some(state) => state,
            None => return,
        };
        cx.items.activity(
            tool,
            name.as_deref(),
            detail.unwrap_or_default(),
            activity_state,
            out,
        );
    }
}

impl ClaudeChild {
    fn event(&mut self, m: &Value, stopping: bool, out: &mut Vec<Action>) {
        let start = out.len();
        match m["type"].as_str() {
            Some("stream_event") => {
                stream(&mut self.view.items, &mut self.stream, &m["event"], out)
            }
            Some("assistant") => assistant(&mut self.view.items, &m["message"], out),
            Some("user") => {
                for result in
                    elements(&m["message"]["content"]).filter(|part| part["type"] == "tool_result")
                {
                    tool_result(&mut self.view.items, result, out);
                }
            }
            _ => {}
        }
        if out.len() > start {
            for action in &out[start..] {
                let Action::Item { item, .. } = action else {
                    continue;
                };
                let Some(id) = string(&item["id"]).filter(|_| item["kind"] == "activity") else {
                    continue;
                };
                if is_terminal(str_or_empty(&item["state"])) {
                    self.active_tools.remove(id);
                } else {
                    self.active_tools.insert(id.into());
                }
            }
            self.view.route(&mut out[start..]);
            if stopping {
                self.interrupt(out);
            } else {
                self.view.started_by_activity(out);
            }
        }
    }

    fn interrupt(&mut self, out: &mut Vec<Action>) {
        if !self.view.is_terminal() {
            self.view.header(None, None, Some("Interrupted"), out);
        }
        let start = out.len();
        for id in self.active_tools.drain() {
            self.view.items.activity(&id, None, "", "Interrupted", out);
        }
        self.view.route(&mut out[start..]);
    }
}

fn stream(items: &mut Items, current: &mut MessageStream, event: &Value, out: &mut Vec<Action>) {
    match event["type"].as_str() {
        Some("message_start") if event["message"]["model"] != "<synthetic>" => {
            current.message = string(&event["message"]["id"]).map(str::to_owned);
            current.tool_blocks.clear();
        }
        Some("content_block_start" | "content_block_delta") => {
            let (Some(message), Some(index)) =
                (current.message.as_deref(), event["index"].as_u64())
            else {
                return;
            };
            let block = &event["content_block"];
            let delta = event["type"] == "content_block_delta";
            if !delta && block["type"] == "tool_use" {
                if let (Some(id), Some(name)) = (string(&block["id"]), string(&block["name"])) {
                    if !items.ended_activities.contains_key(id)
                        && !items.claude_tool_inputs.contains(id)
                    {
                        let label = tool_activity_label(name, &block["input"]);
                        current
                            .tool_blocks
                            .entry(index)
                            .or_insert_with(|| ToolBlock {
                                id: id.into(),
                                name: name.into(),
                                partial_input: Some(String::new()),
                            });
                        items.claude_tools.insert(id.into());
                        if items.activity_labels.contains_key(id) {
                            items.refine_activity_label(id, label, out);
                        } else {
                            items.update_activity(
                                id,
                                "Working",
                                ActivityDetails {
                                    title: Some(name),
                                    label: Some(label),
                                    ..Default::default()
                                },
                                out,
                            );
                        }
                    }
                }
                return;
            }
            if delta && event["delta"]["type"] == "input_json_delta" {
                if let (Some(block), Some(text)) = (
                    current.tool_blocks.get_mut(&index),
                    event["delta"]["partial_json"].as_str(),
                ) {
                    if !items.claude_tool_inputs.contains(&block.id) {
                        // The full assistant message can supply metadata for large
                        // inputs. Keep the separate label buffer bounded.
                        if let Some(input) = &mut block.partial_input {
                            if text.len() <= 64 * 1024 - input.len() {
                                input.push_str(text);
                            } else {
                                block.partial_input = None;
                            }
                        }
                        items.output_delta(&block.id, "activity", text, out);
                    }
                }
                return;
            }
            let text = if delta && event["delta"]["type"] == "text_delta" {
                event["delta"]["text"].as_str()
            } else if !delta && block["type"] == "text" {
                block["text"].as_str()
            } else {
                None
            };
            if let Some(text) = text {
                items.text(&format!("{message}:{index}"), text, delta, false, out);
            }
        }
        Some("content_block_stop") => {
            if let Some(block) = event["index"]
                .as_u64()
                .and_then(|index| current.tool_blocks.remove(&index))
            {
                if !items.ended_activities.contains_key(&block.id)
                    && !items.claude_tool_inputs.contains(&block.id)
                {
                    if let Some(input) = block
                        .partial_input
                        .as_deref()
                        .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    {
                        if block.name == "mcp__workspace_artifacts__capture_code_evidence" {
                            items.update_activity(
                                &block.id,
                                "Working",
                                ActivityDetails {
                                    capture_path: string(&input["path"]),
                                    ..Default::default()
                                },
                                out,
                            );
                        }
                        items.refine_activity_label(
                            &block.id,
                            tool_activity_label(&block.name, &input),
                            out,
                        );
                    }
                }
            }
        }
        Some("message_stop" | "message_start") => *current = MessageStream::default(),
        _ => {}
    }
}

fn tool_result(items: &mut Items, result: &Value, out: &mut Vec<Action>) {
    if let Some(id) = string(&result["tool_use_id"]).filter(|id| items.claude_tools.contains(*id)) {
        let state = if result["is_error"] == true {
            "Failed"
        } else {
            "Done"
        };
        if items.preview_tools.contains(id) && state == "Done" {
            items.activity(id, None, "", state, out);
            out.push(Action::Output {
                item_id: id.into(),
                output: crate::output_images::Output::Preview(
                    crate::preview_receipts::Completion::from_content(None, &result["content"]),
                ),
            });
        } else {
            let parts = media::blocks(&result["content"]);
            // A short text result can replace streamed input in place. Keep larger
            // results and mixed media as ordered parts so all content stays visible.
            let text = parts
                .iter()
                .map(|part| match &part.content {
                    crate::output_images::Content::Text(text) => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Option<Vec<_>>>()
                .map(|lines| lines.join("\n"));
            let text = text
                .filter(|text| text.encode_utf16().count() <= crate::chat_updates::OUTPUT_LIMIT);
            items.update_activity(
                id,
                state,
                ActivityDetails {
                    output: Some(text.as_deref().unwrap_or_default()),
                    ..Default::default()
                },
                out,
            );
            if text.is_none() {
                media::emit(id, parts, out);
            }
        }
    }
}

fn is_turn_message(m: &Value) -> bool {
    matches!(
        m["type"].as_str(),
        Some("assistant" | "stream_event" | "user" | "system" | "tool_use_summary")
    )
}

fn tool_summary(m: &Value, out: &mut Vec<Action>) {
    if let (Some(id), Some(summary)) = (string(&m["uuid"]), string(&m["summary"])) {
        progress_summary(format!("progress:{id}"), summary, out);
    }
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
    if root && m["type"] == "result" {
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

fn tool_activity_label(name: &str, input: &Value) -> ActivityLabel {
    let field = |key: &str| string(&input[key]);
    let (verb, target) = match name {
        "Read" => ("Reading", field("file_path")),
        "Grep" | "Glob" => ("Searching", field("pattern").or_else(|| field("path"))),
        "Edit" | "MultiEdit" | "Write" => ("Editing", field("file_path")),
        "NotebookEdit" => ("Editing", field("notebook_path")),
        "Bash" => ("Running", field("command")),
        "WebSearch" | "ToolSearch" => ("Searching", field("query")),
        "WebFetch" => ("Fetching", field("url")),
        "Agent" | "Task" => (
            "Starting",
            field("name")
                .or_else(|| field("description"))
                .or_else(|| field("subagent_type")),
        ),
        "Skill" => ("Loading", field("skill")),
        "SendMessage" => ("Messaging", field("to")),
        _ => ("Calling", Some(name)),
    };
    ActivityLabel::new(verb, target)
}

fn assistant(items: &mut Items, message: &Value, out: &mut Vec<Action>) {
    for (index, part) in elements(&message["content"]).enumerate() {
        match part["type"].as_str() {
            Some("text") => {
                if let Some(id) = string(&message["id"]) {
                    items.text(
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
                    items.claude_tools.insert(id.into());
                    if name == "mcp__workspace_artifacts__preview_diagram" {
                        items.preview_tools.insert(id.into());
                    }
                    let input = &part["input"];
                    if items.claude_tool_inputs.contains(id) {
                        if !items.ended_activities.contains_key(id) {
                            items.refine_activity_label(id, tool_activity_label(name, input), out);
                        }
                        continue;
                    }
                    let has_input = input.as_object().is_some_and(|input| !input.is_empty());
                    if has_input {
                        items.claude_tool_inputs.insert(id.into());
                    }
                    let (title, detail) = if matches!(name, "Agent" | "Task") {
                        (
                            format!(
                                "Subagent · {}",
                                string(&input["description"]).unwrap_or(name)
                            ),
                            str_or_empty(&input["prompt"]).to_owned(),
                        )
                    } else if name == "mcp__workspace_artifacts__preview_chat_visual"
                        || name == "mcp__workspace_artifacts__publish_chat_visual"
                    {
                        (
                            name.to_owned(),
                            str_or_empty(&input["visual"]["title"])
                                .chars()
                                .take(120)
                                .collect(),
                        )
                    } else {
                        (name.to_owned(), pretty(input))
                    };
                    items.update_activity(
                        id,
                        "Working",
                        ActivityDetails {
                            title: Some(&title),
                            detail: &detail,
                            output: has_input.then_some(""),
                            label: Some(tool_activity_label(name, input)),
                            capture_path: string(&input["path"]).filter(|_| {
                                name == "mcp__workspace_artifacts__capture_code_evidence"
                            }),
                        },
                        out,
                    );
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
        let Some(questions) = questions(&input["questions"]) else {
            out.push(control_error(id, "The user question is invalid."));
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
