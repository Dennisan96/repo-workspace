// One development server owns this host. Tabs share its workspace sessions.
// EOF shuts down the host when the development server exits.
use crate::{
    artifact_updates, chat_updates, citation_upkeep,
    workspace::{self, Command, ProviderRequest, Shared},
};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{self, BufRead, Write},
    path::Path,
    sync::{
        mpsc::{sync_channel, SyncSender, TrySendError},
        Arc, Mutex,
    },
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: u64,
    session_id: String,
    request: Command,
}

fn send(value: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &value)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

fn respond(id: Value, result: Result<Value, String>) -> Result<()> {
    send(match result {
        Ok(value) => json!({"id":id,"result":value}),
        Err(error) => json!({"id":id,"error":error}),
    })
}

fn provider_worker(capacity: usize) -> SyncSender<(Value, ProviderRequest)> {
    let (send, jobs) = sync_channel::<(Value, ProviderRequest)>(capacity);
    std::thread::spawn(move || {
        for (id, job) in jobs {
            if respond(id, job.run()).is_err() {
                break;
            }
        }
    });
    send
}

type Job = Box<dyn FnOnce() + Send>;

#[derive(Clone, Default)]
struct SessionWorkers(Arc<Mutex<HashMap<String, VecDeque<Job>>>>);

impl SessionWorkers {
    fn enqueue(&self, session: String, job: Job) -> Result<(), String> {
        let mut sessions = self.0.lock().unwrap();
        if let Some(queue) = sessions.get_mut(&session) {
            if queue.len() >= 32 {
                return Err("This session is busy. Try again shortly.".into());
            }
            queue.push_back(job);
            return Ok(());
        }
        if sessions.len() >= 64 {
            return Err("The workspace is busy. Try again shortly.".into());
        }

        sessions.insert(session.clone(), VecDeque::new());
        let workers = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            job();
            loop {
                let next = {
                    let mut sessions = workers.0.lock().unwrap();
                    let next = sessions.get_mut(&session).unwrap().pop_front();
                    if next.is_none() {
                        sessions.remove(&session);
                    }
                    next
                };
                let Some(next) = next else { break };
                next();
            }
        });
        Ok(())
    }
}

#[derive(Clone)]
struct Dispatcher {
    root: std::path::PathBuf,
    state: Shared,
    discovery: SyncSender<(Value, ProviderRequest)>,
    settings: SyncSender<(Value, ProviderRequest)>,
    handoffs: SyncSender<(Value, ProviderRequest)>,
    repository: SessionWorkers,
}

impl Dispatcher {
    fn dispatch(&self, req: Request) -> Result<()> {
        let id = json!(req.id);
        let root = &self.root;
        let state = &self.state;
        if let Some(job) =
            workspace::bound_provider_request(root, state, &req.session_id, &req.request)
        {
            let (worker, label) = if matches!(&req.request, Command::NativeHandoff { .. }) {
                (&self.handoffs, "Terminal handoff")
            } else if matches!(&req.request, Command::ListHarnessSettings { .. }) {
                if let Some(value) = job.as_ref().ok().and_then(ProviderRequest::cached_settings) {
                    return respond(id, Ok(value));
                }
                (&self.settings, "Harness settings discovery")
            } else {
                (&self.discovery, "Session discovery")
            };
            return match job {
                Err(err) => respond(id, Err(err)),
                Ok(job) => match worker.try_send((id, job)) {
                    Ok(()) => Ok(()),
                    Err(TrySendError::Full((id, _))) => {
                        respond(id, Err(format!("{label} is busy. Try again shortly.")))
                    }
                    Err(TrySendError::Disconnected((id, _))) => respond(
                        id,
                        Err(format!("{label} has stopped. Reload to reconnect.")),
                    ),
                },
            };
        }
        if let Some(job) = workspace::repository_request(root, state, &req.session_id, &req.request)
        {
            let job = match job {
                Err(error) => return respond(id, Err(error)),
                Ok(job) => job,
            };
            let response_id = id.clone();
            if let Err(error) = self.repository.enqueue(
                req.session_id,
                Box::new(move || {
                    let _ = respond(response_id, job.run());
                }),
            ) {
                return respond(id, Err(error));
            }
            return Ok(());
        }
        respond(
            id,
            workspace::dispatch(root, state, &req.session_id, req.request),
        )
    }
}

pub fn serve(root: &Path) -> Result<()> {
    let state = Shared::default();
    send(json!({"event":"workspace-chat-ready","hostEpoch":state.chat_updates.epoch()}))?;
    state.chat_updates.attach(|frame| {
        let _ = send(json!({"event":chat_updates::EVENT, "payload":frame}));
    });
    let _artifact_watcher = match artifact_updates::watch(root, |revision| {
        let _ = send(json!({"event":artifact_updates::EVENT,"revision":revision}));
    }) {
        Ok(watcher) => Some(watcher),
        Err(error) => {
            eprintln!("Could not watch workspace documents: {error}");
            None
        }
    };
    let upkeep = match citation_upkeep::start(root) {
        Ok(scheduler) => Some(scheduler),
        Err(error) => {
            eprintln!("Could not start citation upkeep: {error}");
            None
        }
    };
    workspace::recover_followups(root, &state);
    // Discovery and repository reads run after capturing their inputs in session
    // order, leaving chat controls available during those read-only jobs.
    let dispatch = Dispatcher {
        root: root.to_owned(),
        state: state.clone(),
        discovery: provider_worker(1),
        settings: provider_worker(32),
        handoffs: provider_worker(1),
        repository: SessionWorkers::default(),
    };
    let workers = SessionWorkers::default();
    // EOF can arrive immediately after a save. Each accepted foreground job
    // holds a sender until its command and response have finished.
    let (in_flight, drained) = std::sync::mpsc::channel::<()>();
    for line in io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line?)?;
        let request_id = message["id"].clone();
        let req = match serde_json::from_value::<Request>(message) {
            Ok(req) => req,
            Err(err) => {
                respond(request_id, Err(err.to_string()))?;
                continue;
            }
        };
        let session = req.session_id.clone();
        let dispatch = dispatch.clone();
        let pending = in_flight.clone();
        if let Err(error) = workers.enqueue(
            session,
            Box::new(move || {
                let _ = dispatch.dispatch(req);
                drop(pending);
            }),
        ) {
            respond(request_id, Err(error))?;
        }
    }
    drop(in_flight);
    let _ = drained.recv();
    drop(upkeep);
    state.shutdown();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc::channel, time::Duration};

    #[test]
    fn web_workers_keep_session_order_without_blocking_other_sessions() -> Result<()> {
        let workers = SessionWorkers::default();
        let (release, wait) = channel();
        let (send, completed) = channel();
        let first = send.clone();
        let second = send.clone();
        workers
            .enqueue(
                "first".into(),
                Box::new(move || {
                    let _ = wait.recv();
                    let _ = first.send("first");
                }),
            )
            .map_err(anyhow::Error::msg)?;
        workers
            .enqueue(
                "first".into(),
                Box::new(move || {
                    let _ = second.send("same session");
                }),
            )
            .map_err(anyhow::Error::msg)?;
        workers
            .enqueue(
                "other".into(),
                Box::new(move || {
                    let _ = send.send("other session");
                }),
            )
            .map_err(anyhow::Error::msg)?;

        let timeout = Duration::from_secs(2);
        assert_eq!(completed.recv_timeout(timeout)?, "other session");
        release.send(())?;
        assert_eq!(completed.recv_timeout(timeout)?, "first");
        assert_eq!(completed.recv_timeout(timeout)?, "same session");
        Ok(())
    }
}
