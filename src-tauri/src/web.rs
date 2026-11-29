// One local browser connection owns this process and its harness sessions.
// EOF drops Shared and stops any children whose protocol client disconnected.
use crate::workspace::{self, Command, Shared};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::Path,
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

pub fn serve(root: &Path) -> Result<()> {
    let state = Shared::default();
    for line in io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line?)?;
        let id = message["id"].clone();
        let result = serde_json::from_value::<Request>(message)
            .map_err(|e| e.to_string())
            .and_then(|req| {
                let request_id = req.id;
                workspace::dispatch(root, &state, &req.session_id, req.request, move |event| {
                    send(json!({"channel":request_id,"event":event}))
                })
            });
        send(match result {
            Ok(value) => json!({"id":id,"result":value}),
            Err(error) => json!({"id":id,"error":error}),
        })?;
    }
    Ok(())
}
