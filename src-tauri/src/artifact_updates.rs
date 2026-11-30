use crate::session_store;
use anyhow::{Context, Result};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use rusqlite::Connection;
use std::{path::Path, sync::mpsc::sync_channel, thread};

pub const EVENT: &str = "workspace-artifact-update";

fn revision(db: &Connection) -> Result<i64> {
    Ok(db.query_row(
        "SELECT revision FROM artifact_revision WHERE id=1",
        [],
        |row| row.get(0),
    )?)
}

pub fn watch(root: &Path, emit: impl Fn(i64) + Send + 'static) -> Result<RecommendedWatcher> {
    let db = session_store::open(root)?;
    let mut previous = revision(&db)?;
    let root = root.canonicalize()?;
    let watched_root = root.clone();
    let database = session_store::UNIFIED_DB_NAME;
    let wal = format!("{database}-wal");
    let (send, wake) = sync_channel(1);
    let signal = send.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
        let dirty = match event {
            Ok(event) => {
                event.need_rescan()
                    || event.paths.iter().any(|path| {
                        path == &watched_root
                            || path
                                .file_name()
                                .is_some_and(|name| name == database || name == wal.as_str())
                    })
            }
            Err(error) => {
                eprintln!("Workspace document event watcher: {error}");
                true
            }
        };
        if dirty {
            let _ = send.try_send(());
        }
    })?;
    watcher.watch(&root, RecursiveMode::NonRecursive)?;
    thread::Builder::new()
        .name("artifact-events".into())
        .spawn(move || {
            while wake.recv().is_ok() {
                match revision(&db) {
                    Ok(current) if current != previous => {
                        previous = current;
                        emit(current);
                    }
                    Ok(_) => {}
                    Err(error) => {
                        eprintln!("Could not read the workspace document revision: {error}")
                    }
                }
            }
        })
        .context("Could not start the workspace document event worker")?;
    // Cover changes committed between the initial read and the watch registration.
    let _ = signal.try_send(());
    Ok(watcher)
}
