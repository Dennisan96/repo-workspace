use super::{Action, Provider, ProviderKind};
use crate::harness::{self, Output};
use anyhow::{anyhow, bail, ensure, Result};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::Write,
    path::Path,
    sync::mpsc,
    time::{Duration, Instant},
};

pub(crate) fn investigate(
    kind: ProviderKind,
    folder: &Path,
    settings: Value,
    prompt: &str,
    timeout: Duration,
) -> Result<String> {
    let binary = crate::workspace::binary(kind)?;
    let mut provider =
        Provider::new(kind, folder.to_owned(), None, settings).map_err(|error| anyhow!(error))?;
    provider.context.private = true;
    let mut command = crate::workspace::provider_command(&binary);
    command.current_dir(folder);
    provider
        .adapter
        .launch(&mut command, &provider.context, Path::new(""), Value::Null);
    let (send, receive) = mpsc::sync_channel(32);
    let (_process, mut writer) = harness::spawn_attached(command, move |event| {
        send.send(event)
            .map_err(|_| anyhow!("Investigation closed"))
    })?;
    let deadline = Instant::now() + timeout;
    let mut output = BTreeMap::<String, String>::new();
    let mut actions = provider.start(prompt).map_err(|error| anyhow!(error))?;
    loop {
        for action in actions {
            match action {
                Action::Write(message) => {
                    serde_json::to_writer(&mut writer, &message)?;
                    writer.write_all(b"\n")?;
                    writer.flush()?;
                }
                Action::Item { item, append }
                    if item["kind"] == "assistant" && item["childId"].is_null() =>
                {
                    let text = item["text"].as_str().unwrap_or_default();
                    let id = item["id"].as_str().unwrap_or_default();
                    let answer = output.entry(id.to_owned()).or_default();
                    if !append {
                        answer.clear();
                    }
                    ensure!(
                        answer.len() + text.len() <= 24_000,
                        "Investigation response is too large."
                    );
                    answer.push_str(text);
                }
                Action::Finished { error: None } => {
                    // A single JSON answer is expected. Ignore provider progress text.
                    let mut answers = output.values().filter(|text| {
                        serde_json::from_str::<Value>(text).is_ok_and(|value| value.is_object())
                    });
                    let answer = answers.next().ok_or_else(|| {
                        anyhow!("The provider returned no structured investigation.")
                    })?;
                    ensure!(
                        answers.next().is_none(),
                        "The provider returned multiple investigations."
                    );
                    return Ok(answer.clone());
                }
                Action::Request(_) => {
                    bail!("The provider requested interaction during citation upkeep.")
                }
                Action::Finished { error: Some(_) }
                | Action::Rejected(_)
                | Action::Interrupted(_) => {
                    bail!("The provider could not complete the private investigation.");
                }
                _ => {}
            }
        }
        ensure!(output.len() <= 32, "Investigation response is too large.");
        actions = match receive.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Output::Message(message)) => provider.receive(message),
            Ok(Output::Exited(_)) => {
                bail!("The private provider exited before completing the investigation.")
            }
            Err(_) => bail!("The private investigation timed out."),
        };
        ensure!(
            Instant::now() < deadline,
            "The private investigation timed out."
        );
    }
}
