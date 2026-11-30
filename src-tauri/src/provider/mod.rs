mod claude;
mod codex;
mod registry;

pub use registry::{catalog, ProviderKind};

#[cfg(test)]
#[path = "tests/replay.rs"]
mod tests;

use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Command,
};

const ARTIFACT_INSTRUCTIONS: &str = include_str!("../artifact-instructions.txt");

#[derive(Debug, PartialEq)]
pub enum Action {
    Write(Value),
    // Persist the delivery attempt before writing the first user prompt.
    Delivery,
    Identity(String),
    Commands(Value),
    Accepted,
    Item { item: Value, append: bool },
    Request(Value),
    RequestClosed(String),
    Settings(Value),
    // The harness explicitly rejected the prompt before accepting it.
    Rejected(String),
    Interrupted(String),
    Finished { error: Option<String> },
}

enum Adapter {
    Codex(codex::Codex),
    Claude(claude::Claude),
}

pub struct Provider {
    adapter: Adapter,
    context: Context,
}

impl Provider {
    pub fn new(
        kind: ProviderKind,
        cwd: PathBuf,
        thread_id: Option<String>,
        settings: Value,
    ) -> Result<Self, String> {
        if !settings.is_null() && !settings.is_object() {
            return Err("Invalid harness settings.".into());
        }
        if let Some(id) = thread_id.as_deref() {
            kind.validate_resume(id)?;
        }
        let mode = match &settings["permissionMode"] {
            Value::Null => None,
            Value::String(mode) if permission_modes(kind).iter().any(|(id, _)| id == mode) => {
                Some(mode.clone())
            }
            _ => return Err("This harness does not support the requested permission mode.".into()),
        };
        let adapter = match kind {
            ProviderKind::Codex => Adapter::Codex(codex::Codex::default()),
            ProviderKind::Claude => Adapter::Claude(claude::Claude::default()),
        };
        Ok(Self {
            adapter,
            context: Context {
                kind,
                cwd,
                expected_id: thread_id,
                requested_mode: mode,
                phase: Phase::Idle,
                stopping: false,
                identity: None,
                settings: Settings::default(),
                requests: HashMap::new(),
                seen_requests: HashSet::new(),
                items: Items::default(),
            },
        })
    }

    pub fn launch(
        &self,
        exe: &Path,
        app: &Path,
        db: &Path,
        session_id: &str,
        run_id: &str,
    ) -> Command {
        let mut cmd = Command::new(exe);
        cmd.current_dir(&self.context.cwd);
        let args = json!([
            "--artifact-mcp",
            db,
            self.context.kind.as_str(),
            session_id,
            run_id
        ]);
        match &self.adapter {
            Adapter::Codex(_) => codex::launch(&mut cmd, app, args),
            Adapter::Claude(_) => claude::launch(&mut cmd, &self.context, app, args),
        }
        cmd
    }

    pub fn start(&mut self, prompt: &str) -> Result<Vec<Action>, String> {
        if self.context.phase != Phase::Idle {
            return Err("This harness has already started a turn.".into());
        }
        self.context.phase = Phase::Starting;
        let mut out = Vec::new();
        match &mut self.adapter {
            Adapter::Codex(codex) => codex.start(prompt, &mut out),
            Adapter::Claude(claude) => claude.start(&mut self.context, prompt, &mut out),
        }
        Ok(out)
    }

    pub fn receive(&mut self, message: Value) -> Vec<Action> {
        let mut out = Vec::new();
        if matches!(self.context.phase, Phase::Idle | Phase::Finished) {
            return out;
        }
        match &mut self.adapter {
            Adapter::Codex(codex) => codex.receive(&mut self.context, message, &mut out),
            Adapter::Claude(claude) => claude.receive(&mut self.context, message, &mut out),
        }
        out
    }

