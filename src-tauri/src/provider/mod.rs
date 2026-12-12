mod claude;
mod codex;
mod investigation;
pub(crate) use investigation::investigate;
#[cfg(test)]
mod fixture_adapter;
pub(crate) mod media;
pub(crate) use codex::{
    child_parent as codex_child_parent, history_generation as codex_history_generation,
    history_parts as codex_history_parts,
};
mod registry;
mod subagent;
pub(crate) mod title_gen;

pub use registry::{catalog, ProviderKind, SteerMode};

#[cfg(test)]
#[path = "tests/replay.rs"]
mod tests;

use registry::{Registration, SessionDiscovery};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Command,
    time::Instant,
};
use subagent::Child;

const ARTIFACT_INSTRUCTIONS: &str = include_str!("../artifact-instructions.txt");

#[derive(Debug, PartialEq)]
pub enum Action {
    Write(Value),
    // Persist the delivery attempt before writing the first user prompt.
    Delivery,
    Identity(String),
    Commands(Value),
    Accepted,
    SteerAccepted {
        id: String,
    },
    SteerRejected {
        id: String,
        reason: String,
        retry_as_next_turn: bool,
    },
    Item {
        item: Value,
        append: bool,
    },
    Output {
        item_id: String,
        output: crate::output_images::Output,
    },
    Request(Value),
    RequestClosed(String),
    Settings(Value),
    // The harness explicitly rejected the prompt before accepting it.
    Rejected(String),
    // The model can be refused even after Codex acknowledges turn/start.
    ModelRejected {
        error: String,
        skills: Vec<SkillInput>,
    },
    Interrupted(String),
    Finished {
        error: Option<String>,
    },
}

// Adapters own native messages. Context tracks the shared turn and request lifecycle.
trait Adapter: Send {
    fn launch(&self, cmd: &mut Command, context: &Context, app: &Path, artifact_args: Value);
    fn start(&mut self, context: &mut Context, prompt: &str, out: &mut Vec<Action>);
    fn receive(&mut self, context: &mut Context, message: Value, out: &mut Vec<Action>);
    fn interrupt(&mut self, context: &Context, out: &mut Vec<Action>);
    fn settle_deadline(&self) -> Option<Instant> {
        None
    }
    fn settle(&mut self, _context: &mut Context, _out: &mut Vec<Action>) {}
    fn flush_output(&mut self, _out: &mut Vec<Action>) {}

    fn steer(
        &mut self,
        _cx: &mut Context,
        _steer: SteerInput,
        _out: &mut Vec<Action>,
    ) -> Result<(), String> {
        Err("This harness does not support mid-turn steering.".into())
    }
}

pub struct Provider {
    adapter: Box<dyn Adapter>,
    context: Context,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SkillInput {
    pub name: String,
    pub path: String,
}

pub struct SteerInput {
    pub id: String,
    pub prompt: String,
    pub images: Vec<crate::session_images::Image>,
    pub skills: Vec<SkillInput>,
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
        let registration = kind.registration();
        let model = match &settings["model"] {
            Value::Null => None,
            Value::String(model) if is_native_default_model(model) => None,
            Value::String(model) if valid_model(model) => Some(model.clone()),
            _ => {
                return Err(
                    "Choose a model listed by the harness or use its native setting.".into(),
                )
            }
        };
        let effort = match &settings["effort"] {
            Value::Null => None,
            Value::String(effort) if is_native_default_effort(effort) => None,
            Value::String(effort) if valid_effort(effort) => Some(effort.clone()),
            _ => {
                return Err("Choose a supported reasoning effort or use the native setting.".into())
            }
        };
        let mode = match &settings["permissionMode"] {
            Value::Null => None,
            Value::String(mode)
                if registration
                    .permission_modes
                    .iter()
                    .any(|(id, _)| id == mode) =>
            {
                Some(mode.clone())
            }
            _ => return Err("This harness does not support the requested permission mode.".into()),
        };
        Ok(Self {
            adapter: (registration.adapter)(),
            context: Context {
                kind,
                private: false,
                cwd,
                expected_id: thread_id,
                requested_model: model,
                requested_effort: effort,
                requested_mode: mode,
                phase: Phase::Idle,
                stopping: false,
                identity: None,
                settings: Settings::default(),
                requests: HashMap::new(),
                seen_requests: HashSet::new(),
                items: Items::default(),
                images: Vec::new(),
                skills: Vec::new(),
            },
        })
    }

    pub fn with_images(mut self, images: Vec<crate::session_images::Image>) -> Self {
        self.context.images = images;
        self
    }

