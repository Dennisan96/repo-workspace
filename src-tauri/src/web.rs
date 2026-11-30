// One development server owns this host. Tabs share its workspace sessions.
// EOF shuts down the host when the development server exits.
use crate::{
    artifact_updates,
    workspace::{self, Command, ProviderRequest, RepositoryRequest, Shared},
};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::Path,
    sync::mpsc::{sync_channel, SyncSender, TrySendError},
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

fn provider_worker() -> SyncSender<(Value, ProviderRequest)> {
    let (send, jobs) = sync_channel::<(Value, ProviderRequest)>(1);
    std::thread::spawn(move || {
        for (id, job) in jobs {
            if respond(id, job.run()).is_err() {
                break;
            }
        }
    });
    send
}

pub fn serve(root: &Path) -> Result<()> {
    let state = Shared::default();
    let _artifact_watcher = match artifact_updates::watch(root, |revision| {
        let _ = send(json!({"event":artifact_updates::EVENT,"revision":revision}));
    }) {
        Ok(watcher) => Some(watcher),
        Err(error) => {
            eprintln!("Could not watch workspace documents: {error}");
            None
        }
    };
    workspace::recover_followups(root, &state);
    // Keep live turns responsive during provider discovery. Terminal handoffs
    // also have their own queue so background settings reads cannot block them.
    let discovery = provider_worker();
    let handoffs = provider_worker();
    let (repository, repos) = sync_channel::<(Value, RepositoryRequest)>(4);
    std::thread::spawn(move || {
        for (id, job) in repos {
            if respond(id, job.run()).is_err() {
                break;
            }
        }
    });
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
        let id = json!(req.id);
        if let Some(job) =
            workspace::bound_provider_request(root, &state, &req.session_id, &req.request)
        {
            let is_handoff = matches!(&req.request, Command::NativeHandoff { .. });
            let (worker, label) = if is_handoff {
                (&handoffs, "Terminal handoff")
            } else {
                (&discovery, "Session discovery")
            };
            match job {
                Err(err) => respond(id, Err(err))?,
                Ok(job) => match worker.try_send((id, job)) {
                    Ok(()) => {}
                    Err(TrySendError::Full((id, _))) => {
                        respond(id, Err(format!("{label} is busy. Try again shortly.")))?
                    }
                    Err(TrySendError::Disconnected((id, _))) => respond(
                        id,
                        Err(format!("{label} has stopped. Reload to reconnect.")),
                    )?,
                },
            }
            continue;
        }
        if let Some(job) =
            workspace::repository_request(root, &state, &req.session_id, &req.request)
        {
            match job {
                Err(error) => respond(id, Err(error))?,
                Ok(job) => {
                    if let Err(error) = repository.try_send((id, job)) {
                        let (id, message) = match error {
                            TrySendError::Full((id, _)) => {
                                (id, "Repository review is busy. Try again shortly.")
                            }
                            TrySendError::Disconnected((id, _)) => {
                                (id, "Repository review has stopped. Reload to reconnect.")
                            }
                        };
                        respond(id, Err(message.into()))?;
                    }
                }
            }
            continue;
        }
        let result = workspace::dispatch(root, &state, &req.session_id, req.request);
        respond(id, result)?;
    }
    Ok(())
}
