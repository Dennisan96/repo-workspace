use crate::{
    chat_updates::{self, Body, Op, Publisher, Scope},
    harness,
    provider::{Action, Provider},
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
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TryRecvError, TrySendError},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const STREAM_FLUSH: Duration = Duration::from_millis(200);
const STOP_GRACE: Duration = Duration::from_millis(800);
const CONTROL_WAIT: Duration = Duration::from_secs(5);

pub enum Control {
    Answer { id: String, answer: Value },
    Stop,
}

enum Event {
    Message(Value),
    Exited(String),
    Control(Control, SyncSender<Result<Snapshot, String>>),
    Shutdown,
    Persisted,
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
    pub updates: Arc<Publisher>,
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
        updates,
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
    let seq = snapshot
        .stream_cursor
        .as_ref()
        .map_or(0, |cursor| cursor.through_seq);
    let session_id = session.clone();
    let updates_on_error = updates.clone();
    let mut worker = Worker {
        disk: Persistence::new(db, session.clone(), events.clone()),
        updates,
        seq,
        pending: Vec::new(),
        delta_flush: None,
        writing: false,
        session,
        run_id,
        harness,
        external,
        provider,
        saved: Arc::new(snapshot.clone()),
        snapshot,
        text_flush: None,
        process: None,
        tools: None,
        writer: None,
        stopping: None,
        trace: None,
    };
    // Keep the claim through both child teardown (including error paths) and persistence.
    let command = crate::workspace::require_folder(&folder, &identity).and(command);
    let result = worker.run(&root, command, &prompt, &events, &receiver, &shutdown);
    let revision_before_error = worker.saved.revision;
    if result.is_err() {
        updates_on_error.forget(&session_id, Some(&worker.run_id));
    }
    drop(worker);
    drop(claims);
    if result.is_err() {
        // Recover from the last committed journal entry after releasing ownership.
        // Publish after releasing the lease so a fast resync can recover the turn.
        let revision = session_store::open(&root)
            .and_then(|mut db| session_store::recover(&mut db, &root, &session_id))
            .map_or(revision_before_error, |snapshot| snapshot.revision);
        updates_on_error.invalidate(&session_id, revision, Scope::Snapshot);
        updates_on_error.invalidate(&session_id, revision, Scope::Catalog);
    }
    if !shutdown.load(Ordering::Acquire) {
        if let Some(after_turn) = after_turn {
            // The next turn replaces and joins this worker's handle.
            thread::spawn(after_turn);
        }
    }
    result
}

