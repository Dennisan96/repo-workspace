use crate::{
    provider::ProviderKind,
    session_store::{self, FolderBinding, Snapshot, Status},
    workspace::{binary, ensure_id, require_folder},
};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
};

const TERMINAL_ACTIVE: &str = "Close the terminal running this conversation, then try again.";
const OTHER_WORKSPACE: &str =
    "This conversation has a terminal handoff in another chat. Return from that chat first.";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Inspect,
    Prepare,
    Return,
    End,
}

struct Handoff {
    session: String,
    token: String,
    anchor: Option<String>,
}

fn identity<'a>(
    db: &Connection,
    session: &str,
    snapshot: &'a Snapshot,
) -> Result<(ProviderKind, &'a str)> {
    let id = snapshot.chat["remote"].as_str().context(
        "Send a message and wait for a saved conversation before continuing in terminal.",
    )?;
    let harness = if let Some(harness) = snapshot.chat["harness"].as_str() {
        harness.to_owned()
    } else {
        db.query_row(
            "SELECT harness FROM session_catalog WHERE session=?",
            [session],
            |row| row.get(0),
        )
        .optional()?
        .context("The saved conversation's provider is unavailable.")?
    };
    let kind = ProviderKind::try_from(harness.as_str()).map_err(anyhow::Error::msg)?;
    kind.terminal_resume()?;
    kind.validate_resume(id).map_err(anyhow::Error::msg)?;
    Ok((kind, id))
}

fn lease(root: &Path, kind: ProviderKind, id: &str) -> Result<Option<File>> {
    let key = format!("{}:{id}", kind.as_str());
    session_store::lock(root, &format!("native-{:x}", Sha256::digest(key)))
}

fn handoff(db: &Connection, kind: ProviderKind, id: &str) -> Result<Option<Handoff>> {
    Ok(db
        .query_row(
            "SELECT session, token, anchor FROM native_handoffs WHERE harness=? AND remote=?",
            (kind.as_str(), id),
            |row| {
                Ok(Handoff {
                    session: row.get(0)?,
                    token: row.get(1)?,
                    anchor: row.get(2)?,
                })
            },
        )
        .optional()?)
}

pub fn claim_turn(root: &Path, db: &Connection, kind: ProviderKind, id: &str) -> Result<File> {
    let claim = lease(root, kind, id)?
        .context("This provider conversation is in use in another chat or terminal.")?;
    ensure!(
        handoff(db, kind, id)?.is_none(),
        "This conversation has a terminal handoff. Close the terminal and use Return to chat."
    );
    Ok(claim)
}

fn shell_quote(path: &str) -> String {
    format!("'{}'", path.replace('\'', "'\\''"))
}

fn terminal_command(root: &Path, session: &str, token: &str) -> Result<String> {
    let app = std::env::current_exe()?;
    let root = root.canonicalize()?;
    let quote_path = |path: &Path| {
        path.to_str()
            .map(shell_quote)
            .context("The terminal command needs UTF-8 installation and data paths.")
    };
    Ok(format!(
        "{} --resume-native {} {} {}",
        quote_path(&app)?,
        quote_path(&root)?,
        shell_quote(session),
        shell_quote(token)
    ))
}

fn checked_page(
    kind: ProviderKind,
    folder: &Path,
    id: &str,
    cursor: Option<&str>,
) -> Result<Value> {
    let page = kind.read_session(folder, id, cursor, binary).map_err(|error| {
        anyhow::anyhow!(
            "Could not verify the original {} conversation. Open it in its original folder with the same local provider profile, then try again. {error}",
            kind.label()
        )
    })?;
    ensure!(
        page["session"]["id"] == id && page["session"]["folder"].as_str().map(Path::new) == Some(folder),
        "{} returned a different conversation or workspace. Open the original folder and try again.",
        kind.label()
    );
    Ok(page)
}

fn check_idle(kind: ProviderKind, page: &Value) -> Result<()> {
    ensure!(
        page["session"]["active"] != true,
        "This conversation is in use in {}. Close it there and try again.",
        kind.label()
    );
    Ok(())
}

fn check_resume(kind: ProviderKind, folder: &Path, id: &str) -> Result<()> {
    kind.confirm_resume(folder, id, binary).map_err(|error| {
        if error.to_string().contains("active writer") {
            anyhow::anyhow!(
                "This conversation is in use in {}. Close it in the client that owns it, then try again.",
                kind.label()
            )
        } else {
            anyhow::anyhow!("{} could not resume the original conversation. {error}", kind.label())
        }
    })
}

