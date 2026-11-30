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

pub struct Process(Child, bool);

impl Process {
    pub fn spawn(mut command: Command) -> std::io::Result<Self> {
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        command.spawn().map(|child| Self(child, true))
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.0.try_wait()
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // The harness owns tool and MCP children. Stop the group before releasing the
        // chat claim, including when the harness has exited with tools still running.
        #[cfg(unix)]
        if self.1 {
            unsafe { libc::killpg(self.0.id() as libc::pid_t, libc::SIGKILL) };
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn spawn(
    cmd: Command,
    emit: impl Fn(Output) -> Result<()> + Send + 'static,
) -> Result<(Process, ChildStdin)> {
    spawn_transport(cmd, emit, false)
}

pub fn spawn_attached(
    cmd: Command,
    emit: impl Fn(Output) -> Result<()> + Send + 'static,
) -> Result<(Process, ChildStdin)> {
    // Let the scheduler cancel the worker and its private provider together.
    spawn_transport(cmd, emit, true)
}

fn spawn_transport(
    mut cmd: Command,
    emit: impl Fn(Output) -> Result<()> + Send + 'static,
    attached: bool,
) -> Result<(Process, ChildStdin)> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut process = if attached {
        Process(cmd.spawn()?, false)
    } else {
        Process::spawn(cmd)?
    };
    let child = &mut process.0;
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
    Ok((process, writer))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn ending_a_turn_stops_its_tool_subprocesses() -> Result<()> {
        let (send, receive) = mpsc::channel();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", r#"sleep 60 & printf '{"tool":%s}\n' "$!"; wait"#]);
        let (process, _stdin) = spawn(command, move |output| {
            send.send(output)
                .map_err(|_| anyhow::anyhow!("Test receiver closed"))?;
            Ok(())
        })?;
        let Output::Message(started) = receive.recv_timeout(Duration::from_secs(5))? else {
            anyhow::bail!("The harness exited before its tool started");
        };
        let tool = started["tool"]
            .as_i64()
            .expect("fixture returns its tool PID") as libc::pid_t;
        assert_eq!(
            unsafe { libc::getpgid(tool) },
            process.0.id() as libc::pid_t
        );
        drop(process);
        // The tool inherited stdout. EOF proves it released that pipe too.
        assert!(matches!(
            receive.recv_timeout(Duration::from_secs(3))?,
            Output::Exited(_)
        ));
        Ok(())
    }
}
