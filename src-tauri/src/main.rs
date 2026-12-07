mod artifact_updates;
mod chat_updates;
mod chat_visuals;
mod citation_upkeep;
mod claude_commands;
mod claude_sessions;
mod clipboard;
mod code_evidence;
mod codex_sessions;
mod diagram;
mod diagram_preview;
mod document_patch;
mod harness;
mod mcp;
mod native_handoff;
mod native_history;
mod output_images;
mod preview_receipts;
mod provider;
mod repo_markdown;
mod review_queue;
mod session_followup;
mod session_images;
mod session_management;
mod session_runtime;
mod session_store;
mod store;
mod trace;
mod web;
mod workspace;
use anyhow::{ensure, Result};
use serde_json::Value;
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{Emitter, Manager, State};
use workspace::{Command, Shared};

#[tauri::command]
async fn workspace_request(
    app: tauri::AppHandle,
    state: State<'_, Shared>,
    session_id: String,
    request: Command,
) -> Result<Value, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let state = state.inner().clone();
    let order = state.desktop_order(&session_id)?.lock_owned().await;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(job) = workspace::bound_provider_request(&root, &state, &session_id, &request) {
            drop(order);
            return job?.run();
        }
        if let Some(job) = workspace::repository_request(&root, &state, &session_id, &request) {
            drop(order);
            return job?.run();
        }
        let result = workspace::dispatch(&root, &state, &session_id, request);
        drop(order);
        result
    })
    .await
    .map_err(|e| e.to_string())?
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
#[derive(Default)]
struct QuitPrompt(AtomicBool);

fn confirm_quit(app: &tauri::AppHandle) {
    if app.state::<QuitPrompt>().0.swap(true, Ordering::AcqRel) {
        return;
    }
    let dialog = rfd::AsyncMessageDialog::new()
        .set_title("Quit Repo Workspace?")
        .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
            "Keep working".into(),
            "Stop and quit".into(),
            "Cancel".into(),
        ));
    let dialog = match app.get_webview_window("main") {
        Some(window) => dialog.set_parent(&window),
        None => dialog,
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // A save or poll can hold the workspace lock without running an agent.
        // Finish that check off the event loop before showing the quit prompt.
        let state = app.state::<Shared>().inner().clone();
        let count = tauri::async_runtime::spawn_blocking(move || state.active_sessions())
            .await
            .unwrap_or(1);
        let stop = count == 0
            || {
                let message = if count == 1 {
                    "Quitting stops the running agent turn. Your saved documents remain available."
                        .into()
                } else {
                    format!("Quitting stops {count} running agent turns. Your saved documents remain available.")
                };
                dialog.set_description(message).show().await
                    == rfd::MessageDialogResult::Custom("Stop and quit".into())
            };
        if stop {
            let shutdown = app.clone();
            // Joining workers can wait for a final SQLite commit. Leave the desktop event loop free.
            let _ = tauri::async_runtime::spawn_blocking(move || {
                shutdown.state::<Shared>().shutdown();
            })
            .await;
        }
        app.state::<QuitPrompt>().0.store(false, Ordering::Release);
        if stop {
            app.exit(0);
        }
    });
}

#[cfg(target_os = "macos")]
const QUIT: &str = "workspace-quit";

