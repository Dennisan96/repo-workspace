use crate::{
    harness,
    provider::{Action, Provider, SkillInput, SteerInput},
    session_images::Image,
    session_store::{self, Snapshot, Status},
    trace,
};
use anyhow::{anyhow, Context, Result};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    fs::File,
    io::Write,
    path::{Path, PathBuf},
    process::{ChildStdin, Command},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const STREAM_FLUSH: Duration = Duration::from_millis(80);
const STOP_GRACE: Duration = Duration::from_millis(800);
const CONTROL_WAIT: Duration = Duration::from_secs(5);

pub enum Control {
    Answer {
        id: String,
        answer: Value,
    },
    Stop,
    #[allow(dead_code)] // Wired to the workspace command in the integration branch.
    StopForSteer,
    #[allow(dead_code)] // Wired to the workspace command in the integration branch.
    Steer {
        target_run_id: String,
        id: String,
        prompt: String,
        user_item: Value,
        images: Vec<Image>,
        skills: Vec<SkillInput>,
    },
}

enum Event {
    Message(Value),
    Exited(String),
    Control(Control, SyncSender<Result<Snapshot, String>>),
    Shutdown,
}

#[derive(Clone)]
pub struct Controller(SyncSender<Event>);

impl Controller {
    pub fn send(&self, control: Control) -> Result<Snapshot> {
        let (reply, response) = mpsc::sync_channel(1);
        self.0
            .try_send(Event::Control(control, reply))
            .map_err(|error| {
                anyhow!(match error {
                    TrySendError::Full(_) => "The agent is busy. Try again shortly.",
                    TrySendError::Disconnected(_) => "This turn has ended.",
                })
            })?;
        response
            .recv_timeout(CONTROL_WAIT)
            .map_err(|_| anyhow!("The agent has not confirmed the request. Refresh its status."))?
            .map_err(|error| anyhow!(error))
    }
}

pub struct Handle {
    controller: Controller,
    shutdown: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    pub run_id: String,
}

impl Handle {
    pub fn running(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
    }

