use super::{markup, Visual};
use crate::diagram_preview::{
    browser, browser_command, check_worker, run_browser, run_worker, write_worker_result, Preview,
};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::json;
use std::{fs, io, path::Path, process::Stdio, time::Duration};

const FRAME: &str = include_str!("../../../src/chat-visual-frame.html");
const TIMEOUT: Duration = Duration::from_secs(16);
const MAX_SCREENSHOT: u64 = 2 * 1024 * 1024;

#[derive(Deserialize)]
struct Payload {
    visual: Visual,
    width: u32,
    dark: bool,
}

pub(super) fn render(
    root: &Path,
    run: &str,
    visual: Visual,
    width: u32,
    dark: bool,
) -> Result<Preview> {
    run_worker(
        "--chat-visual-preview-worker",
        root,
        run,
        &json!({
            "visual":visual,"width":width,"dark":dark
        }),
    )
}

pub fn worker(parent: libc::pid_t, root: &Path, run: &str) -> Result<()> {
    let active = || check_worker(parent, root, run);
    write_worker_result((|| {
        active()?;
        let payload: Payload = serde_json::from_reader(io::stdin().lock())?;
        screenshot(payload, active)
    })())
}

fn screenshot(payload: Payload, active: impl Fn() -> Result<()>) -> Result<Preview> {
    let Payload {
        visual,
        width,
        dark,
    } = payload;
    // Validate at the worker boundary before writing any browser input.
    let visual = visual.compile()?;
    ensure!((320..=1200).contains(&width), "Invalid preview width.");
    let height = visual.height;
    let scheme = if dark { "dark" } else { "light" };
    let frame = FRAME
        .replacen("/* scheme */ light", scheme, 1)
        .replacen("/* generated css */", &visual.css, 1)
        .replacen("<!-- generated body -->", &visual.html, 1);
    let scratch = tempfile::Builder::new()
        .prefix("workspace-chat-visual-")
        .tempdir()?;
    let input = scratch.path().join("preview.html");
    let output = scratch.path().join("preview.png");
    // Use a private Chrome profile and scratch page with no app DOM or
    // native bridge. An explicit frame width avoids Chrome's minimum window
    // width when previewing narrow chats. Sharing the empty scratch page's
    // origin keeps Chrome from capturing an unpainted out-of-process frame.
    // The sandbox disables scripts, forms, and top-level navigation. The
    // shared source compiler and CSP prevent resource loads.
    fs::write(
        &input,
        format!(
            r#"<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>html,body{{margin:0;overflow:hidden}}iframe{{display:block;border:0}}</style>
<iframe sandbox="allow-same-origin" width="{width}" height="{height}" srcdoc="{}"></iframe>"#,
            markup::escaped(&frame),
        ),
    )?;
    let url = tauri::Url::from_file_path(&input)
        .map_err(|()| anyhow::anyhow!("Could not open the local visual preview."))?;
    let mut command = browser_command(&browser()?, &scratch.path().join("profile"));
    command
        .args([
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            "--run-all-compositor-stages-before-draw",
            "--virtual-time-budget=1500",
        ])
        .arg(format!("--window-size={width},{}", height.max(256)))
        .arg(format!("--screenshot={}", output.display()))
        .arg(url.as_str())
        .stdout(Stdio::null());
    run_browser(
        command,
        TIMEOUT,
        active,
        "The chat visual preview timed out. Try simplifying its layout.",
    )?;
    ensure!(
        fs::metadata(&output)
            .context("Chrome did not produce a screenshot. Check its installation and try again.")?
            .len()
            <= MAX_SCREENSHOT,
        "The screenshot is too large. Try a smaller preview."
    );
    let png = fs::read(&output)?;
    let screenshot = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
        .context("Chrome returned an invalid screenshot.")?;
    ensure!(
        screenshot.width() >= width && screenshot.height() >= height,
        "Chrome returned a smaller screenshot than requested. Try a larger viewport."
    );
    let png = if screenshot.width() == width && screenshot.height() == height {
        png
    } else {
        let mut cropped = io::Cursor::new(Vec::new());
        screenshot
            .crop_imm(0, 0, width, height)
            .write_to(&mut cropped, image::ImageFormat::Png)?;
        cropped.into_inner()
    };
    Ok(Preview {
        png: STANDARD.encode(png),
        report: json!({"title":visual.title,"width":width,"height":height,"scheme":scheme}),
    })
}
