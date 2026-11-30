mod claude_commands;
mod claude_sessions;
mod clipboard;
mod code_evidence;
mod codex_sessions;
mod diagram;
mod diagram_preview;
mod harness;
mod mcp;
mod repo_markdown;
mod review_queue;
mod store;
mod trace;
mod web;
mod workspace;
use anyhow::{ensure, Result};
use serde_json::Value;
use std::path::Path;
use tauri::{ipc::Channel, Manager, State};
use workspace::{Command, Shared};

#[tauri::command]
async fn workspace_request(
    app: tauri::AppHandle,
    state: State<'_, Shared>,
    session_id: String,
    request: Command,
) -> Result<Value, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    if matches!(request, Command::Start { .. }) {
        return Err("Start requires an event channel".into());
    }
    if let Some(job) = workspace::provider_request(&state, &session_id, &request) {
        let job = job?;
        return tauri::async_runtime::spawn_blocking(move || job.run())
            .await
            .map_err(|e| e.to_string())?;
    }
    workspace::dispatch(&root, &state, &session_id, request, |_| Ok(()))
}

#[tauri::command]
fn start(
    app: tauri::AppHandle,
    state: State<Shared>,
    session_id: String,
    run_id: String,
    harness: String,
    resume: Option<String>,
    events: Channel<Value>,
) -> Result<Value, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    workspace::dispatch(
        &root,
        &state,
        &session_id,
        Command::Start {
            run_id,
            harness,
            resume,
        },
        move |event| Ok(events.send(event)?),
    )
}
#[tauri::command]
async fn choose_repo(
    app: tauri::AppHandle,
    state: State<'_, Shared>,
    session_id: String,
) -> Result<Value, String> {
    let Some(folder) = rfd::AsyncFileDialog::new().pick_folder().await else {
        return Ok(Value::Null);
    };
    workspace_request(
        app,
        state,
        session_id,
        Command::BindFolder {
            path: folder.path().to_owned(),
        },
    )
    .await
}
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
    let link = tauri::Url::parse(&url).map_err(|e| e.to_string())?;
    if !matches!(link.scheme(), "https" | "http") {
        return Err("Unsupported link".into());
    }
    std::process::Command::new("open")
        .arg(link.as_str())
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}
fn confirm_stop(count: usize) -> bool {
    rfd::MessageDialog::new()
        .set_title("Quit Repo Workspace?")
        .set_description(
            format!("Quitting stops {count} running agent session(s). Your saved documents remain available."),
        )
        .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
            "Keep working".into(),
            "Stop and quit".into(),
            "Cancel".into(),
        ))
        .show()
        == rfd::MessageDialogResult::Custom("Stop and quit".into())
}
fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().collect();
    if args.get(1).is_some_and(|a| a == "--artifact-mcp") {
        ensure!(
            matches!(args.len(), 4 | 6),
            "Expected database, harness and optional trace IDs"
        );
        let db = Path::new(&args[2]);
        let trace = if args.len() == 6 {
            Some(trace::Trace::new(
                db.parent().unwrap(),
                &args[4].to_string_lossy(),
                Some(&args[5].to_string_lossy()),
            )?)
        } else {
            None
        };
        return mcp::serve(db, &args[3].to_string_lossy(), trace.as_ref());
    }
    if args.get(1).is_some_and(|a| a == "--web-stdio") {
        return web::serve(Path::new(
            args.get(2)
                .ok_or_else(|| anyhow::anyhow!("Missing web data directory"))?,
        ));
    }
    let app = tauri::Builder::default()
        .manage(Shared::default())
        .invoke_handler(tauri::generate_handler![
            workspace_request,
            start,
            choose_repo,
            open_link,
            clipboard::copy_review
        ])
        .build(tauri::generate_context!())?;
    app.run(|app, event| {
        let active = || {
            app.state::<Shared>().lock().ok().map_or(1, |mut sessions| {
                sessions
                    .values_mut()
                    .map(|w| w.running().unwrap_or(true))
                    .filter(|active| *active)
                    .count()
            })
        };
        match event {
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } if active() > 0 => {
                if confirm_stop(active()) {
                    app.state::<Shared>().lock().unwrap().clear();
                } else {
                    api.prevent_close();
                }
            }
            tauri::RunEvent::ExitRequested { api, .. } if active() > 0 => {
                if confirm_stop(active()) {
                    app.state::<Shared>().lock().unwrap().clear();
                } else {
                    api.prevent_exit();
                }
            }
            _ => {}
        }
    });
    Ok(())
}