fn messages(page: &Value) -> Result<&[Value]> {
    page["messages"]
        .as_array()
        .map(Vec::as_slice)
        .context("The provider did not return readable conversation history.")
}

fn history_after(
    kind: ProviderKind,
    folder: &Path,
    id: &str,
    mut page: Value,
    anchor: Option<&str>,
) -> Result<Vec<Value>> {
    let mut pages = Vec::new();
    let mut cursors = HashSet::new();
    loop {
        check_idle(kind, &page)?;
        let messages = messages(&page)?;
        if let Some(position) =
            anchor.and_then(|anchor| messages.iter().rposition(|item| item["id"] == anchor))
        {
            pages.push(messages[position + 1..].to_vec());
            break;
        }
        pages.push(messages.to_vec());
        let Some(cursor) = page["nextCursor"].as_str() else {
            ensure!(anchor.is_none(), "The provider history changed while you were away. End the handoff to keep the saved chat and its conversation ID.");
            break;
        };
        ensure!(
            pages.len() < 10 && cursors.insert(cursor.to_owned()),
            "The new conversation history could not be read in full. End the handoff to keep the saved chat and its conversation ID."
        );
        page = checked_page(kind, folder, id, Some(cursor))?;
    }
    Ok(pages.into_iter().rev().flatten().collect())
}

fn bump(db: &Connection, session: &str, snapshot: &Snapshot) -> Result<()> {
    db.execute(
        "INSERT INTO chat_heads VALUES (?, ?, NULL)
         ON CONFLICT(session) DO UPDATE SET revision=excluded.revision",
        (session, snapshot.revision + 1),
    )?;
    Ok(())
}

pub fn request(
    root: &Path,
    session: &str,
    binding: &FolderBinding,
    action: Action,
    handoff_id: Option<&str>,
) -> Result<Value> {
    let mut db = session_store::open(root)?;
    let folder = Path::new(&binding.folder);
    let snapshot = session_store::read(&db, session)?;
    let (kind, id) = identity(&db, session, &snapshot)?;
    session_store::require_binding(&db, session, binding)?;
    let existing = handoff(&db, kind, id)?;
    let describe = |active: Option<&Handoff>| -> Result<Value> {
        Ok(json!({
            "harness": kind.label(),
            "upstreamId": id,
            "handoffId": active.map(|active| &active.token),
            "command": active.map(|active| terminal_command(root, session, &active.token)).transpose()?,
        }))
    };
    if let Some(existing) = &existing {
        ensure!(existing.session == session, "{OTHER_WORKSPACE}");
    }
    if matches!(action, Action::Inspect) {
        return describe(existing.as_ref());
    }

    // The same lock order is used by normal turns and the terminal launcher.
    let _session = session_store::lock(root, session)?
        .context("This chat is in use. Finish its turn or close its terminal and try again.")?;
    crate::session_management::require_open(&db, session)?;
    let _native = lease(root, kind, id)?.context(
        "This conversation is in use in another chat or terminal. Close it and try again.",
    )?;
    let mut current = session_store::recover_locked(&mut db, root, session)?;
    ensure!(
        identity(&db, session, &current)? == (kind, id),
        "The conversation changed. Reopen the handoff."
    );
    ensure!(
        current
            .turn
            .as_ref()
            .is_none_or(|turn| turn.state != Status::Uncertain || turn.uncertain_acknowledged),
        "Review the uncertain delivery in the chat before continuing in terminal."
    );
    let existing = handoff(&db, kind, id)?;
    if let Some(existing) = &existing {
        ensure!(existing.session == session, "{OTHER_WORKSPACE}");
    }

    match action {
        Action::Prepare => {
            if existing.is_some() {
                return describe(existing.as_ref());
            }
            binary(kind)?;
            let mut page = checked_page(kind, folder, id, None)?;
            // Some provider pages contain only tool events.
            let mut scanned = 1;
            let anchor = loop {
                check_idle(kind, &page)?;
                if let Some(message) = messages(&page)?.last() {
                    break Some(
                        message["id"]
                            .as_str()
                            .context("The provider returned a message without an ID.")?
                            .to_owned(),
                    );
                }
                let Some(cursor) = page["nextCursor"].as_str() else {
                    break None;
                };
                ensure!(scanned < 10, "The provider history could not be checked. Try opening the conversation in the original CLI.");
                page = checked_page(kind, folder, id, Some(cursor))?;
                scanned += 1;
            };
            check_resume(kind, folder, id)?;
            let token: String =
                db.query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))?;
            let active = Handoff {
                session: session.into(),
                token,
                anchor,
            };
            let result = describe(Some(&active))?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            session_store::require_binding(&tx, session, binding)?;
            require_folder(folder, &binding.identity)?;
            tx.execute(
                "INSERT INTO native_handoffs VALUES (?,?,?,?,?)",
                params![kind.as_str(), id, session, active.token, active.anchor],
            )?;
            if current.chat["harness"].is_null() {
                current.chat["harness"] = json!(kind.as_str());
                tx.execute(
                    "UPDATE chats SET data=? WHERE session=?",
                    (current.chat.to_string(), session),
                )?;
            }
            bump(&tx, session, &current)?;
            tx.commit()?;
            Ok(result)
        }
        Action::Return | Action::End => {
            let Some(active) = existing else {
                return describe(None);
            };
            ensure!(
                Some(active.token.as_str()) == handoff_id,
                "A newer terminal handoff is ready. Close and reopen this dialog."
            );
            let after = match checked_page(kind, folder, id, None) {
                Ok(page) => {
                    check_idle(kind, &page)?;
                    if matches!(action, Action::Return) {
                        check_resume(kind, folder, id)?;
                        history_after(kind, folder, id, page, active.anchor.as_deref())?
                    } else {
                        Vec::new()
                    }
                }
                Err(error) if matches!(action, Action::Return) => return Err(error),
                Err(_) => Vec::new(),
            };
            let items = current.chat["items"].as_array_mut().expect("chat items");
            let mut known = items
                .iter()
                .filter_map(|item| item["id"].as_str().map(str::to_owned))
                .collect::<HashSet<_>>();
            let before = items.len();
            for mut item in after {
                let Some(id) = item["id"].as_str() else {
                    continue;
                };
                let id = format!("native:{}:{id}", kind.as_str());
                if known.insert(id.clone()) {
                    item["id"] = json!(id);
                    items.push(item);
                }
            }
            let added = items.len() - before;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            session_store::require_binding(&tx, session, binding)?;
            require_folder(folder, &binding.identity)?;
            if added != 0 {
                tx.execute(
                    "UPDATE chats SET data=? WHERE session=?",
                    (current.chat.to_string(), session),
                )?;
            }
            tx.execute("DELETE FROM native_handoffs WHERE session=?", [session])?;
            bump(&tx, session, &current)?;
            tx.commit()?;
            Ok(json!({"upstreamId":id,"added":added}))
        }
        Action::Inspect => unreachable!(),
    }
}