    pub fn answer(&mut self, request_id: &str, answer: Value) -> Result<Vec<Action>, String> {
        let pending = self
            .context
            .requests
            .get(request_id)
            .filter(|_| !self.context.stopping)
            .ok_or("This harness request has already closed.")?;
        let reply = pending.reply(answer)?;
        self.context.requests.remove(request_id);
        Ok(vec![
            Action::Write(reply),
            Action::RequestClosed(request_id.into()),
        ])
    }

    pub fn interrupt(&mut self) -> Result<Vec<Action>, String> {
        let context = &mut self.context;
        let mut out = Vec::new();
        if context.stopping || matches!(context.phase, Phase::Idle | Phase::Finished) {
            return Ok(out);
        }
        context.stopping = true;
        context.close_requests(&mut out);
        if context.phase == Phase::Starting {
            context.finish(Some("Turn stopped.".into()), &mut out);
        } else {
            match &mut self.adapter {
                Adapter::Codex(codex) => codex.interrupt(context, &mut out),
                Adapter::Claude(claude) => claude.interrupt(&mut out),
            }
        }
        Ok(out)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Starting,
    Delivered,
    Accepted,
    Finished,
}

struct Context {
    kind: ProviderKind,
    cwd: PathBuf,
    expected_id: Option<String>,
    requested_mode: Option<String>,
    phase: Phase,
    stopping: bool,
    identity: Option<String>,
    settings: Settings,
    requests: HashMap<String, PendingRequest>,
    seen_requests: HashSet<String>,
    items: Items,
}

impl Context {
    fn deliver(&mut self, message: Value, out: &mut Vec<Action>) {
        if self.phase == Phase::Starting && !self.stopping {
            self.phase = Phase::Delivered;
            out.extend([Action::Delivery, Action::Write(message)]);
        }
    }

    fn verify_identity(&self, id: &str) -> Result<(), String> {
        self.kind.validate_resume(id)?;
        if let Some(expected) = self.expected_id.as_ref().or(self.identity.as_ref()) {
            if id != expected {
                return Err(match self.kind {
                    ProviderKind::Codex => "Codex opened a different thread. The original session could not be confirmed.",
                    ProviderKind::Claude => "Claude Code opened a different session. The original session could not be confirmed.",
                }.into());
            }
        }
        Ok(())
    }

    fn identify(&mut self, id: &str, out: &mut Vec<Action>) {
        if self.identity.is_none() {
            self.identity = Some(id.into());
            out.push(Action::Identity(id.into()));
        }
    }

    fn accept(&mut self, out: &mut Vec<Action>) {
        if self.phase == Phase::Delivered {
            self.phase = Phase::Accepted;
            out.push(Action::Accepted);
        }
    }

    fn finish(&mut self, error: Option<String>, out: &mut Vec<Action>) {
        self.end(Action::Finished { error }, out);
    }

    fn reject(&mut self, error: String, out: &mut Vec<Action>) {
        self.end(Action::Rejected(error), out);
    }

    fn end(&mut self, action: Action, out: &mut Vec<Action>) {
        self.phase = Phase::Finished;
        self.close_requests(out);
        out.push(action);
    }

    fn close_requests(&mut self, out: &mut Vec<Action>) {
        out.extend(
            self.requests
                .drain()
                .map(|(id, _)| Action::RequestClosed(id)),
        );
    }

    fn close_request(&mut self, native_id: &Value, out: &mut Vec<Action>) {
        if !native_id.is_string() && native_id.as_i64().is_none() {
            return;
        }
        let id = request_id(native_id);
        self.seen_requests.insert(id.clone());
        if self.requests.remove(&id).is_some() {
            out.push(Action::RequestClosed(id));
        }
    }

