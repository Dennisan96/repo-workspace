use anyhow::Result;
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
};
pub enum Output {
    Message(Value),
    Exited(String),
}

pub struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn spawn(
    mut cmd: Command,
    emit: impl Fn(Output) -> Result<()> + Send + 'static,
) -> Result<(Process, ChildStdin)> {
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let writer = child.stdin.take().expect("piped stdin");
    let tail = Arc::new(Mutex::new(std::collections::VecDeque::with_capacity(2048)));
    let diagnostics = Arc::clone(&tail);
    std::thread::spawn(move || {
        let mut chunk = [0; 1024];
        while let Ok(length) = stderr.read(&mut chunk) {
            if length == 0 {
                break;
            }
            let mut tail = diagnostics.lock().expect("stderr tail");
            let discard = (tail.len() + length).saturating_sub(2048);
            tail.drain(..discard);
            tail.extend(&chunk[..length]);
        }
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(&line) {
                Ok(message) => {
                    if emit(Output::Message(message)).is_err() {
                        return;
                    }
                }
                Err(_) => {
                    let _ = emit(Output::Exited(
                        "The harness returned an unreadable message.".into(),
                    ));
                    return;
                }
            }
        }
        // A child of the harness can keep stderr open after stdout has closed.
        let error = String::from_utf8_lossy(tail.lock().expect("stderr tail").make_contiguous())
            .trim()
            .to_owned();
        let _ = emit(Output::Exited(error));
    });
    Ok((Process(child), writer))
}