struct Worker {
    disk: Persistence,
    updates: Arc<Publisher>,
    seq: u64,
    pending: Vec<Op>,
    delta_flush: Option<Instant>,
    writing: bool,
    session: String,
    run_id: String,
    harness: String,
    external: bool,
    provider: Provider,
    saved: Arc<Snapshot>,
    snapshot: Snapshot,
    text_flush: Option<Instant>,
    process: Option<harness::Process>,
    tools: Option<session_store::ToolLease>,
    writer: Option<SyncSender<Value>>,
    stopping: Option<Instant>,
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
                self.pending.extend(
                    self.snapshot
                        .finish(Status::Failed, Some(error.to_string())),
                );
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
            if self.delta_flush.is_some_and(|deadline| now >= deadline) {
                self.flush_delta();
            }
            self.finish_routine(false)?;
            let checkpoint_deadline = self
                .text_flush
                .filter(|_| !self.writing)
                .map(|deadline| deadline.max(self.delta_flush.unwrap_or(deadline)));
            if checkpoint_deadline.is_some_and(|deadline| now >= deadline) {
                self.snapshot.stream_cursor = Some(self.updates.cursor(&self.run_id, self.seq));
                self.disk.write(&self.saved, &self.snapshot, true)?;
                self.writing = true;
                self.text_flush = None;
            }
            let deadline = self
                .stopping
                .into_iter()
                .chain(self.delta_flush)
                .chain(checkpoint_deadline.filter(|_| !self.writing))
                .min();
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
                    let actions = match control {
                        Control::Answer { id, answer } => self.provider.answer(&id, answer),
                        Control::Stop => {
                            self.stopping
                                .get_or_insert_with(|| Instant::now() + STOP_GRACE);
                            self.provider.interrupt()
                        }
                    };
                    match actions {
                        Ok(actions) => {
                            self.apply(actions)?;
                            let _ = response.send(Ok(self.saved.as_ref().clone()));
                        }
                        Err(error) => {
                            let _ = response.send(Err(error));
                        }
                    }
                }
                Event::Persisted => {}
                Event::Shutdown => {
                    return self.lost("The workspace quit before the agent finished.".into())
                }
            }
        }
        Ok(())
    }

    fn apply(&mut self, actions: Vec<Action>) -> Result<()> {
        if actions.is_empty() {
            return Ok(());
        }
        let routine = actions
            .iter()
            .all(|action| matches!(action, Action::Item { .. }));
        if !routine {
            self.flush_delta();
        }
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
                Action::Accepted => self
                    .pending
                    .extend(self.snapshot.accept(&self.harness, self.external)),
                Action::Item { mut item, append } => {
                    if let Some(id) = item["id"].as_str() {
                        item["id"] = json!(format!("{}:{id}", self.run_id));
                        qualify_child(&mut item, &self.run_id);
                        if let Some(op) = self.snapshot.publish(item, append) {
                            chat_updates::batch(&mut self.pending, op);
                        }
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
                Action::Interrupted(reason) => self.pending.extend(self.snapshot.lost(reason)),
                Action::Rejected(error) => {
                    let (state, error) = if self.stopping.is_some() {
                        (Status::Interrupted, "Turn stopped.".into())
                    } else {
                        (Status::Failed, error)
                    };
                    self.pending
                        .extend(self.snapshot.finish(state, Some(error)));
                }
                Action::Finished { error } => {
                    let ops = if self.stopping.is_some() {
                        self.snapshot.lost("Turn stopped.".into())
                    } else if self.snapshot.delivery && !self.snapshot.turn_mut().accepted {
                        self.snapshot.lost(
                            error.unwrap_or_else(|| "The agent did not confirm the turn.".into()),
                        )
                    } else {
                        let state = if error.is_some() {
                            Status::Failed
                        } else {
                            Status::Completed
                        };
                        self.snapshot.finish(state, error)
                    };
                    self.pending.extend(ops);
                }
            }
        }
        if routine {
            // Both deadlines are fixed from the first change in each batch.
            if !self.pending.is_empty() {
                let now = Instant::now();
                self.delta_flush
                    .get_or_insert(now + chat_updates::DELTA_INTERVAL);
                self.text_flush.get_or_insert(now + STREAM_FLUSH);
            }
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
        self.flush_delta();
        self.pending.extend(self.snapshot.lost(error));
        self.commit()
    }

    fn flush_delta(&mut self) {
        self.delta_flush = None;
        if self.pending.is_empty() {
            return;
        }
        self.seq += 1;
        self.updates.publish(
            &self.session,
            &self.updates.cursor(&self.run_id, self.seq),
            self.saved.revision,
            Body::Delta {
                ops: std::mem::take(&mut self.pending),
            },
        );
    }

    fn finish_routine(&mut self, wait: bool) -> Result<()> {
        if !self.writing {
            return Ok(());
        }
        let result = if wait {
            self.disk.results.recv()?
        } else {
            match self.disk.results.try_recv() {
                Ok(result) => result,
                Err(TryRecvError::Empty) => return Ok(()),
                Err(error) => return Err(error.into()),
            }
        }?;
        self.writing = false;
        self.seq += 1;
        self.publish_checkpoint(result, false, Vec::new())?;
        Ok(())
    }

    fn commit(&mut self) -> Result<()> {
        self.finish_routine(true)?;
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
        if self.saved.as_ref() == &self.snapshot {
            self.pending.clear();
            return Ok(());
        }
        self.seq += 1;
        self.snapshot.stream_cursor = Some(self.updates.cursor(&self.run_id, self.seq));
        self.disk.write(&self.saved, &self.snapshot, false)?;
        let result = self.disk.results.recv()??;
        let ops = std::mem::take(&mut self.pending);
        self.publish_checkpoint(result, true, ops)
    }

    fn publish_checkpoint(&mut self, result: Saved, metadata: bool, ops: Vec<Op>) -> Result<()> {
        let Saved { snapshot, followup } = result;
        let turn = (metadata && self.saved.turn != snapshot.turn)
            .then(|| serde_json::to_value(&snapshot.turn))
            .transpose()?;
        let mut chat = serde_json::Map::new();
        if metadata {
            let before = self.saved.chat.as_object().expect("chat");
            let after = snapshot.chat.as_object().expect("chat");
            for (key, value) in after {
                if key != "items" && before.get(key) != Some(value) {
                    chat.insert(key.clone(), value.clone());
                }
            }
            for key in before.keys().filter(|key| !after.contains_key(*key)) {
                chat.insert(key.clone(), Value::Null);
            }
        }
        let catalog_changed = self
            .saved
            .turn
            .as_ref()
            .map(|turn| (turn.state, turn.accepted))
            != snapshot
                .turn
                .as_ref()
                .map(|turn| (turn.state, turn.accepted))
            || ["title", "harness", "remote", "external"]
                .iter()
                .any(|key| chat.contains_key(*key));
        let through_seq = snapshot
            .stream_cursor
            .as_ref()
            .expect("stream checkpoint")
            .through_seq;
        self.updates.publish(
            &self.session,
            &self.updates.cursor(&self.run_id, self.seq),
            snapshot.revision,
            Body::Checkpoint {
                base_revision: self.saved.revision,
                through_seq,
                ops,
                turn,
                chat,
            },
        );
        if catalog_changed {
            self.updates
                .invalidate(&self.session, snapshot.revision, Scope::Catalog);
        }
        if let Some(followup) = followup {
            self.updates.invalidate(
                &self.session,
                snapshot.revision,
                Scope::Followup { followup },
            );
        }
        self.snapshot.revision = snapshot.revision;
        self.snapshot
            .stream_cursor
            .clone_from(&snapshot.stream_cursor);
        self.saved = Arc::new(snapshot);
        Ok(())
    }
}

