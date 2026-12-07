mod markup;
mod preview;

use crate::{chat_updates::Op, session_store::Snapshot};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

pub const PREVIEW: &str = "preview_chat_visual";
pub const PUBLISH: &str = "publish_chat_visual";
const MAX_SOURCE: usize = 24 * 1024;
const MAX_TURN_VISUALS: usize = 8;
const MAX_SESSION_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Visual {
    title: String,
    html: String,
    #[serde(default)]
    css: String,
    #[serde(default = "default_height")]
    height: u32,
}

fn default_height() -> u32 {
    280
}

impl Visual {
    fn validate_bounds(&self) -> Result<()> {
        ensure!(
            self.title.chars().take(121).count() <= 120
                && !self.title.trim().is_empty()
                && !self.title.chars().any(char::is_control),
            "Give the visual a title of up to 120 characters."
        );
        ensure!(
            (120..=800).contains(&self.height),
            "Choose a visual height between 120 and 800 CSS pixels."
        );
        ensure!(
            self.html.len() + self.css.len() <= MAX_SOURCE,
            "Keep HTML and CSS within {MAX_SOURCE} UTF-8 bytes combined."
        );
        Ok(())
    }

    fn compile(&self) -> Result<Self> {
        self.validate_bounds()?;
        let html = markup::html(&self.html)?;
        markup::css(&self.css)?;
        Ok(Self {
            html,
            title: self.title.trim().to_owned(),
            css: self.css.clone(),
            height: self.height,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Scheme {
    Light,
    Dark,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewRequest {
    visual: Visual,
    #[serde(default = "default_width")]
    width: u32,
    scheme: Option<Scheme>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PublishRequest {
    visual: Visual,
    operation_id: String,
}

fn default_width() -> u32 {
    480
}

pub fn tools() -> [Value; 2] {
    let visual = json!({"type":"object","required":["title","html"],"additionalProperties":false,"properties":{
        "title":{"type":"string","minLength":1,"maxLength":120,"description":"Accessible visual title shown above the frame."},
        "html":{"type":"string","minLength":1,"maxLength":MAX_SOURCE,"description":"HTML fragment using semantic tags such as figure, div, p, table, and details/summary. For interactions use details or labelled radio/checkbox inputs with CSS. Explicitly close non-void tags. Scripts, external assets, links, SVG, and inline style attributes are unavailable."},
        "css":{"type":"string","maxLength":MAX_SOURCE,"description":"Local stylesheet. Style with --visual-bg, --visual-ink, --visual-muted, --visual-border and --visual-accent. Use fluid layout and optional @media with min-width or max-width. No external resources."},
        "height":{"type":"integer","minimum":120,"maximum":800,"default":default_height(),"description":"Preferred height in CSS pixels. Content can scroll inside the frame."}
    }});
    [
        json!({
            "name":PREVIEW,
            "description":"Render a self-contained HTML visual for this chat, even without a document. Returns a PNG and its viewport dimensions. Inspect the preview and correct any clipping before calling publish_chat_visual with the same visual.",
            "annotations":{"readOnlyHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","required":["visual"],"additionalProperties":false,"properties":{
                "visual":visual,
                "width":{"type":"integer","minimum":320,"maximum":1200,"default":default_width(),"description":"Preview width in CSS pixels. Try 320 to check a narrow chat."},
                "scheme":{"enum":["light","dark"],"description":"Defaults to the workspace color scheme."}
            }}
        }),
        json!({
            "name":PUBLISH,
            "description":"Publish a previewed HTML visual inline on the current chat turn. Requires no document. Reuse the same operation_id and visual when retrying. The workspace inserts it automatically, so follow with ordinary text and keep the HTML source out of the reply.",
            "annotations":{"readOnlyHint":false,"idempotentHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","required":["visual","operation_id"],"additionalProperties":false,"properties":{
                "visual":visual,
                "operation_id":{"type":"string","pattern":"^[A-Za-z0-9_-]{1,64}$"}
            }}
        }),
    ]
}

pub fn call(
    db: &mut Connection,
    root: &Path,
    session: &str,
    run: &str,
    name: &str,
    args: &Value,
) -> Result<Value> {
    match name {
        PREVIEW => {
            let request = PreviewRequest::deserialize(args)
                .context("Pass a visual, optional width, and optional light or dark scheme.")?;
            ensure!(
                (320..=1200).contains(&request.width),
                "Choose a preview width between 320 and 1200 CSS pixels."
            );
            request.visual.validate_bounds()?;
            let dark = match request.scheme {
                Some(Scheme::Dark) => true,
                Some(Scheme::Light) => false,
                None => crate::session_store::workspace_uses_dark_theme(db)?,
            };
            let result = preview::render(root, run, request.visual, request.width, dark)?;
            Ok(json!({"content":[
                {"type":"text","text":result.report.to_string()},
                {"type":"image","mimeType":"image/png","data":result.png}
            ]}))
        }
        PUBLISH => {
            let request = PublishRequest::deserialize(args)
                .context("Pass a visual and a stable operation_id for retries.")?;
            let id = publish(db, session, run, request)?;
            Ok(
                json!({"content":[{"type":"text","text":json!({"status":"published","visualId":id}).to_string()}]}),
            )
        }
        _ => unreachable!("visual tool dispatch"),
    }
}

pub fn ensure_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_visuals(
            session TEXT NOT NULL,
            run TEXT NOT NULL,
            id TEXT NOT NULL,
            operation_id TEXT NOT NULL,
            title TEXT NOT NULL,
            height INTEGER NOT NULL,
            source TEXT NOT NULL,
            PRIMARY KEY(session,id),
            UNIQUE(session,run,operation_id)
         )",
    )?;
    Ok(())
}

fn publish(
    db: &mut Connection,
    session: &str,
    run: &str,
    request: PublishRequest,
) -> Result<String> {
    let operation = &request.operation_id;
    ensure!(
        (1..=64).contains(&operation.len())
            && operation
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_')),
        "Use 1–64 letters, digits, hyphens or underscores for operation_id."
    );
    let visual = request.visual.compile()?;
    let source = serde_json::to_string(&request.visual)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let active: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_heads h JOIN turn_runs t ON h.run=t.run AND h.session=t.session
         WHERE h.session=? AND h.run=? AND json_extract(t.progress,'$.state') IN ('starting','running','awaiting_input'))",
        (session, run), |row| row.get(0),
    )?;
    ensure!(active, "The chat visual's turn has ended.");
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT id,source FROM session_visuals WHERE session=? AND run=? AND operation_id=?",
            (session, run, operation),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((id, existing_source)) = existing {
        ensure!(source == existing_source, "This operation_id already published a different visual. Use a new operation_id for a new visual.");
        return Ok(id);
    }
    let (count, bytes): (usize, usize) = tx.query_row(
        "SELECT count(*) FILTER (WHERE run=?), coalesce(sum(length(CAST(source AS BLOB))),0)
         FROM session_visuals WHERE session=?",
        (run, session),
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    ensure!(
        count < MAX_TURN_VISUALS,
        "This turn has reached its visual limit of {MAX_TURN_VISUALS}."
    );
    ensure!(bytes + source.len() <= MAX_SESSION_BYTES, "This chat has reached its visual storage limit. Start a new chat to publish another visual.");
    let id = crate::session_store::new_id(&tx)?;
    tx.execute(
        "INSERT INTO session_visuals(session,run,id,operation_id,title,height,source) VALUES (?,?,?,?,?,?,?)",
        params![session, run, id, operation, visual.title, visual.height, source],
    )?;
    tx.commit()?;
    Ok(id)
}

pub fn read(db: &Connection, session: &str, id: &str) -> Result<Value> {
    let source: String = db.query_row(
        "SELECT source FROM session_visuals WHERE session=? AND id=? AND length(CAST(source AS BLOB)) <= ?",
        (session, id, 6 * MAX_SOURCE + 1024), |row| row.get(0),
    ).optional()?.context("This visual attachment is unavailable.")?;
    let result = serde_json::from_str::<Visual>(&source)
        .map_err(anyhow::Error::from)
        .and_then(|visual| visual.compile())
        .context("This visual attachment could not be read.")?;
    Ok(serde_json::to_value(result)?)
}

// Project durable metadata only. Session history keeps the card even if the
// attachment is later absent. The source itself is fetched on demand.
pub fn attach(db: &Connection, session: &str, snapshot: &mut Snapshot) -> Result<Vec<Op>> {
    let Some(turn) = snapshot.turn.as_ref().filter(|turn| turn.accepted) else {
        return Ok(Vec::new());
    };
    let run = &turn.run_id;
    let mut statement = db.prepare_cached(
        "SELECT id,title,height FROM session_visuals WHERE session=? AND run=? ORDER BY rowid",
    )?;
    let rows = statement.query_map((session, run), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, u32>(2)?,
        ))
    })?;
    let mut ops = Vec::new();
    let items = snapshot.chat["items"].as_array_mut().expect("chat items");
    for row in rows {
        let (visual_id, title, height) = row?;
        let id = format!("visual:{visual_id}");
        if items.iter().rev().any(|item| item["id"] == id) {
            continue;
        }
        let item = json!({"id":id,"kind":"visual","runId":run,"visualId":visual_id,"title":title,"height":height});
        items.push(item.clone());
        ops.push(Op::upsert(item));
    }
    Ok(ops)
}