    pub fn controller(&self) -> Controller {
        self.controller.clone()
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        let _ = self.controller.0.try_send(Event::Shutdown);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub struct Start {
    pub db: Connection,
    pub root: PathBuf,
    pub folder: PathBuf,
    pub identity: String,
    pub session: String,
    pub harness: String,
    pub external: bool,
    pub prompt: String,
    pub provider: Provider,
    pub command: Result<Command>,
    pub snapshot: Snapshot,
    pub claims: (File, Option<File>),
    pub after_turn: Option<Box<dyn FnOnce() + Send>>,
}

pub fn start(start: Start) -> Result<Handle> {
    let run_id = start
        .snapshot
        .turn
        .as_ref()
        .expect("claimed turn")
        .run_id
        .clone();
    let (events, receiver) = mpsc::sync_channel(64);
    let worker_events = events.clone();
    let shutdown = Arc::new(AtomicBool::new(false));
    let worker_shutdown = Arc::clone(&shutdown);
    let worker = thread::Builder::new()
        .name("agent-turn".into())
        .spawn(move || {
            if let Err(error) = run(start, worker_events, receiver, worker_shutdown) {
                eprintln!("Agent turn could not save state: {error}");
            }
        })?;
    Ok(Handle {
        controller: Controller(events),
        shutdown,
        worker: Some(worker),
        run_id,
    })
}

fn run(
    start: Start,
    events: SyncSender<Event>,
    receiver: Receiver<Event>,
    shutdown: Arc<AtomicBool>,
) -> Result<()> {
    let Start {
        db,
        root,
        session,
        harness,
        external,
        prompt,
        provider,
        command,
        snapshot,
        claims,
        after_turn,
        folder,
        identity,
    } = start;
    let run_id = snapshot.turn.as_ref().expect("claimed turn").run_id.clone();
    let mut worker = Worker {
        db,
        session,
        run_id,
        harness,
        external,
        provider,
        saved: snapshot.clone(),
        snapshot,
        text_flush: None,
        process: None,
        tools: None,
        writer: None,
        stopping: None,
        pending_steer_item: None,
        trace: None,
    };
    // Keep the claim through both child teardown (including error paths) and persistence.
    let command = crate::workspace::require_folder(&folder, &identity).and(command);
    let result = worker.run(&root, command, &prompt, &events, &receiver, &shutdown);
    drop(worker);
    drop(claims);
    if !shutdown.load(Ordering::Acquire) {
        if let Some(after_turn) = after_turn {
            // The next turn replaces and joins this worker's handle.
            thread::spawn(after_turn);
        }
    }
    result
}

struct Worker {
    db: Connection,
    session: String,
    run_id: String,
    harness: String,
    external: bool,
    provider: Provider,
    saved: Snapshot,
    snapshot: Snapshot,
    text_flush: Option<Instant>,
    process: Option<harness::Process>,
    tools: Option<session_store::ToolLease>,
    writer: Option<SyncSender<Value>>,
    stopping: Option<Instant>,
    pending_steer_item: Option<Value>,
    trace: Option<trace::Trace>,
}

impl Worker {
    fn run(
        &mut self,
        root: &Path,
        command: Result<Command>,
        prompt: &str,
        events: &SyncSender<Event>,
        receiver: &Receiver<Event>,
        shutdown: &AtomicBool,
    ) -> Result<()> {
        let trace = trace::Trace::new(root, &self.session, Some(&self.run_id)).ok();
        if let Some(trace) = &trace {
            trace.note("harness.start", json!({"harness": self.harness}));
        }
        self.trace = trace;
        if shutdown.load(Ordering::Acquire) {
            return self.lost("The workspace quit before the agent started.".into());
        }
        let output = events.clone();
        let process = command.and_then(|command| {
            self.tools = Some(session_store::ToolLease::acquire(root, &self.run_id)?);
            harness::spawn(command, move |event| {
                let event = match event {
                    harness::Output::Message(message) => Event::Message(message),
                    harness::Output::Exited(error) => Event::Exited(error),
                };
                output.send(event).context("The agent turn has closed")
            })
        });
        let actions = match process {
            Ok((process, writer)) => {
                self.process = Some(process);
                self.writer = Some(start_writer(writer, events.clone(), self.trace.clone()));
                self.provider.start(prompt).map_err(|error| anyhow!(error))
            }
            Err(error) => Err(error),
        };
        match actions {
            Ok(actions) => self.apply(actions)?,
            Err(error) => {
                self.snapshot
                    .finish(Status::Failed, Some(error.to_string()));
                return self.commit();
            }
        }
        while self.snapshot.active() {
            if shutdown.load(Ordering::Acquire) {
                return self.lost("The workspace quit before the agent finished.".into());
            }
            let now = Instant::now();
            if self.stopping.is_some_and(|deadline| now >= deadline) {
                return self.lost("Turn stopped.".into());
            }
            if self.text_flush.is_some_and(|deadline| now >= deadline) {
                self.commit()?;
            }
            let deadline = self.stopping.into_iter().chain(self.text_flush).min();
            let event = match deadline {
                Some(deadline) => {
                    match receiver.recv_timeout(deadline.saturating_duration_since(now)) {
                        Ok(event) => event,
                        Err(RecvTimeoutError::Timeout) => continue,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
                None => match receiver.recv() {
                    Ok(event) => event,
                    Err(_) => break,
                },
            };
            match event {
                Event::Message(message) => {
                    if let Some(trace) = &self.trace {
                        trace.wire("harness.receive", &message);
                    }
                    let actions = self.provider.receive(message);
                    self.apply(actions)?;
                }
                Event::Exited(error) => {
                    let error = match (self.stopping.is_some(), error.is_empty()) {
                        (true, _) => "Turn stopped.".into(),
                        (false, true) => "The agent disconnected before finishing.".into(),
                        (false, false) => error,
                    };
                    return self.lost(error);
                }
                Event::Control(control, response) => {
                    if self.text_flush.is_some() {
                        self.commit()?;
                    }
                    match self.control(control) {
                        Ok(actions) => {
                            self.apply(actions)?;
                            let _ = response.send(Ok(self.snapshot.clone()));
                        }
                        Err(error) => {
                            let _ = response.send(Err(error));
                        }
                    }
                }
                Event::Shutdown => {
                    return self.lost("The workspace quit before the agent finished.".into())
                }
            }
        }
        Ok(())
    }

    fn control(&mut self, control: Control) -> Result<Vec<Action>, String> {
        match control {
            Control::Answer { id, answer } => self.provider.answer(&id, answer),
            Control::Stop | Control::StopForSteer => {
                let for_steer = matches!(control, Control::StopForSteer);
                if for_steer && self.stopping.is_some() {
                    return Err("This turn is stopping.".into());
                }
                if self.stopping.is_none() {
                    let turn = self.snapshot.turn_mut();
                    if for_steer && turn.state == Status::AwaitingInput {
                        return Err("Answer the pending request before steering.".into());
                    }
                    if for_steer && self.pending_steer_item.is_some() {
                        return Err("The agent is still confirming the previous steer.".into());
                    }
                    turn.steered_stop = for_steer;
                    self.stopping = Some(Instant::now() + STOP_GRACE);
                }
                self.provider.interrupt()
            }
            Control::Steer {
                target_run_id,
                id,
                prompt,
                user_item,
                images,
                skills,
            } => {
                if target_run_id != self.run_id || !self.snapshot.active() {
                    return Err("This agent turn has ended.".into());
                }
                if self.stopping.is_some() {
                    return Err("This turn is stopping.".into());
                }
                if self.snapshot.turn_mut().state == Status::AwaitingInput {
                    return Err("Answer the pending request before steering.".into());
                }
                if self.pending_steer_item.is_some() {
                    return Err("The agent is still confirming the previous steer.".into());
                }
                if id.is_empty() || id.contains(':') || user_item["kind"] != "user" {
                    return Err("Invalid steering message.".into());
                }
                let items = self.snapshot.chat["items"].as_array().expect("chat items");
                if id == self.run_id || items.iter().any(|item| item["id"] == id) {
                    return Err("This message is already in the transcript.".into());
                }
                crate::session_images::require_available(&self.db, &self.session, &user_item)
                    .map_err(|error| error.to_string())?;
                let text = user_item["displayText"]
                    .as_str()
                    .or_else(|| user_item["text"].as_str())
                    .unwrap_or(&prompt)
                    .to_owned();
                let actions = self.provider.steer(SteerInput {
                    id: id.clone(),
                    prompt,
                    images,
                    skills,
                })?;
                self.snapshot.steer_pending(id, text);
                self.pending_steer_item = Some(user_item);
                Ok(actions)
            }
        }
    }

    fn matches_pending_steer(&self, id: &str) -> bool {
        self.snapshot
            .pending_steer
            .as_ref()
            .is_some_and(|pending| pending.id == id)
    }

    fn apply(&mut self, actions: Vec<Action>) -> Result<()> {
        if actions.is_empty() {
            return Ok(());
        }
        let text_only = actions.iter().all(|action| {
            matches!(
                action,
                Action::Item { item, append: true } if item["kind"] == "assistant"
            )
        });
        let mut writes = Vec::new();
        for action in actions {
            match action {
                Action::Write(message) => writes.push(message),
                Action::Delivery => self.snapshot.delivery = true,
                Action::Identity(id) => {
                    if let Some(trace) = &self.trace {
                        trace.note("chat.thread", json!({"thread":id}));
                    }
                    self.snapshot.identify(id, &self.harness, self.external);
                }
                Action::Commands(commands) => self.snapshot.chat["commands"] = commands,
                Action::Accepted => self.snapshot.accept(&self.harness, self.external),
                Action::SteerAccepted { id } => {
                    if self.matches_pending_steer(&id) {
                        let item = self.pending_steer_item.take().expect("pending steer item");
                        self.snapshot.steer_accept(&id, item);
                    }
                }
                Action::SteerRejected {
                    id,
                    reason,
                    retry_as_next_turn,
                } => {
                    if self.matches_pending_steer(&id) {
                        self.pending_steer_item = None;
                        self.snapshot.steer_reject(
                            id,
                            reason,
                            retry_as_next_turn && self.stopping.is_none(),
                        );
                    }
                }
                Action::Item { mut item, append } => {
                    if let Some(id) = item["id"].as_str() {
                        item["id"] = json!(format!("{}:{id}", self.run_id));
                        qualify_child(&mut item, &self.run_id);
                        self.snapshot.publish(item, append);
                    }
                }
                Action::Request(mut request) if self.stopping.is_none() => {
                    qualify_child(&mut request, &self.run_id);
                    let turn = self.snapshot.turn_mut();
                    turn.state = Status::AwaitingInput;
                    turn.requests.push(request);
                }
                Action::Request(_) => {}
                Action::RequestClosed(id) => {
                    let turn = self.snapshot.turn_mut();
                    turn.requests.retain(|request| request["id"] != id);
                    if turn.requests.is_empty() {
                        turn.state = if turn.accepted {
                            Status::Running
                        } else {
                            Status::Starting
                        };
                    }
                }
                Action::Settings(settings) => {
                    self.snapshot.turn_mut().settings = Some(settings.clone());
                    self.snapshot.chat["settings"] = settings;
                }
                Action::Interrupted(reason) => self.snapshot.lost(reason),
                Action::Rejected(error) => {
                    if self.stopping.is_some() {
                        self.snapshot
                            .finish(Status::Interrupted, Some("Turn stopped.".into()));
                    } else {
                        self.snapshot.finish(Status::Failed, Some(error));
                    }
                }
                Action::Finished { error } => {
                    if self.stopping.is_some() {
                        self.snapshot.lost("Turn stopped.".into());
                    } else if self.snapshot.delivery && !self.snapshot.turn_mut().accepted {
                        self.snapshot.lost(
                            error.unwrap_or_else(|| "The agent did not confirm the turn.".into()),
                        );
                    } else {
                        let state = if error.is_some() {
                            Status::Failed
                        } else {
                            Status::Completed
                        };
                        self.snapshot.finish(state, error);
                    }
                }
            }
        }
        if text_only {
            // The first delta sets a fixed deadline even while tokens keep arriving.
            self.text_flush
                .get_or_insert_with(|| Instant::now() + STREAM_FLUSH);
            return Ok(());
        }
        // Journal intent before provider writes. Persist a closed request before its
        // reply can reach the harness, so a duplicate answer cannot be delivered.
        self.commit()?;
        if self.snapshot.active() {
            for message in writes {
                let writer = self.writer.as_ref().expect("active agent writer");
                if writer.try_send(message).is_err() {
                    return self
                        .lost("The workspace could not send a message to the agent.".into());
                }
            }
        }
        Ok(())
    }

    fn lost(&mut self, error: String) -> Result<()> {
        self.snapshot.lost(error);
        self.commit()
    }

    fn commit(&mut self) -> Result<()> {
        self.text_flush = None;
        if !self.snapshot.active() {
            self.tools.take();
            self.writer.take();
            self.process.take();
            if let Some(trace) = &self.trace {
                trace.note(
                    "harness.exit",
                    json!({"state": self.snapshot.turn_mut().state}),
                );
            }
        }
        session_store::update(&mut self.db, &self.session, &self.saved, &mut self.snapshot)?;
        self.saved.clone_from(&self.snapshot);
        Ok(())
    }
}

fn start_writer(
    mut writer: ChildStdin,
    events: SyncSender<Event>,
    trace: Option<trace::Trace>,
) -> SyncSender<Value> {
    let (send, messages) = mpsc::sync_channel::<Value>(16);
    thread::spawn(move || {
        for message in messages {
            if let Some(trace) = &trace {
                trace.wire("harness.send", &message);
            }
            let written = (|| -> Result<()> {
                serde_json::to_writer(&mut writer, &message)?;
                writer.write_all(b"\n")?;
                writer.flush()?;
                Ok(())
            })();
            if written.is_err() {
                let _ = events.send(Event::Exited(
                    "The agent stopped receiving messages.".into(),
                ));
                break;
            }
        }
    });
    send
}

fn qualify_child(item: &mut Value, run_id: &str) {
    if let Some(child) = item["childId"].as_str() {
        item["childId"] = json!(format!("{run_id}:{child}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        provider::ProviderKind,
        session_images,
        session_store::{FolderBinding, Intent, Submission},
        store, workspace,
    };
    use anyhow::ensure;
    use rusqlite::params;

    const SESSION: &str = "steer-session";
    const RUN: &str = "fixture-run";

    fn steer(id: &str, user_item: Value) -> Control {
        Control::Steer {
            target_run_id: RUN.into(),
            id: id.into(),
            prompt: "Review the selected section".into(),
            user_item,
            images: Vec::new(),
            skills: Vec::new(),
        }
    }

    fn await_snapshot(db: &Connection, ready: impl Fn(&Snapshot) -> bool) -> Result<Snapshot> {
        let deadline = Instant::now() + CONTROL_WAIT;
        loop {
            let snapshot = session_store::read(db, SESSION)?;
            if ready(&snapshot) {
                return Ok(snapshot);
            }
            ensure!(
                Instant::now() < deadline,
                "Timed out waiting for fixture turn"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn steer_acknowledgements_persist_messages_images_and_document_comments_in_order() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let identity = workspace::folder_identity(&root)?;
        let folder = root.to_str().context("fixture path")?;
        let mut db = session_store::open(&root)?;
        db.execute("INSERT INTO bindings VALUES (?,?)", [SESSION, folder])?;
        db.execute(
            "INSERT INTO folder_identities VALUES (?,?)",
            [SESSION, &identity],
        )?;
        store::ensure_document(&db, "fixture-doc", folder, "Fixture")?;
        let upload = serde_json::from_value(json!({
            "name":"figure.png","mime":"image/png","data":"iVBORw0KGgo="
        }))?;
        let draft = session_images::add(&mut db, SESSION, upload)?;
        let submission = Submission {
            run_id: RUN.into(),
            harness: "fixture-stream".into(),
            resume: None,
            external: false,
            prompt: "Start reviewing".into(),
            user_item: json!({
                "id":RUN,"kind":"user","text":"Start reviewing",
                "references":[{"id":"initial-comment","docId":"fixture-doc","comment":"Review this section."}]
            }),
            commands: json!([]),
            skills: Vec::new(),
            settings: Value::Null,
            expected_revision: 0,
            binding: FolderBinding {
                folder: folder.into(),
                identity: identity.clone(),
            },
        };
        let claim = session_store::lock(&root, SESSION)?.context("fixture lock")?;
        let snapshot = session_store::claim(
            &mut db,
            SESSION,
            &Intent {
                submission: &submission,
                folder: &root,
                folder_identity: &identity,
                artifact_db: &session_store::db_path(&root),
                resume: None,
                external: false,
            },
            None,
        )?;
        let gate = root.join("release-steer-ack");
        let mut command = Command::new("/bin/sh");
        command.args(["-c", r#"
            while IFS= read -r line; do
                case "$line" in
                    *'"submit"'*) printf '%s\n' '{"review":"review-1","fragment":"Before steer"}' ;;
                    *'"steer":"accepted"'*)
                        until [ -f "$1" ]; do /bin/sleep 0.02; done
                        printf '%s\n' '{"steerAck":"unrelated"}' '{"steerAck":"accepted"}'
                        printf '%s\n' '{"fragment":"After steer","fragmentId":"next-reply"}' ;;
                    *'"steer":"denied"'*)
                        printf '%s\n' '{"steerError":{"id":"denied","reason":"cannot steer a review turn"}}' ;;
                    *'"steer":"ending"'*) printf '%s\n' '{"finished":true}' ;;
                esac
            done
        "#, "steer-fixture"]).arg(&gate);
        let provider = Provider::new(
            ProviderKind::try_from("fixture-stream").unwrap(),
            root.clone(),
            None,
            Value::Null,
        )
        .map_err(|error| anyhow!(error))?;
        let handle = start(Start {
            db,
            root: root.clone(),
            folder: root.clone(),
            identity,
            session: SESSION.into(),
            harness: submission.harness,
            external: false,
            prompt: submission.prompt,
            provider,
            command: Ok(command),
            snapshot,
            claims: (claim, None),
            after_turn: None,
        })?;
        let db = session_store::open(&root)?;
        await_snapshot(&db, |s| s.chat["items"][1]["text"] == "Before steer")?;
        let controller = handle.controller();
        let plain_item = json!({"kind":"user","text":"Try again"});
        let mut request = steer("stale", plain_item.clone());
        if let Control::Steer { target_run_id, .. } = &mut request {
            *target_run_id = "stale-run".into();
        }
        assert!(controller.send(request).is_err());

        let mut item = json!({
            "kind":"user","text":"Review the selected section",
            "images":draft["images"],
            "references":[{"id":"section-comment","docId":"fixture-doc","comment":"Clarify this claim."}]
        });
        let images = session_images::submission_images(&db, SESSION, &mut item)?;
        let snapshot = controller.send(Control::Steer {
            target_run_id: RUN.into(),
            id: "accepted".into(),
            prompt: "Review the selected section".into(),
            user_item: item,
            images,
            skills: Vec::new(),
        })?;
        assert_eq!(snapshot.pending_steer.unwrap().id, "accepted");
        let stored = session_store::read(&db, SESSION)?;
        assert_eq!(
            serde_json::to_value(&stored)?["pendingSteer"]["id"],
            "accepted"
        );
        assert_eq!(session_images::draft_images(&db, SESSION)?.len(), 1);
        assert!(controller
            .send(steer("duplicate", plain_item.clone()))
            .is_err());
        assert!(controller.send(Control::StopForSteer).is_err());

        std::fs::write(&gate, "")?;
        let accepted = await_snapshot(&db, |s| s.chat["items"][3]["text"] == "After steer")?;
        let items = accepted.chat["items"].as_array().unwrap();
        assert_eq!(
            items
                .iter()
                .map(|item| item["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                RUN,
                "fixture-run:reply",
                "accepted",
                "fixture-run:next-reply"
            ]
        );
        assert_eq!(items[2]["steered"], true);
        assert_eq!(items[2]["turnRunId"], RUN);
        assert!(accepted.pending_steer.is_none());
        assert_eq!(accepted.turn.unwrap().steered_items, [items[2].clone()]);
        assert!(session_images::draft_images(&db, SESSION)?.is_empty());
        assert!(
            session_images::read(&db, SESSION, items[2]["images"][0]["id"].as_str().unwrap())
                .is_ok()
        );
        for (comment_id, turn_id, reply) in [
            ("initial-comment", RUN, "Before steer"),
            ("section-comment", "accepted", "After steer"),
        ] {
            let stored: (String, String) = db.query_row(
                "SELECT turn_id, fallback_reply FROM doc_comments
                 WHERE doc_id=? AND session_id=? AND comment_id=?",
                params!["fixture-doc", SESSION, comment_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(stored, (turn_id.into(), reply.into()));
        }

        controller.send(steer("denied", plain_item.clone()))?;
        let rejected =
            await_snapshot(&db, |s| s.turn.as_ref().unwrap().last_steer_error.is_some())?;
        assert!(rejected.pending_steer.is_none());
        let rejection = rejected.turn.unwrap().last_steer_error.unwrap();
        assert_eq!(rejection.id, "denied");
        assert_eq!(rejection.reason, "cannot steer a review turn");
        assert!(!rejection.retry_as_next_turn);

        controller.send(steer("ending", plain_item))?;
        let ended = await_snapshot(&db, |s| !s.active())?;
        assert!(ended.pending_steer.is_none());
        let rejection = ended.turn.unwrap().last_steer_error.unwrap();
        assert_eq!(rejection.id, "ending");
        assert!(rejection.retry_as_next_turn);
        assert_eq!(ended.chat["items"].as_array().unwrap().len(), 4);
        Ok(())
    }
}
