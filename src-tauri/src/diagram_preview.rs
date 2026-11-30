use crate::diagram::Diagram;
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const TIMEOUT: Duration = Duration::from_secs(12);
const POLL_INTERVAL: Duration = Duration::from_millis(60);
const MAX_SCROLL: u32 = 100_000;
const MAX_PNG_BYTES: usize = 6 * 1024 * 1024;
const MAX_REPORT_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    diagram: Diagram,
    #[serde(default)]
    scroll_x: u32,
    #[serde(default)]
    scroll_y: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Preview {
    pub png: String,
    pub report: Value,
}

#[derive(Deserialize, Serialize)]
enum Outcome {
    Rendered(Preview),
    Failed(String),
}

fn now() -> Result<i64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64)
}

pub fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS diagram_previews (
            session TEXT NOT NULL,
            run TEXT NOT NULL,
            id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
            request TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            claimed INTEGER NOT NULL DEFAULT 0,
            outcome TEXT,
            PRIMARY KEY (session, run)
        );",
    )?;
    prune(db)
}

fn prune(db: &Connection) -> Result<()> {
    db.pragma_update(None, "secure_delete", true)?;
    db.execute(
        "DELETE FROM diagram_previews WHERE expires_at <= ?",
        [now()?],
    )?;
    Ok(())
}

pub fn discard_run(db: &Connection, session: &str, run: &str) -> Result<()> {
    db.pragma_update(None, "secure_delete", true)?;
    db.execute(
        "DELETE FROM diagram_previews WHERE session = ? AND run = ?",
        params![session, run],
    )?;
    Ok(())
}

pub fn render(db: &Connection, session: &str, run: &str, request: Request) -> Result<Preview> {
    request.diagram.validate()?;
    ensure!(
        request.scroll_x <= MAX_SCROLL && request.scroll_y <= MAX_SCROLL,
        "Scroll offsets must be within 0–{MAX_SCROLL} CSS pixels."
    );
    let start = Instant::now();
    prune(db)?;
    let request =
        json!({"diagram": request.diagram,"scrollX": request.scroll_x,"scrollY": request.scroll_y});
    let id: String = db.query_row(
        "INSERT INTO diagram_previews (session, run, request, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (session, run) DO NOTHING RETURNING id",
        params![session, run, request.to_string(), now()? + TIMEOUT.as_millis() as i64],
        |row| row.get(0),
    ).optional()?.context("This turn already has a diagram preview in progress. Wait for it to finish before retrying.")?;
    let result = wait(db, session, run, &id, start);
    // Also remove failed, unclaimed and timed-out requests. Match the unique ID so a late
    // response or a retry cannot erase another request from the same turn.
    db.execute(
        "DELETE FROM diagram_previews WHERE session = ? AND run = ? AND id = ?",
        params![session, run, id],
    )?;
    result
}

fn wait(db: &Connection, session: &str, run: &str, id: &str, start: Instant) -> Result<Preview> {
    while start.elapsed() < TIMEOUT {
        let outcome: Option<Option<String>> = db
            .query_row(
                "SELECT outcome FROM diagram_previews WHERE session = ? AND run = ? AND id = ?",
                params![session, run, id],
                |row| row.get(0),
            )
            .optional()?;
        match outcome {
            Some(Some(value)) => match serde_json::from_str(&value)? {
                Outcome::Rendered(preview) => return Ok(preview),
                Outcome::Failed(error) => {
                    bail!("The document panel could not render the preview. {error}")
                }
            },
            Some(None) => thread::sleep(POLL_INTERVAL),
            None => bail!("The diagram preview expired or its workspace session ended."),
        }
    }
    bail!("The diagram preview timed out. Keep this session open in the workspace and retry.")
}

pub fn take(db: &Connection, session: &str, run: &str) -> Result<Value> {
    let time = now()?;
    // Most polls have no work. Only acquire a write lock when a claim is possible.
    let id: Option<String> = db
        .query_row(
            "SELECT id FROM diagram_previews WHERE session = ? AND run = ? AND claimed = 0 AND expires_at > ?",
            params![session, run, time],
            |row| row.get(0),
        )
        .optional()?;
    let Some(id) = id else {
        return Ok(Value::Null);
    };
    let request: Option<String> = db
        .query_row(
            "UPDATE diagram_previews SET claimed = 1
             WHERE session = ? AND run = ? AND id = ? AND claimed = 0 AND expires_at > ? RETURNING request",
            params![session, run, id, time],
            |row| row.get(0),
        )
        .optional()?;
    let Some(request) = request else {
        return Ok(Value::Null);
    };
    let mut request: Value = serde_json::from_str(&request)?;
    request["id"] = json!(id);
    Ok(request)
}