pub use preview::worker;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_store::{self, Status};

    #[test]
    fn visual_publication_recovers_with_its_turn_and_missing_data_keeps_the_reference() -> Result<()>
    {
        let root = tempfile::tempdir()?;
        let mut db = session_store::open(root.path())?;
        let progress = json!({
            "runId":"turn","state":"running","accepted":true,
            "requests":[],"userItem":{"id":"turn","kind":"user","text":"Benchmark"}
        });
        db.execute(
            "INSERT INTO turn_runs VALUES ('turn','chat','{}',?,0)",
            [progress.to_string()],
        )?;
        db.execute("INSERT INTO chat_heads VALUES ('chat',1,'turn')", [])?;
        let request = |html: &str| PublishRequest {
            visual: Visual {
                title: "Benchmarks".into(),
                html: html.into(),
                css: String::new(),
                height: 240,
            },
            operation_id: "benchmark".into(),
        };
        let mut oversized = request("<figure>29 ms</figure>");
        oversized.visual.title = " ".repeat(MAX_SOURCE) + "Benchmarks";
        assert!(publish(&mut db, "chat", "turn", oversized).is_err());
        let id = publish(&mut db, "chat", "turn", request("<figure>29 ms</figure>"))?;
        assert_eq!(
            publish(&mut db, "chat", "turn", request("<figure>29 ms</figure>"))?,
            id
        );
        assert!(publish(&mut db, "chat", "turn", request("<figure>84 ms</figure>")).is_err());
        assert!(publish(&mut db, "peer", "turn", request("<figure>29 ms</figure>")).is_err());
        assert!(read(&db, "peer", &id).is_err());
        assert_eq!(read(&db, "chat", &id)?["html"], "<figure>29 ms</figure>");

        let recovered = session_store::recover(&mut db, root.path(), "chat")?;
        assert!(recovered
            .turn
            .as_ref()
            .is_some_and(|turn| turn.state == Status::Interrupted));
        let mut reloaded = session_store::read(&db, "chat")?;
        assert!(attach(&db, "chat", &mut reloaded)?.is_empty());
        assert!(publish(&mut db, "chat", "turn", request("<figure>29 ms</figure>")).is_err());
        drop(db);

        assert!(session_store::downgrade(root.path())?);
        let legacy = crate::store::connect(&session_store::db_path(root.path()))?;
        let raw: String =
            legacy.query_row("SELECT data FROM chats WHERE session='chat'", [], |row| {
                row.get(0)
            })?;
        assert_eq!(serde_json::from_str::<Value>(&raw)?, reloaded.chat);
        assert_eq!(
            read(&legacy, "chat", &id)?["html"],
            "<figure>29 ms</figure>"
        );
        drop(legacy);

        let db = session_store::open(root.path())?;
        assert_eq!(session_store::read(&db, "chat")?.chat, reloaded.chat);
        assert_eq!(read(&db, "chat", &id)?["html"], "<figure>29 ms</figure>");
        db.execute("DELETE FROM session_visuals WHERE id=?", [&id])?;
        assert!(read(&db, "chat", &id).is_err());
        let reloaded = session_store::read(&db, "chat")?;
        let items = reloaded.chat["items"].as_array().expect("chat items");
        let visual = items
            .iter()
            .find(|item| item["kind"] == "visual")
            .expect("recovered visual");
        assert_eq!(visual["visualId"], id);
        assert_eq!(visual["runId"], "turn");
        assert!(visual.get("html").is_none());
        Ok(())
    }
}