pub fn launch(root: &Path, session: &str, token: &str) -> Result<()> {
    ensure_id(session)?;
    let db = session_store::open(root)?;
    let snapshot = session_store::read(&db, session)?;
    let (kind, id) = identity(&db, session, &snapshot)?;
    let _session = session_store::lock(root, session)?.context(TERMINAL_ACTIVE)?;
    let _native = lease(root, kind, id)?.context(TERMINAL_ACTIVE)?;
    let active =
        handoff(&db, kind, id)?.filter(|active| active.session == session && active.token == token);
    ensure!(
        active.is_some(),
        "This handoff ended. Copy a fresh command from Repo Workspace."
    );
    let (folder, identity): (PathBuf, String) = db.query_row(
        "SELECT folder, identity FROM bindings JOIN folder_identities USING (session) WHERE session=?",
        [session],
        |row| Ok((PathBuf::from(row.get::<_, String>(0)?), row.get(1)?)),
    )?;
    require_folder(&folder, &identity)?;
    let page = checked_page(kind, &folder, id, None)?;
    check_idle(kind, &page)?;
    check_resume(kind, &folder, id)?;
    require_folder(&folder, &identity)?;
    let mut command = crate::workspace::provider_command(&binary(kind)?);
    command
        .args(kind.terminal_resume()?)
        .arg(id)
        .current_dir(folder);
    // Keep the supervising process and ownership lock alive while the
    // interactive CLI handles Ctrl-C and Ctrl-\ in the foreground terminal.
    unsafe {
        libc::signal(libc::SIGINT, libc::SIG_IGN);
        libc::signal(libc::SIGQUIT, libc::SIG_IGN);
        command.pre_exec(|| {
            if libc::signal(libc::SIGINT, libc::SIG_DFL) == libc::SIG_ERR
                || libc::signal(libc::SIGQUIT, libc::SIG_DFL) == libc::SIG_ERR
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let status = command
        .status()
        .with_context(|| format!("Could not start {}.", kind.label()))?;
    if !status.success() {
        bail!(
            "{} exited ({status}). Return to Repo Workspace to retry or end the handoff.",
            kind.label()
        );
    }
    Ok(())
}