    fn request(
        &mut self,
        pending: PendingRequest,
        title: &str,
        detail: &str,
        out: &mut Vec<Action>,
    ) {
        let id = request_id(&pending.native_id);
        if !self.seen_requests.insert(id.clone()) {
            return;
        }
        let request = match &pending.response {
            Response::CodexQuestion(questions) | Response::ClaudeQuestion { questions, .. } => {
                json!({"id": id, "kind": "question", "title": title, "detail": detail,
                    "allow": true, "questions": questions.iter().map(|q| &q.display).collect::<Vec<_>>()})
            }
            _ if self.stopping => {
                if let Ok(reply) = pending.reply(Value::Bool(false)) {
                    out.push(Action::Write(reply));
                }
                return;
            }
            _ => json!({"id": id, "kind":"approval", "title":title, "detail":detail,
                "allow": !matches!(pending.response, Response::CodexDecision { allow: false, .. })}),
        };
        if !self.stopping {
            self.requests.insert(id, pending);
            out.push(Action::Request(request));
        }
    }

    fn settings(&self, out: &mut Vec<Action>) {
        let s = &self.settings;
        let options: Vec<_> = s
            .options
            .iter()
            .map(|(value, label)| json!({"value":value,"label":label}))
            .collect();
        out.push(Action::Settings(json!({
            "model": s.model, "permissionMode": s.mode, "permissionOptions": options,
            "sandbox": s.sandbox, "approvalReviewer": s.reviewer
        })));
    }
}

#[derive(Default)]
struct Settings {
    model: Option<String>,
    mode: Option<String>,
    options: Vec<(&'static str, &'static str)>,
    sandbox: Option<String>,
    reviewer: Option<String>,
}

fn permission_modes(kind: ProviderKind) -> &'static [(&'static str, &'static str)] {
    match kind {
        ProviderKind::Codex => &[
            ("untrusted", "Ask for untrusted actions"),
            ("on-request", "Ask when requested"),
        ],
        ProviderKind::Claude => &[("default", "Default"), ("plan", "Plan mode")],
    }
}

fn request_id(native_id: &Value) -> String {
    format!("request-{native_id}")
}

struct PendingRequest {
    native_id: Value,
    response: Response,
}

enum Response {
    CodexDecision {
        allow: bool,
        reject: &'static str,
    },
    CodexPermissions(Value),
    CodexQuestion(Vec<Question>),
    ClaudeTool(Value),
    ClaudeQuestion {
        input: Value,
        questions: Vec<Question>,
    },
}

impl PendingRequest {
    fn reply(&self, answer: Value) -> Result<Value, String> {
        let id = &self.native_id;
        match &self.response {
            Response::CodexDecision { allow, reject } => {
                let decision = match approval(&answer)? {
                    true if *allow => "accept",
                    true => {
                        return Err("The harness only allows declining this request here.".into())
                    }
                    false => reject,
                };
                Ok(json!({"id":id,"result":{"decision":decision}}))
            }
            Response::CodexPermissions(permissions) => {
                let grant = if approval(&answer)? {
                    permissions.clone()
                } else {
                    json!({})
                };
                Ok(json!({"id":id,"result":{"permissions":grant,"scope":"turn"}}))
            }
            Response::CodexQuestion(questions) => {
                let responses: Map<_, _> = answers(questions, &answer)?
                    .into_iter()
                    .map(|(key, value)| (key, json!({"answers":[value]})))
                    .collect();
                Ok(json!({"id":id,"result":{"answers":responses}}))
            }
            Response::ClaudeTool(input) => Ok(claude_reply(
                id,
                if approval(&answer)? {
                    json!({"behavior":"allow","updatedInput":input})
                } else {
                    json!({"behavior":"deny","message":"Declined by user"})
                },
            )),
            Response::ClaudeQuestion { input, questions } => {
                let mut updated_input = input.clone();
                updated_input["answers"] = json!(answers(questions, &answer)?);
                Ok(claude_reply(
                    id,
                    json!({"behavior":"allow","updatedInput":updated_input}),
                ))
            }
        }
    }
}

fn claude_reply(id: &Value, response: Value) -> Value {
    json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":response}})
}

fn approval(answer: &Value) -> Result<bool, String> {
    answer
        .as_bool()
        .ok_or_else(|| "Choose whether to allow or decline the request.".into())
}

