// One local browser connection owns this process and its harness sessions.
// EOF drops Shared and stops any children whose protocol client disconnected.
use crate::workspace::{self, Command, ExternalSessionRequest, Shared};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::Path,
    sync::mpsc::{sync_channel, TrySendError},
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

pub fn serve(root: &Path) -> Result<()> {
    let state = Shared::default();
    // Discovery can wait on a separate provider process. Keep the stdio loop
    // available for live turns, and only pass a captured folder to the worker.
    let (discovery, jobs) = sync_channel::<(Value, ExternalSessionRequest)>(1);
    std::thread::spawn(move || {
        for (id, job) in jobs {
            if respond(id, job.run()).is_err() {
                break;
            }
        }
    });
    for line in io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line?)?;
        let id = message["id"].clone();
        let req = match serde_json::from_value::<Request>(message) {
            Ok(req) => req,
            Err(err) => {
                respond(id, Err(err.to_string()))?;
                continue;
            }
        };
        if let Some(job) =
            workspace::external_session_request(&state, &req.session_id, &req.request)
        {
            match job {
                Err(err) => respond(id, Err(err))?,
                Ok(job) => match discovery.try_send((id, job)) {
                    Ok(()) => {}
                    Err(TrySendError::Full((id, _))) => respond(
                        id,
                        Err("Session discovery is busy. Try again shortly.".into()),
                    )?,
                    Err(TrySendError::Disconnected((id, _))) => respond(
                        id,
                        Err("Session discovery has stopped. Reload to reconnect.".into()),
                    )?,
                },
            }
            continue;
        }
        let request_id = req.id;
        let result =
            workspace::dispatch(root, &state, &req.session_id, req.request, move |event| {
                send(json!({"channel":request_id,"event":event}))
            });
        respond(id, result)?;
    }
    Ok(())
}
