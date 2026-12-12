use crate::{
    chat_updates::{self, Body, Op, Publisher, Scope},
    harness,
    provider::{Action, Provider, ProviderKind, SteerInput, SteerMode},
    session_followup::{self, SteerSource},
    session_images,
    session_store::{self, PendingSteer, Snapshot, Status},
    trace,
};
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{Connection, TransactionBehavior};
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
    Answer {
        id: String,
        answer: Value,
    },
    Stop,
    Steer {
        target_run_id: String,
        source: SteerSource,
    },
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

#[cfg(test)]
pub fn start(start: Start) -> Result<Handle> {
    start_with_accept(start, None)
}

pub fn start_with_accept(
    start: Start,
    after_accept: Option<Box<dyn FnOnce() + Send>>,
) -> Result<Handle> {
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
            if let Err(error) = run(
                start,
                worker_events,
                receiver,
                worker_shutdown,
                after_accept,
            ) {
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
    after_accept: Option<Box<dyn FnOnce() + Send>>,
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
        db,
        disk: Persistence::new(
            crate::store::connect(&session_store::db_path(&root))?,
            session.clone(),
            events.clone(),
        ),
        updates,
        seq,
        pending: Vec::new(),
        delta_flush: None,
        writing: false,
        folder: folder.clone(),
        identity: identity.clone(),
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
        pending_steer_item: None,
        after_accept,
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
    db: Connection,
    disk: Persistence,
    updates: Arc<Publisher>,
    seq: u64,
    pending: Vec<Op>,
    delta_flush: Option<Instant>,
    writing: bool,
    folder: PathBuf,
    identity: String,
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
    pending_steer_item: Option<Value>,
    after_accept: Option<Box<dyn FnOnce() + Send>>,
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
                self.pending.extend(crate::chat_visuals::attach(
                    &self.db,
                    &self.session,
                    &mut self.snapshot,
                )?);
                self.flush_delta();
                self.snapshot.stream_cursor = Some(self.updates.cursor(&self.run_id, self.seq));
                self.disk.write(&self.saved, &self.snapshot, true)?;
                self.writing = true;
                self.text_flush = None;
            }
            let settle = self.provider.settle_deadline();
            if settle.is_some_and(|deadline| now >= deadline) {
                let actions = self.provider.settle();
                self.apply(actions)?;
                continue;
            }
            let deadline = self
                .stopping
                .into_iter()
                .chain(self.delta_flush)
                .chain(checkpoint_deadline.filter(|_| !self.writing))
                .chain(settle)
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
                    if self.provider.settle_deadline().is_some() {
                        let actions = self.provider.settle();
                        return self.apply(actions);
                    }
                    let error = match (self.stopping.is_some(), error.is_empty()) {
                        (true, _) => "Turn stopped.".into(),
                        (false, true) => "The agent disconnected before finishing.".into(),
                        (false, false) => error,
                    };
                    return self.lost(error);
                }
                Event::Control(control, response) => {
                    if matches!(&control, Control::Steer { .. }) {
                        self.flush_delta();
                        self.commit()?;
                    }
                    match self.control(control) {
                        Ok(actions) => {
                            if actions.is_empty() {
                                self.commit()?;
                            } else {
                                self.apply(actions)?;
                            }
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

    fn control(&mut self, control: Control) -> Result<Vec<Action>, String> {
        match control {
            Control::Answer { id, answer } => self.provider.answer(&id, answer),
            Control::Stop => {
                self.snapshot.turn_mut().steered_stop = false;
                self.stopping
                    .get_or_insert_with(|| Instant::now() + STOP_GRACE);
                self.provider.interrupt()
            }
            Control::Steer {
                target_run_id,
                source,
            } => self
                .steer(&target_run_id, source)
                .map_err(|error| error.to_string()),
        }
    }

    fn steer(&mut self, target_run_id: &str, source: SteerSource) -> Result<Vec<Action>> {
        ensure!(
            target_run_id == self.run_id && self.snapshot.active(),
            "This agent turn has ended."
        );
        ensure!(self.stopping.is_none(), "This turn is stopping.");
        let turn = self.snapshot.turn.as_ref().expect("active turn");
        ensure!(
            turn.accepted,
            "Wait for the agent to start before steering."
        );
        ensure!(
            turn.state != Status::AwaitingInput,
            "Answer the pending request before steering."
        );
        ensure!(
            turn.pending_steer.is_none(),
            "The agent is still confirming the previous steer."
        );
        let kind = ProviderKind::try_from(self.harness.as_str()).map_err(|error| anyhow!(error))?;
        let mode = kind.steer_mode();
        ensure!(
            mode != SteerMode::None,
            "This agent does not support steering."
        );
        let interrupt = mode == SteerMode::InterruptAndResume;

        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut submission, draft_version) = session_followup::prepare_steer(
            &tx,
            &self.session,
            turn,
            source,
            &self.harness,
            interrupt,
        )?;
        let pinned = session_store::turn_doc_id(&tx, &self.session, target_run_id)?;
        session_store::prepare_comment_followups(
            &tx,
            &mut submission.user_item,
            &submission.binding,
            pinned.as_deref(),
        )?;
        let id = submission.run_id;
        let items = self.snapshot.chat["items"].as_array().expect("chat items");
        ensure!(
            id != self.run_id && !items.iter().any(|item| item["id"] == id),
            "This message is already in the transcript."
        );
        let user_item = &mut submission.user_item;
        let images = session_images::submission_images(&tx, &self.session, user_item)?;
        let mut next = self.snapshot.clone();
        let steer_input = if interrupt {
            let turn = next.turn_mut();
            turn.last_steer_error = None;
            turn.steered_stop = true;
            None
        } else {
            let text = user_item["displayText"]
                .as_str()
                .or_else(|| user_item["text"].as_str())
                .unwrap_or(&submission.prompt)
                .to_owned();
            let image_ids = user_item["images"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|image| image["id"].as_str().map(str::to_owned))
                .collect();
            next.steer_pending(PendingSteer {
                id: id.clone(),
                text,
                image_ids,
                comment_followups: user_item["references"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|reference| reference.get("replyToCommentId").is_some())
                    .cloned()
                    .collect(),
                draft_version: draft_version.clone(),
            });
            Some(SteerInput {
                id,
                prompt: submission.prompt,
                images,
                skills: submission.skills,
            })
        };
        next.stream_cursor = Some(self.updates.cursor(&self.run_id, self.seq + 1));
        session_store::update_in(&tx, &self.session, &self.saved, &mut next)?;
        let actions = steer_input
            .map(|input| self.provider.steer(input))
            .transpose()
            .map_err(|error| anyhow!(error))?;
        tx.commit()?;
        self.seq += 1;
        self.snapshot = next.clone();
        self.publish_checkpoint(next, true, Vec::new())?;
        if interrupt {
            if let Some(version) = draft_version {
                self.publish_draft_update(&version, self.saved.revision);
            }
        }
        if let Some(actions) = actions {
            self.pending_steer_item = Some(submission.user_item);
            Ok(actions)
        } else {
            self.stopping = Some(Instant::now() + STOP_GRACE);
            self.provider.interrupt().map_err(|error| anyhow!(error))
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
        let routine = actions
            .iter()
            .all(|action| matches!(action, Action::Item { .. }));
        if !routine {
            self.flush_delta();
        }
        let mut writes = Vec::new();
        let mut outputs = Vec::new();
        let mut accepted = false;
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
                Action::Accepted => {
                    accepted = true;
                    self.pending
                        .extend(self.snapshot.accept(&self.harness, self.external));
                }
                Action::SteerAccepted { id } => {
                    if self.matches_pending_steer(&id) {
                        let item = self.pending_steer_item.take().expect("pending steer item");
                        self.pending.push(self.snapshot.steer_accept(&id, item));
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
                        if let Some(op) = self.snapshot.publish(item, append) {
                            chat_updates::batch(&mut self.pending, op);
                        }
                    }
                }
                Action::Output { item_id, output } => {
                    outputs.push((format!("{}:{item_id}", self.run_id), output));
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
                Action::ModelRejected { error, skills } => {
                    if self.stopping.is_some() {
                        self.pending.extend(
                            self.snapshot
                                .finish(Status::Interrupted, Some("Turn stopped.".into())),
                        );
                    } else {
                        // Accepted messages have already consumed their draft. Before
                        // acceptance, retain its identity to clear only the original on retry.
                        let turn = self.snapshot.turn_mut();
                        let draft = if turn.accepted {
                            Value::Null
                        } else {
                            session_store::pending_submission(
                                &self.db,
                                &self.session,
                                &self.run_id,
                            )?
                        };
                        // Before acceptance a queued item still lives in the queue.
                        // Do not create a second way to submit that same item.
                        let queued = !turn.accepted
                            && draft.is_null()
                            && session_followup::queued(&self.db, &self.session, None)?
                                .is_some_and(|item| {
                                    item.attempt_run.as_ref() == Some(&self.run_id)
                                });
                        if !queued {
                            turn.model_retry = Some(json!({
                                "skills":skills,"folder":self.folder,"identity":self.identity,"draft":draft
                            }));
                        }
                        self.pending
                            .extend(self.snapshot.finish(Status::Failed, Some(error)));
                    }
                }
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
        self.commit_with_output(&outputs)?;
        if accepted {
            if let Some(after_accept) = self.after_accept.take() {
                after_accept();
            }
        }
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
        let mut actions = self.provider.flush_output();
        actions.push(Action::Interrupted(error));
        self.apply(actions)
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
        self.commit_with_output(&[])
    }

    fn commit_with_output(
        &mut self,
        outputs: &[(String, crate::output_images::Output)],
    ) -> Result<()> {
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
        self.pending.extend(crate::chat_visuals::attach(
            &self.db,
            &self.session,
            &mut self.snapshot,
        )?);
        if outputs.is_empty() && self.saved.as_ref() == &self.snapshot {
            self.pending.clear();
            return Ok(());
        }
        self.seq += 1;
        self.snapshot.stream_cursor = Some(self.updates.cursor(&self.run_id, self.seq));
        let completed = self.saved.active()
            && self
                .snapshot
                .turn
                .as_ref()
                .is_some_and(|turn| turn.state == Status::Completed);
        let result = if outputs.is_empty() && !completed {
            self.disk.write(&self.saved, &self.snapshot, false)?;
            self.disk.results.recv()??
        } else {
            let mut result = self.snapshot.clone();
            session_store::update_with_output(
                &mut self.db,
                &self.session,
                &self.saved,
                &mut result,
                (&self.folder, &self.identity),
                outputs,
            )?;
            result
        };
        // Publish finalized attachment references after pending text and
        // activity operations. Ending a turn can also add a late visual.
        let items = self.snapshot.chat["items"]
            .as_array_mut()
            .expect("chat items");
        let stored = result.chat["items"].as_array().expect("chat items");
        if !outputs.is_empty() || completed {
            for (item, stored) in items.iter_mut().zip(stored) {
                if item != stored {
                    item.clone_from(stored);
                    self.pending.push(Op::upsert(stored.clone()));
                }
            }
        }
        for item in stored.iter().skip(items.len()) {
            items.push(item.clone());
            self.pending.push(Op::upsert(item.clone()));
        }
        let ops = std::mem::take(&mut self.pending);
        self.publish_checkpoint(result, true, ops)
    }

    fn publish_checkpoint(
        &mut self,
        snapshot: Snapshot,
        metadata: bool,
        ops: Vec<Op>,
    ) -> Result<()> {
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
        let (before, after) = (self.saved.turn.as_ref(), snapshot.turn.as_ref());
        let status_changed = before.map(|turn| (turn.state, turn.accepted))
            != after.map(|turn| (turn.state, turn.accepted));
        let catalog_changed = status_changed
            || ["title", "harness", "remote", "external"]
                .iter()
                .any(|key| chat.contains_key(*key));
        let queue_changed = status_changed
            || before.map(|turn| (&turn.pending_steer, turn.steered_stop))
                != after.map(|turn| (&turn.pending_steer, turn.steered_stop));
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
                unread_completion: snapshot
                    .unread_completion
                    .clone()
                    .filter(|completion| Some(completion) != self.saved.unread_completion.as_ref()),
                chat,
            },
        );
        if catalog_changed {
            self.updates
                .invalidate(&self.session, snapshot.revision, Scope::Catalog);
        }
        if queue_changed {
            self.updates
                .queue_updated(&self.db, &self.session, snapshot.revision);
        }
        if let Some(pending) = self.saved.pending_steer.as_ref().filter(|pending| {
            after.is_some_and(|turn| {
                turn.steered_items
                    .last()
                    .is_some_and(|item| item["id"] == pending.id)
            })
        }) {
            if let Some(version) = &pending.draft_version {
                self.publish_draft_update(version, snapshot.revision);
            }
        }
        self.snapshot.revision = snapshot.revision;
        self.snapshot
            .unread_completion
            .clone_from(&snapshot.unread_completion);
        self.snapshot
            .stream_cursor
            .clone_from(&snapshot.stream_cursor);
        self.saved = Arc::new(snapshot);
        Ok(())
    }

    fn publish_draft_update(&self, previous_version: &str, revision: i64) {
        match session_store::read_session_draft(&self.db, &self.session, Some(previous_version)) {
            Ok(draft) => {
                if let Some(version) = draft["version"].as_str() {
                    self.updates.invalidate(
                        &self.session,
                        revision,
                        Scope::Draft {
                            draft_version: version.into(),
                        },
                    );
                }
            }
            Err(error) => eprintln!("Could not read draft after steering: {error}"),
        }
    }
}

struct Save {
    previous: Arc<Snapshot>,
    snapshot: Snapshot,
    routine: bool,
}

// Only the owning worker can schedule writes. It can keep batching provider
// output during a routine save, but waits for the journal before provider writes.
struct Persistence {
    jobs: Option<mpsc::Sender<Save>>,
    results: Receiver<Result<Snapshot>>,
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
                    .map(|()| snapshot);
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

    fn steer(original: &Submission, id: &str, mut user_item: Value, version: &str) -> Control {
        let mut submission = original.clone();
        submission.run_id = id.into();
        user_item["id"] = json!(id);
        submission.prompt = user_item["text"].as_str().unwrap().into();
        submission.user_item = user_item;
        Control::Steer {
            target_run_id: RUN.into(),
            source: SteerSource::Draft {
                version: version.into(),
                submission: Box::new(submission),
            },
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
        let updates = Arc::new(Publisher::default());
        let (snapshot, _) = session_store::claim(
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
            Some(updates.cursor(RUN, 0)),
        )?;
        let gate = root.join("release-steer-ack");
        let mut command = Command::new("/bin/sh");
        command.args(["-c", r#"
            while IFS= read -r line; do
                case "$line" in
                    *'"submit"'*) printf '%s\n' '{"review":"review-1","fragment":"Before steer"}' ;;
                    *'"steer":"00000000-0000-4000-8000-000000000001"'*)
                        until [ -f "$1" ]; do /bin/sleep 0.02; done
                        printf '%s\n' '{"steerAck":"unrelated"}' '{"steerAck":"00000000-0000-4000-8000-000000000001"}'
                        printf '%s\n' '{"fragment":"After steer","fragmentId":"next-reply"}' ;;
                    *'"steer":"00000000-0000-4000-8000-000000000002"'*)
                        printf '%s\n' '{"steerError":{"id":"00000000-0000-4000-8000-000000000002","reason":"cannot steer a review turn"}}' ;;
                    *'"steer":"00000000-0000-4000-8000-000000000003"'*) printf '%s\n' '{"finished":true}' ;;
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
            updates,
            root: root.clone(),
            folder: root.clone(),
            identity,
            session: SESSION.into(),
            harness: submission.harness.clone(),
            external: false,
            prompt: submission.prompt.clone(),
            provider,
            command: Ok(command),
            snapshot,
            claims: (claim, None),
            after_turn: None,
        })?;
        let mut db = session_store::open(&root)?;
        await_snapshot(&db, |s| s.chat["items"][1]["text"] == "Before steer")?;
        let controller = handle.controller();
        let plain_item = json!({"kind":"user","text":"Try again"});
        let mut request = steer(&submission, "stale", plain_item.clone(), "");
        if let Control::Steer { target_run_id, .. } = &mut request {
            *target_run_id = "stale-run".into();
        }
        assert!(controller.send(request).is_err());

        let item = json!({
            "kind":"user","text":"Review the selected section",
            "images":draft["images"],
            "references":[{"id":"section-comment","docId":"fixture-doc","comment":"Clarify this claim."}]
        });
        let version = draft["version"].as_str().unwrap();
        let snapshot = controller.send(steer(
            &submission,
            "00000000-0000-4000-8000-000000000001",
            item,
            version,
        ))?;
        assert_eq!(
            snapshot.pending_steer.unwrap().id,
            "00000000-0000-4000-8000-000000000001"
        );
        let stored = session_store::read(&db, SESSION)?;
        assert_eq!(
            serde_json::to_value(&stored)?["pendingSteer"]["id"],
            "00000000-0000-4000-8000-000000000001"
        );
        let image_id = draft["images"][0]["id"].as_str().unwrap();
        assert_eq!(
            session_images::remove(&mut db, SESSION, image_id)?["images"],
            draft["images"]
        );
        assert!(controller
            .send(steer(
                &submission,
                "00000000-0000-4000-8000-000000000004",
                plain_item.clone(),
                version
            ))
            .is_err());

        session_store::save_session_draft(
            &db,
            SESSION,
            "Newer edit while steering",
            "newer",
            &json!([]),
            "newer",
            &[],
        )?;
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
                "00000000-0000-4000-8000-000000000001",
                "fixture-run:next-reply"
            ]
        );
        assert_eq!(items[2]["steered"], true);
        assert_eq!(items[2]["turnRunId"], RUN);
        assert!(accepted.pending_steer.is_none());
        assert_eq!(accepted.turn.unwrap().steered_items, [items[2].clone()]);
        assert!(session_images::draft_images(&db, SESSION)?.is_empty());
        assert_eq!(
            session_store::read_session_draft(&db, SESSION, None)?["text"],
            "Newer edit while steering"
        );
        assert!(
            session_images::read(&db, SESSION, items[2]["images"][0]["id"].as_str().unwrap())
                .is_ok()
        );
        for (comment_id, turn_id, reply) in [
            ("initial-comment", RUN, "Before steer"),
            (
                "section-comment",
                "00000000-0000-4000-8000-000000000001",
                "After steer",
            ),
        ] {
            let stored: (String, String) = db.query_row(
                "SELECT turn_id, fallback_reply FROM doc_comments
                 WHERE doc_id=? AND session_id=? AND comment_id=?",
                params!["fixture-doc", SESSION, comment_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(stored, (turn_id.into(), reply.into()));
        }

        session_store::save_session_draft(
            &db,
            SESSION,
            "Try again",
            "next",
            &json!([]),
            "next",
            &[],
        )?;
        controller.send(steer(
            &submission,
            "00000000-0000-4000-8000-000000000002",
            plain_item.clone(),
            "next",
        ))?;
        let rejected =
            await_snapshot(&db, |s| s.turn.as_ref().unwrap().last_steer_error.is_some())?;
        assert!(rejected.pending_steer.is_none());
        let rejection = rejected.turn.unwrap().last_steer_error.unwrap();
        assert_eq!(rejection.id, "00000000-0000-4000-8000-000000000002");
        assert_eq!(rejection.reason, "cannot steer a review turn");
        assert!(!rejection.retry_as_next_turn);

        assert_eq!(
            session_store::read_session_draft(&db, SESSION, None)?["text"],
            "Try again"
        );
        controller.send(steer(
            &submission,
            "00000000-0000-4000-8000-000000000003",
            plain_item,
            "next",
        ))?;
        let ended = await_snapshot(&db, |s| !s.active())?;
        assert!(ended.pending_steer.is_none());
        let rejection = ended.turn.unwrap().last_steer_error.unwrap();
        assert_eq!(rejection.id, "00000000-0000-4000-8000-000000000003");
        assert!(rejection.retry_as_next_turn);
        assert_eq!(ended.chat["items"].as_array().unwrap().len(), 4);
        Ok(())
    }
}