struct Question {
    id: String,
    native_key: String,
    display: Value,
}

fn questions(raw: &Value, kind: ProviderKind) -> Option<Vec<Question>> {
    let mut seen = HashSet::new();
    let questions = raw.as_array()?;
    if questions.is_empty() {
        return None;
    }
    questions.iter().enumerate().map(|(index, question)| {
        let text = string(&question["question"])?;
        let (id, native_key) = match kind {
            ProviderKind::Codex => {
                let id = string(&question["id"])?;
                (id.to_owned(), id.to_owned())
            }
            ProviderKind::Claude => ((index + 1).to_string(), text.to_owned()),
        };
        if !seen.insert(native_key.clone()) {
            return None;
        }
        let options: Vec<_> = elements(&question["options"]).filter_map(|option| {
            Some(json!({"label":string(&option["label"])?, "description":str_or_empty(&option["description"])}))
        }).collect();
        let display = json!({"id":id, "question":text, "header":str_or_empty(&question["header"]),
            "options":options, "isOther":kind == ProviderKind::Claude || question["isOther"] == true,
            "isSecret":question["isSecret"] == true,
            "multiSelect":kind == ProviderKind::Claude && question["multiSelect"] == true});
        Some(Question { id, native_key, display })
    }).collect()
}

fn answers(questions: &[Question], answer: &Value) -> Result<HashMap<String, String>, String> {
    questions
        .iter()
        .map(|question| {
            let value = &answer[&question.id];
            let parts = match value {
                Value::Array(values) if question.display["multiSelect"] == true => {
                    values.iter().map(string).collect::<Option<Vec<_>>>()
                }
                _ => string(value).map(|text| vec![text]),
            }
            .filter(|parts| !parts.is_empty())
            .ok_or("Answer every question before sending.")?;
            let options = &question.display["options"];
            if question.display["isOther"] == false
                && elements(options).next().is_some()
                && parts
                    .iter()
                    .any(|part| !elements(options).any(|option| option["label"] == *part))
            {
                return Err("Choose one of the listed answers.".into());
            }
            Ok((question.native_key.clone(), parts.join(", ")))
        })
        .collect()
}

#[derive(Default)]
struct Items {
    complete_text: HashSet<String>,
    showed_text: bool,
    ended_activities: HashMap<String, String>,
    completed_activity_details: HashSet<String>,
}

impl Items {
    fn text(&mut self, id: &str, text: &str, append: bool, complete: bool, out: &mut Vec<Action>) {
        if self.complete_text.contains(id) {
            return;
        }
        if complete {
            self.complete_text.insert(id.into());
        }
        if text.is_empty() {
            return;
        }
        self.showed_text = true;
        out.push(Action::Item {
            item: json!({"id":id,"kind":"assistant","text":text}),
            append,
        });
    }

    fn activity(
        &mut self,
        id: &str,
        title: Option<&str>,
        detail: &str,
        state: &str,
        out: &mut Vec<Action>,
    ) {
        let preserve_details = !is_terminal(state) && self.completed_activity_details.contains(id);
        let state = match self.ended_activities.get(id) {
            Some(ended) if !is_terminal(state) => ended,
            _ => state,
        }
        .to_owned();
        if is_terminal(&state) {
            self.ended_activities.insert(id.into(), state.clone());
            if !detail.is_empty() {
                self.completed_activity_details.insert(id.into());
            }
        }
        let mut item = json!({"id":id,"kind":"activity","state":state});
        if let Some(title) = title {
            item["title"] = json!(title);
        }
        if !detail.is_empty() && !preserve_details {
            item["detail"] = json!(detail);
        }
        out.push(Action::Item {
            item,
            append: false,
        });
    }
}

fn is_terminal(state: &str) -> bool {
    matches!(
        state,
        "Done" | "Failed" | "Declined" | "Interrupted" | "Unsupported"
    )
}

fn string(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty())
}

fn str_or_empty(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn elements(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}

fn join_details<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    parts
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