fn valid_png(png: &str) -> bool {
    let unpadded = png.trim_end_matches('=');
    png.len() <= MAX_PNG_BYTES
        && png.len().is_multiple_of(4)
        && png.len() - unpadded.len() <= 2
        && png.starts_with("iVBORw0KGgo")
        && unpadded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

pub fn finish(
    db: &Connection,
    session: &str,
    run: &str,
    id: &str,
    preview: Option<Preview>,
    error: Option<String>,
) -> Result<()> {
    let outcome = match (preview, error) {
        (Some(preview), None)
            if valid_png(&preview.png)
                && preview.report.is_object()
                && serde_json::to_vec(&preview.report)?.len() <= MAX_REPORT_BYTES =>
        {
            Outcome::Rendered(preview)
        }
        (None, Some(error)) if !error.trim().is_empty() => {
            Outcome::Failed(error.chars().take(512).collect())
        }
        _ => Outcome::Failed("The workspace returned an invalid diagram preview.".to_owned()),
    };
    db.execute(
        "UPDATE diagram_previews SET outcome = ? WHERE session = ? AND run = ? AND id = ?
         AND claimed = 1 AND outcome IS NULL AND expires_at > ?",
        params![serde_json::to_string(&outcome)?, session, run, id, now()?],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    // Real connection boundaries matter because the MCP and workspace run separately.
    #[test]
    fn round_trip_claims_once_and_consumes_the_preview_without_changing_the_document() -> Result<()>
    {
        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir = TempDir(std::env::temp_dir().join(format!(
            "repo-workspace-preview-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
        )));
        std::fs::create_dir(&dir.0)?;
        let path = dir.0.join("artifact.sqlite");
        let mcp = crate::store::open(&path)?;
        initialize(&mcp)?;
        let peer = thread::spawn(move || -> Result<()> {
            let workspace = crate::store::connect(&path)?;
            let start = Instant::now();
            let claimed = loop {
                let request = take(&workspace, "chat", "turn")?;
                if !request.is_null() {
                    break request;
                }
                ensure!(
                    start.elapsed() < Duration::from_secs(4),
                    "No preview was queued"
                );
                thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(claimed["scrollX"], 0);
            assert_eq!(claimed["scrollY"], 200);
            assert_eq!(claimed["diagram"]["nodes"][0]["label"], "Start");
            assert!(take(&workspace, "chat", "turn")?.is_null());
            let id = claimed["id"].as_str().unwrap();
            finish(
                &workspace,
                "another chat",
                "turn",
                id,
                None,
                Some("unrelated".into()),
            )?;
            finish(
                &workspace,
                "chat",
                "another turn",
                id,
                None,
                Some("stale run".into()),
            )?;
            finish(
                &workspace,
                "chat",
                "turn",
                "stale id",
                None,
                Some("stale request".into()),
            )?;
            finish(&workspace, "chat", "turn", id, Some(Preview {
                png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=".into(),
                report: json!({"viewport":{"width":420},"observations":[]}),
            }), None)?;
            finish(
                &workspace,
                "chat",
                "turn",
                id,
                None,
                Some("duplicate response".into()),
            )?;
            Ok(())
        });
        let preview = render(
            &mcp,
            "chat",
            "turn",
            serde_json::from_value(json!({
                "diagram":{"id":"preview","nodes":[{"id":"start","label":"Start"}],"edges":[]},
                "scroll_y":200
            }))?,
        );
        peer.join().expect("workspace renderer panicked")?;
        assert_eq!(preview?.report["viewport"]["width"], 420);
        let entries: i64 =
            mcp.query_row("SELECT count(*) FROM diagram_previews", [], |r| r.get(0))?;
        assert_eq!(entries, 0);
        assert!(crate::store::snapshot(&mcp)?.is_null());
        Ok(())
    }

    #[test]
    fn expired_and_unclaimed_previews_cannot_receive_image_data() -> Result<()> {
        let db = Connection::open_in_memory()?;
        initialize(&db)?;
        db.execute(
            "INSERT INTO diagram_previews (session, run, id, request, expires_at)
             VALUES ('chat', 'turn', 'old', '{}', 0), ('chat', 'next', 'new', '{}', ?)",
            [now()? + 10_000],
        )?;
        assert!(take(&db, "chat", "turn")?.is_null());
        finish(&db, "chat", "next", "new", None, Some("unclaimed".into()))?;
        let outcome: Option<String> = db.query_row(
            "SELECT outcome FROM diagram_previews WHERE id = 'new'",
            [],
            |r| r.get(0),
        )?;
        assert!(outcome.is_none());
        initialize(&db)?;
        assert_eq!(
            db.query_row("SELECT id FROM diagram_previews", [], |r| r
                .get::<_, String>(0))?,
            "new"
        );
        assert!(!take(&db, "chat", "next")?.is_null());
        finish(
            &db,
            "chat",
            "next",
            "new",
            Some(Preview {
                png: "invalid".into(),
                report: json!({}),
            }),
            None,
        )?;
        assert!(wait(&db, "chat", "next", "new", Instant::now())
            .err()
            .unwrap()
            .to_string()
            .contains("invalid diagram preview"));
        discard_run(&db, "chat", "next")?;
        assert!(take(&db, "chat", "next")?.is_null());
        Ok(())
    }
}