#[cfg(target_os = "macos")]
fn desktop_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem};
    let menu = Menu::default(app)?;
    // The macOS app submenu ends with Cocoa's native Quit, which bypasses ExitRequested.
    if let Some(app_menu) = menu.items()?.first().and_then(|item| item.as_submenu()) {
        if let Some(quit) = app_menu.items()?.last() {
            app_menu.remove(quit)?;
            app_menu.append(&MenuItem::with_id(
                app,
                QUIT,
                format!("Quit {}", app.package_info().name),
                true,
                Some("CmdOrCtrl+Q"),
            )?)?;
        }
    }
    Ok(menu)
}

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().collect();
    if args.get(1).is_some_and(|a| a == "--downgrade-sessions") {
        ensure!(
            args.len() == 3,
            "Usage: repo-workspace --downgrade-sessions <workspace-data-directory>"
        );
        if session_store::downgrade(Path::new(&args[2]))? {
            println!("Workspace restored to the previous app's format.");
        } else {
            println!("Workspace is already in the previous app's format.");
        }
        return Ok(());
    }
    if args.get(1).is_some_and(|a| a == "--citation-upkeep-worker") {
        ensure!(args.len() == 2, "Expected a citation upkeep job on stdin.");
        return code_evidence::upkeep::worker();
    }
    citation_upkeep::enable_worker();
    if args.get(1).is_some_and(|a| a == "--diagram-preview-worker") {
        ensure!(
            args.len() == 5,
            "Expected preview parent, data directory and run ID."
        );
        let parent = args[2].to_string_lossy().parse()?;
        let run = args[4].to_string_lossy();
        workspace::ensure_id(&run)?;
        return diagram_preview::worker(parent, Path::new(&args[3]), &run);
    }
    if args
        .get(1)
        .is_some_and(|a| a == "--chat-visual-preview-worker")
    {
        ensure!(
            args.len() == 5,
            "Expected preview parent, data directory and run ID."
        );
        let parent = args[2].to_string_lossy().parse()?;
        let run = args[4].to_string_lossy();
        workspace::ensure_id(&run)?;
        return chat_visuals::worker(parent, Path::new(&args[3]), &run);
    }
    if args.get(1).is_some_and(|a| a == "--resume-native") {
        ensure!(
            args.len() == 5,
            "Copy a fresh resume command from Repo Workspace."
        );
        return native_handoff::launch(
            Path::new(&args[2]),
            &args[3].to_string_lossy(),
            &args[4].to_string_lossy(),
        );
    }
    if args.get(1).is_some_and(|a| a == "--artifact-mcp") {
        ensure!(
            matches!(args.len(), 4 | 6 | 7),
            "Expected database, harness and optional trace IDs and folder"
        );
        let db = Path::new(&args[2]);
        let trace = if args.len() >= 6 {
            workspace::ensure_id(&args[5].to_string_lossy())?;
            Some(trace::Trace::new(
                db.parent().unwrap(),
                &args[4].to_string_lossy(),
                Some(&args[5].to_string_lossy()),
            )?)
        } else {
            None
        };
        let folder = args.get(6).map(Path::new);
        return mcp::serve(db, &args[3].to_string_lossy(), trace.as_ref(), folder);
    }
    if args.get(1).is_some_and(|a| a == "--web-stdio") {
        return web::serve(Path::new(
            args.get(2)
                .ok_or_else(|| anyhow::anyhow!("Missing web data directory"))?,
        ));
    }
    let builder = tauri::Builder::default()
        .manage(Shared::default())
        .manage(QuitPrompt::default());
    #[cfg(target_os = "macos")]
    let builder = builder.menu(desktop_menu).on_menu_event(|app, event| {
        if event.id() == QUIT {
            app.exit(0);
        }
    });
    let app = builder
        .setup(|app| {
            let handle = app.handle().clone();
            app.state::<Shared>().chat_updates.attach(move |frame| {
                let _ = handle.emit(chat_updates::EVENT, frame);
            });
            let handle = app.handle().clone();
            match artifact_updates::watch(&app.path().app_data_dir()?, move |revision| {
                let _ = handle.emit(artifact_updates::EVENT, revision);
            }) {
                Ok(watcher) => {
                    app.manage(watcher);
                }
                Err(error) => eprintln!("Could not watch workspace documents: {error}"),
            }
            match citation_upkeep::start(&app.path().app_data_dir()?) {
                Ok(scheduler) => {
                    app.manage(scheduler);
                }
                Err(error) => eprintln!("Could not start citation upkeep: {error}"),
            }
            workspace::recover_followups(&app.path().app_data_dir()?, &app.state::<Shared>());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            workspace_request,
            choose_repo,
            open_link,
            clipboard::copy_review
        ])
        .build(tauri::generate_context!())?;
    app.run(|app, event| match event {
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if app.state::<Shared>().needs_quit_check() => {
            api.prevent_close();
            confirm_quit(app);
        }
        tauri::RunEvent::ExitRequested { api, .. } if app.state::<Shared>().needs_quit_check() => {
            api.prevent_exit();
            confirm_quit(app);
        }
        _ => {}
    });
    Ok(())
}