    pub fn with_skills(mut self, skills: Vec<SkillInput>) -> Self {
        self.context.skills = skills;
        self
    }

    pub fn launch(
        &self,
        exe: &Path,
        app: &Path,
        db: &Path,
        session_id: &str,
        run_id: &str,
    ) -> Command {
        let mut cmd = crate::workspace::provider_command(exe);
        cmd.current_dir(&self.context.cwd);
        let args = json!([
            "--artifact-mcp",
            db,
            self.context.kind.as_str(),
            session_id,
            run_id,
            self.context.cwd
        ]);
        self.adapter.launch(&mut cmd, &self.context, app, args);
        cmd
    }

    pub fn start(&mut self, prompt: &str) -> Result<Vec<Action>, String> {
        if self.context.phase != Phase::Idle {
            return Err("This harness has already started a turn.".into());
        }
        self.context.phase = Phase::Starting;
        let mut out = Vec::new();
        self.adapter.start(&mut self.context, prompt, &mut out);
        Ok(out)
    }

    pub fn receive(&mut self, message: Value) -> Vec<Action> {
        let mut out = Vec::new();
        if matches!(self.context.phase, Phase::Idle | Phase::Finished) {
            return out;
        }
        self.adapter.receive(&mut self.context, message, &mut out);
        out
    }

    pub fn settle_deadline(&self) -> Option<Instant> {
        self.adapter.settle_deadline()
    }

    pub fn settle(&mut self) -> Vec<Action> {
        let mut out = Vec::new();
        self.adapter.settle(&mut self.context, &mut out);
        out
    }

    pub fn flush_output(&mut self) -> Vec<Action> {
        let mut out = Vec::new();
        self.adapter.flush_output(&mut out);
        out
    }

    pub fn answer(&mut self, request_id: &str, answer: Value) -> Result<Vec<Action>, String> {
        let pending = self
            .context
            .requests
            .get(request_id)
            .filter(|_| !self.context.stopping)
            .ok_or("This harness request has already closed.")?;
        let reply = pending(answer)?;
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
        } else if self.adapter.settle_deadline().is_some() {
            self.adapter.settle(context, &mut out);
        } else {
            self.adapter.interrupt(context, &mut out);
        }
        Ok(out)
    }

    pub fn steer(&mut self, steer: SteerInput) -> Result<Vec<Action>, String> {
        let cx = &mut self.context;
        if cx.stopping {
            return Err("This turn is stopping.".into());
        }
        if !cx.requests.is_empty() {
            return Err("Answer the pending request before steering.".into());
        }
        if cx.phase != Phase::Accepted {
            return Err("The agent needs to accept a turn before it can be steered.".into());
        }
        let mut out = Vec::new();
        self.adapter.steer(cx, steer, &mut out)?;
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
    private: bool,
    cwd: PathBuf,
    expected_id: Option<String>,
    requested_model: Option<String>,
    requested_effort: Option<String>,
    requested_mode: Option<String>,
    phase: Phase,
    stopping: bool,
    identity: Option<String>,
    settings: Settings,
    requests: HashMap<String, Reply>,
    seen_requests: HashSet<String>,
    items: Items,
    images: Vec<crate::session_images::Image>,
    skills: Vec<SkillInput>,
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
                return Err(self.kind.registration().different_session.into());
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

    fn approve(
        &mut self,
        native_id: &Value,
        approval: Approval<'_>,
        encode: impl Fn(&Value, bool) -> Value + Send + 'static,
        out: &mut Vec<Action>,
    ) {
        let Approval {
            title,
            detail,
            allow,
        } = approval;
        let id = native_id.clone();
        let reply = Box::new(move |answer: Value| {
            let allowed = answer
                .as_bool()
                .ok_or("Choose whether to allow or decline the request.")?;
            if allowed && !allow {
                return Err("The harness only allows declining this request here.".into());
            }
            Ok(encode(&id, allowed))
        });
        self.request(
            native_id,
            json!({"kind":"approval","title":title,"detail":detail,"allow":allow}),
            reply,
            out,
        );
    }

    fn ask(
        &mut self,
        native_id: &Value,
        questions: Vec<Question>,
        encode: impl Fn(&Value, &[Question], &Value) -> Result<Value, String> + Send + 'static,
        out: &mut Vec<Action>,
    ) {
        let display = json!({"kind":"question","title":"Agent question","detail":"",
            "allow":true,"questions":questions});
        let id = native_id.clone();
        let reply = Box::new(move |answer| encode(&id, &questions, &answer));
        self.request(native_id, display, reply, out);
    }

    fn request(
        &mut self,
        native_id: &Value,
        mut display: Value,
        reply: Reply,
        out: &mut Vec<Action>,
    ) {
        let id = request_id(native_id);
        if !self.seen_requests.insert(id.clone()) {
            return;
        }
        if self.stopping {
            if display["kind"] == "approval" {
                if let Ok(reply) = reply(Value::Bool(false)) {
                    out.push(Action::Write(reply));
                }
            }
            return;
        }
        display["id"] = json!(id);
        self.requests.insert(id, reply);
        out.push(Action::Request(display));
    }

    fn permission_modes(&self) -> &'static [(&'static str, &'static str)] {
        self.kind.registration().permission_modes
    }

    fn setting_recovery(&self, error: String) -> String {
        let detail = error.to_ascii_lowercase();
        let recovery = if self.requested_model.is_some() && detail.contains("model") {
            "Default under Model"
        } else if self.requested_mode.is_some()
            && (detail.contains("approval polic") || detail.contains("permission mode"))
        {
            "Native default under Permissions"
        } else {
            return error;
        };
        format!("{error}\nChoose {recovery} in Agent settings before sending another message.")
    }

    fn settings(&self, out: &mut Vec<Action>) {
        let s = &self.settings;
        out.push(Action::Settings(json!({
            "harness": self.kind.as_str(),
            "model": s.model, "effort": s.effort, "permissionMode": s.mode, "permissionOptions": mode_options(&s.options),
            "sandbox": s.sandbox, "approvalReviewer": s.reviewer
        })));
    }
}