struct Save {
    previous: Arc<Snapshot>,
    snapshot: Snapshot,
    routine: bool,
}

struct Saved {
    snapshot: Snapshot,
    followup: Option<Value>,
}

// Only the owning worker can schedule writes. It can keep batching provider
// output during a routine save, but waits for the journal before provider writes.
struct Persistence {
    jobs: Option<mpsc::Sender<Save>>,
    results: Receiver<Result<Saved>>,
    thread: Option<JoinHandle<()>>,
}

impl Persistence {
    fn new(mut db: Connection, session: String, events: SyncSender<Event>) -> Self {
        let (jobs, requests) = mpsc::channel::<Save>();
        let (reply, results) = mpsc::channel();
        let thread = thread::spawn(move || {
            for Save {
                previous,
                mut snapshot,
                routine,
            } in requests
            {
                let result = session_store::update(&mut db, &session, &previous, &mut snapshot)
                    .map(|()| {
                        let before = previous
                            .turn
                            .as_ref()
                            .map(|turn| (turn.state, turn.accepted));
                        let after = snapshot
                            .turn
                            .as_ref()
                            .map(|turn| (turn.state, turn.accepted));
                        let followup = if before != after {
                            match crate::session_followup::view(&db, &session) {
                                Ok(value) => Some(value),
                                Err(error) => {
                                    eprintln!("Could not read queued message: {error}");
                                    None
                                }
                            }
                        } else {
                            None
                        };
                        Saved { snapshot, followup }
                    });
                if reply.send(result).is_err() {
                    break;
                }
                if routine {
                    // A full provider queue already guarantees the worker wakes up.
                    let _ = events.try_send(Event::Persisted);
                }
            }
        });
        Self {
            jobs: Some(jobs),
            results,
            thread: Some(thread),
        }
    }

    fn write(&self, previous: &Arc<Snapshot>, snapshot: &Snapshot, routine: bool) -> Result<()> {
        self.jobs
            .as_ref()
            .expect("open turn journal")
            .send(Save {
                previous: previous.clone(),
                snapshot: snapshot.clone(),
                routine,
            })
            .context("The turn journal closed")
    }
}

impl Drop for Persistence {
    fn drop(&mut self) {
        self.jobs.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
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
