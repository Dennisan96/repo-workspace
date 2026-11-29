use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Clone)]
pub struct Trace {
    path: PathBuf,
    session: String,
    run: Option<String>,
}
impl Trace {
    pub fn new(root: &Path, session: &str, run: Option<&str>) -> Result<Self> {
        ensure!(
            session.len() == 36 && session.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'),
            "Invalid trace session"
        );
        let dir = root.join("session-events");
        fs::create_dir_all(&dir)?;
        Ok(Self {
            path: dir.join(format!("{session}.jsonl")),
            session: session.into(),
            run: run.map(str::to_owned),
        })
    }
    pub fn record(&self, name: &str, detail: Value) -> Result<()> {
        let event = json!({"at_ms":SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64,
            "session":self.session,"run":self.run,"event":name,"detail":detail});
        let mut line = serde_json::to_vec(&event)?;
        line.push(b'\n');
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&self.path)?
            .write_all(&line)?;
        Ok(())
    }
    pub fn session_run(&self) -> Option<(&str, &str)> {
        Some((&self.session, self.run.as_deref()?))
    }
    pub fn note(&self, name: &str, detail: Value) {
        if let Err(e) = self.record(name, detail) {
            eprintln!("Session trace: {e}")
        }
    }
    pub fn wire(&self, direction: &str, m: &Value) {
        let p = &m["params"];
        let mut detail = json!({});
        for (k, v) in [
            ("method", &m["method"]),
            ("type", &m["type"]),
            ("subtype", &m["subtype"]),
            ("rpc_id", &m["id"]),
            ("request_id", &m["request_id"]),
            ("thread", &p["threadId"]),
            ("turn", &p["turnId"]),
            ("item", &p["item"]["id"]),
            ("item_type", &p["item"]["type"]),
            ("tool", &p["item"]["tool"]),
            ("state", &p["item"]["status"]),
            ("error_code", &m["error"]["code"]),
            ("stream_event", &m["event"]["type"]),
        ] {
            if !v.is_null() {
                detail[k] = v.clone()
            }
        }
        if let Some(text) = p["delta"]
            .as_str()
            .or_else(|| m["event"]["delta"]["text"].as_str())
        {
            detail["delta_bytes"] = json!(text.len());
        }
        self.note(direction, detail);
    }
}