pub(crate) fn is_native_default_model(value: &str) -> bool {
    let value = value.trim();
    value.is_empty() || value.eq_ignore_ascii_case("default") || value.eq_ignore_ascii_case("auto")
}

pub(crate) fn is_native_default_effort(value: &str) -> bool {
    is_native_default_model(value)
}

pub(crate) fn valid_effort(effort: &str) -> bool {
    matches!(
        effort,
        "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    )
}

pub(crate) fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 256
        && !model.starts_with('-')
        && !model.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn model_option(value: &Value, label: &Value, resolved: &Value) -> Option<Value> {
    let value =
        string(value).filter(|value| valid_model(value) && !is_native_default_model(value))?;
    Some(
        json!({"value":value,"label":string(label).unwrap_or(value),"resolvedModel":string(resolved)}),
    )
}

fn mode_options(modes: &[(&str, &str)]) -> Vec<Value> {
    modes
        .iter()
        .map(|(value, label)| json!({"value":value,"label":label}))
        .collect()
}

#[derive(Default)]
struct Settings {
    model: Option<String>,
    effort: Option<String>,
    mode: Option<String>,
    options: Vec<(&'static str, &'static str)>,
    sandbox: Option<String>,
    reviewer: Option<String>,
}

fn request_id(native_id: &Value) -> String {
    format!("request-{native_id}")
}

type Reply = Box<dyn Fn(Value) -> Result<Value, String> + Send>;

struct Approval<'a> {
    title: &'a str,
    detail: &'a str,
    allow: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Question {
    id: String,
    question: String,
    header: String,
    options: Vec<Choice>,
    is_other: bool,
    is_secret: bool,
    multi_select: bool,
}

#[derive(Serialize)]
struct Choice {
    label: String,
    description: String,
}

impl Question {
    fn answer(&self, answer: &Value) -> Result<String, String> {
        let value = &answer[&self.id];
        let parts = match value {
            Value::Array(values) if self.multi_select => {
                values.iter().map(string).collect::<Option<Vec<_>>>()
            }
            _ => string(value).map(|text| vec![text]),
        }
        .filter(|parts| !parts.is_empty())
        .ok_or("Answer every question before sending.")?;
        if !self.is_other
            && !self.options.is_empty()
            && parts
                .iter()
                .any(|part| !self.options.iter().any(|option| option.label == *part))
        {
            return Err("Choose one of the listed answers.".into());
        }
        Ok(parts.join(", "))
    }
}

fn choices(raw: &Value) -> Vec<Choice> {
    elements(raw)
        .filter_map(|option| {
            Some(Choice {
                label: string(&option["label"])?.into(),
                description: str_or_empty(&option["description"]).into(),
            })
        })
        .collect()
}

#[derive(Default)]
struct Items {
    complete_text: HashSet<String>,
    showed_text: bool,
    ended_activities: HashMap<String, String>,
    completed_activity_details: HashSet<String>,
    activity_labels: HashMap<String, ActivityLabel>,
    streaming_activity: HashSet<String>,
    completed_summaries: HashSet<String>,
    preview_tools: HashSet<String>,
    claude_tools: HashSet<String>,
    claude_tool_inputs: HashSet<String>,
}

#[derive(Serialize)]
struct ActivityLabel {
    verb: &'static str,
    target: String,
    #[serde(skip)]
    structured: bool,
}

impl ActivityLabel {
    fn new(verb: &'static str, target: Option<&str>) -> Self {
        let mut lines = target
            .unwrap_or_default()
            .trim()
            .split(['\r', '\n', '\u{85}', '\u{2028}', '\u{2029}']);
        let mut chars = lines.next().unwrap_or_default().trim().chars();
        let mut target: String = chars
            .by_ref()
            .take(80)
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect();
        if chars.next().is_some() || lines.next().is_some() {
            target.push('…');
        }
        Self {
            verb,
            target,
            structured: false,
        }
    }

    fn structured(verb: &'static str, target: Option<&str>) -> Self {
        Self {
            structured: true,
            ..Self::new(verb, target)
        }
    }

    fn specificity(&self) -> (bool, bool) {
        (self.structured, !self.target.is_empty())
    }
}

#[derive(Default)]
struct ActivityDetails<'a> {
    title: Option<&'a str>,
    detail: &'a str,
    output: Option<&'a str>,
    label: Option<ActivityLabel>,
    capture_path: Option<&'a str>,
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
        self.update_activity(
            id,
            state,
            ActivityDetails {
                title,
                detail,
                ..Default::default()
            },
            out,
        );
    }

    fn update_activity(
        &mut self,
        id: &str,
        state: &str,
        ActivityDetails {
            title,
            detail,
            output,
            label,
            capture_path,
        }: ActivityDetails<'_>,
        out: &mut Vec<Action>,
    ) {
        let late_start = self.ended_activities.contains_key(id) && !is_terminal(state);
        let preserve_details = !is_terminal(state) && self.completed_activity_details.contains(id);
        let state = match self.ended_activities.get(id) {
            Some(ended) if !is_terminal(state) => ended,
            _ => state,
        }
        .to_owned();
        if is_terminal(&state) {
            self.ended_activities.insert(id.into(), state.clone());
            self.streaming_activity.remove(id);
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
        if let Some(path) = capture_path {
            item["capturePath"] = json!(path.chars().take(1024).collect::<String>());
        }
        if let Some(output) = output.filter(|_| !late_start) {
            replace_output(&mut item, output);
        }
        if let Some(update) = label.and_then(|label| self.activity_label_update(id, label)) {
            item["activityLabel"] = update;
        }
        out.push(Action::Item {
            item,
            append: false,
        });
    }

    fn refine_activity_label(&mut self, id: &str, label: ActivityLabel, out: &mut Vec<Action>) {
        if let Some(label) = self.activity_label_update(id, label) {
            out.push(Action::Item {
                item: json!({"id":id,"kind":"activity","activityLabel":label}),
                append: false,
            });
        }
    }

    fn activity_label_update(&mut self, id: &str, label: ActivityLabel) -> Option<Value> {
        // Sparse or replayed frames can carry less context than an earlier one.
        if self
            .activity_labels
            .get(id)
            .is_some_and(|previous| label.specificity() <= previous.specificity())
        {
            return None;
        }
        let value = json!(label);
        self.activity_labels.insert(id.into(), label);
        Some(value)
    }

    fn output_delta(&self, id: &str, kind: &str, delta: &str, out: &mut Vec<Action>) {
        if !delta.is_empty() && !self.ended_activities.contains_key(id) {
            let mut item = json!({"id":id,"kind":kind,"state":"Working"});
            replace_output(&mut item, delta);
            out.push(Action::Item { item, append: true });
        }
    }
}

fn replace_output(item: &mut Value, text: &str) {
    use crate::chat_updates::{output_tail, OUTPUT_LIMIT};
    let tail = output_tail(text, OUTPUT_LIMIT);
    item["output"] = json!(tail);
    item["outputTruncated"] = json!(tail.len() < text.len());
}

fn progress_summary(id: String, summary: &str, out: &mut Vec<Action>) {
    let mut item = json!({"id":id,"kind":"progress","state":"Done"});
    replace_output(&mut item, summary);
    out.push(Action::Item {
        item,
        append: false,
    });
}

fn is_terminal(state: &str) -> bool {
    matches!(
        state,
        "Done" | "Failed" | "Declined" | "Interrupted" | "Unsupported" | "Ended"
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
