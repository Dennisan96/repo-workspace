use crate::{diagram::Diagram, store};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env, fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const SHELL: &str = include_str!("../../dist/diagram-preview-shell.html");
const TIMEOUT: Duration = Duration::from_secs(16);
const MAX_SCROLL: u32 = 100_000;
const MAX_WIDTH: u32 = 10_000;
const FALLBACK_WIDTH: u32 = 420;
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

#[derive(Clone, Copy, Deserialize, Serialize)]
pub enum WidthSource {
    #[serde(rename = "open_panel")]
    Open,
    #[serde(rename = "expected_panel")]
    Expected,
    #[serde(rename = "default_panel")]
    Default,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Preview {
    pub png: String,
    pub report: Value,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Outcome {
    Rendered { preview: Preview },
    Failed { error: String },
}

pub fn record_width(
    db: &Connection,
    session: &str,
    doc_id: Option<&str>,
    width: u32,
    source: WidthSource,
) -> Result<()> {
    ensure!(
        (3..=MAX_WIDTH).contains(&width),
        "Invalid document preview width."
    );
    let source = match source {
        WidthSource::Open => "open_panel",
        WidthSource::Expected => "expected_panel",
        WidthSource::Default => bail!("The default panel width does not need to be stored."),
    };
    db.execute(
        "INSERT INTO diagram_preview_widths VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session, doc_id) DO UPDATE SET
           width=excluded.width, source=excluded.source, updated_at=excluded.updated_at
         WHERE width!=excluded.width OR source!=excluded.source",
        params![
            session,
            doc_id.unwrap_or_default(),
            width,
            source,
            store::now_ms()
        ],
    )?;
    Ok(())
}

fn width_for_session(
    db: &Connection,
    session: &str,
    doc_id: Option<&str>,
) -> Result<(u32, WidthSource)> {
    let saved = db
        .query_row(
            "SELECT width, source FROM diagram_preview_widths
         WHERE (session=?1 AND doc_id IN ('', ?2)) OR (doc_id=?2 AND doc_id!='')
         ORDER BY CASE
           WHEN session=?1 AND doc_id=?2 THEN 0
           WHEN session=?1 THEN 1
           ELSE 2
         END, updated_at DESC, session LIMIT 1",
            params![session, doc_id.unwrap_or_default()],
            |row| Ok((row.get(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    Ok(match saved {
        Some((width, source)) if (3..=MAX_WIDTH).contains(&width) => (
            width,
            if source == "open_panel" {
                WidthSource::Open
            } else {
                WidthSource::Expected
            },
        ),
        _ => (FALLBACK_WIDTH, WidthSource::Default),
    })
}

fn executable(path: &Path) -> bool {
    path.is_absolute()
        && path
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

fn browser() -> Result<PathBuf> {
    if let Some(path) =
        env::var_os("REPO_WORKSPACE_PREVIEW_BROWSER").filter(|path| !path.is_empty())
    {
        let path = PathBuf::from(path);
        ensure!(executable(&path), "Set REPO_WORKSPACE_PREVIEW_BROWSER to the absolute path of a Chrome or Chromium executable.");
        return Ok(path);
    }

    let names = [
        "Google Chrome.app/Contents/MacOS/Google Chrome",
        "Chromium.app/Contents/MacOS/Chromium",
        "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
    let system = PathBuf::from("/Applications");
    let user = env::var_os("HOME").map(|home| PathBuf::from(home).join("Applications"));
    let apps = std::iter::once(system)
        .chain(user)
        .flat_map(|dir| names.map(|name| dir.join(name)));
    let path = env::var_os("PATH").unwrap_or_default();
    let commands = env::split_paths(&path).flat_map(|dir| {
        ["google-chrome", "chromium", "chromium-browser", "msedge"].map(|name| dir.join(name))
    });
    apps.chain(commands).find(|path| executable(path)).context(
        "Diagram preview needs Chrome or Chromium. Install a browser or set REPO_WORKSPACE_PREVIEW_BROWSER to its executable.",
    )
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

pub fn render(
    db: &Connection,
    session: &str,
    doc_id: Option<&str>,
    request: Request,
) -> Result<Preview> {
    request.diagram.validate()?;
    ensure!(
        request.scroll_x <= MAX_SCROLL && request.scroll_y <= MAX_SCROLL,
        "Scroll offsets must be within 0–{MAX_SCROLL} CSS pixels."
    );
    let (width, source) = width_for_session(db, session, doc_id)?;
    let payload = json!({
        "diagram":request.diagram, "scrollX":request.scroll_x, "scrollY":request.scroll_y,
        "panelWidth":width, "widthSource":source,
    });
    render_headless(&browser()?, &payload)
}

fn render_headless(browser: &Path, payload: &Value) -> Result<Preview> {
    let scratch = tempfile::Builder::new()
        .prefix("workspace-preview-")
        .tempdir()?;
    let input = scratch.path().join("preview.html");
    let output = scratch.path().join("result.html");
    let profile = scratch.path().join("profile");
    let html = SHELL.replacen(
        "<!-- diagram preview input -->",
        &format!(
            r#"<script id="preview-input" type="application/json">{}</script>"#,
            payload.to_string().replace('<', "\\u003c")
        ),
        1,
    );
    fs::write(&input, html)?;
    let url = tauri::Url::from_file_path(&input)
        .map_err(|()| anyhow::anyhow!("Could not open the local diagram renderer."))?;
    let mut child = Command::new(browser)
        .args([
            "--headless",
            "--disable-gpu",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-default-apps",
            "--disable-sync",
            "--no-first-run",
            "--no-default-browser-check",
            "--virtual-time-budget=8000",
            "--dump-dom",
        ])
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg(url.as_str())
        .stdin(Stdio::null())
        .stdout(fs::File::create(&output)?)
        .stderr(Stdio::null())
        .spawn()
        .context("Could not start the headless diagram renderer.")?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                ensure!(
                    status.success(),
                    "The headless diagram renderer exited before completing."
                );
                break;
            }
            Ok(None) if start.elapsed() < TIMEOUT => thread::sleep(Duration::from_millis(30)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                result.context("Could not wait for the headless diagram renderer.")?;
                bail!("The headless diagram preview timed out. Try again with a smaller diagram.");
            }
        }
    }
    ensure!(
        fs::metadata(&output)?.len() as usize
            <= SHELL.len() + MAX_PNG_BYTES + MAX_REPORT_BYTES + 24 * 1024,
        "The rendered diagram is too large for a preview."
    );
    let result = fs::read_to_string(output)?;
    let result = result
        .split_once(r#"<script id="preview-result" type="application/json">"#)
        .and_then(|(_, tail)| tail.split_once("</script>"))
        .map(|(json, _)| json.trim())
        .filter(|json| !json.is_empty())
        .context("The headless browser returned no diagram preview. Check its installation and try again.")?;
    match serde_json::from_str::<Outcome>(result)
        .context("The headless browser returned an invalid diagram preview.")?
    {
        Outcome::Rendered { preview } => {
            ensure!(
                valid_png(&preview.png)
                    && preview.report.is_object()
                    && serde_json::to_vec(&preview.report)?.len() <= MAX_REPORT_BYTES,
                "The headless browser returned an invalid diagram preview."
            );
            Ok(preview)
        }
        Outcome::Failed { error } => {
            bail!("The document renderer could not preview this diagram. {error}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_width_prefers_the_pinned_document_then_the_chat_layout() -> Result<()> {
        let db = store::open(Path::new(":memory:"))?;
        crate::session_store::ensure_schema(&db)?;
        let width = |session, doc| -> Result<Value> {
            Ok(serde_json::to_value(width_for_session(&db, session, doc)?)?)
        };
        assert_eq!(width("first", None)?, json!([420, "default_panel"]));
        record_width(&db, "first", None, 360, WidthSource::Expected)?;
        record_width(&db, "first", Some("design"), 470, WidthSource::Open)?;
        record_width(&db, "first", Some("notes"), 700, WidthSource::Open)?;
        assert_eq!(width("first", Some("design"))?, json!([470, "open_panel"]));
        assert_eq!(
            width("first", Some("another"))?,
            json!([360, "expected_panel"])
        );
        assert_eq!(width("second", Some("design"))?, json!([470, "open_panel"]));
        assert_eq!(width("second", None)?, json!([420, "default_panel"]));
        Ok(())
    }
}
