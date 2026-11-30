use super::files::{components, Repository, LIMIT};
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use std::{
    io::{BufRead, BufReader, Read},
    process::{Child, Command, ExitStatus, Stdio},
};

pub struct Git<'a>(&'a Repository);

#[derive(Serialize)]
pub struct Status {
    pub branch: Option<String>,
    pub head: Option<String>,
    pub dirty: bool,
}

fn finish(mut child: Child, limit: usize) -> Result<(Vec<u8>, Option<ExitStatus>)> {
    let mut bytes = Vec::new();
    let stdout = child.stdout.take().unwrap();
    let reading = stdout.take((limit + 1) as u64).read_to_end(&mut bytes);
    if reading.is_err() || bytes.len() > limit {
        let _ = child.kill();
        child.wait()?;
        reading?;
        return Ok((bytes, None));
    }
    Ok((bytes, Some(child.wait()?)))
}

impl<'a> Git<'a> {
    fn command(&self, literal: bool, args: &[&str]) -> Result<Command> {
        let mut command = Command::new("git");
        for (key, _) in
            std::env::vars_os().filter(|(key, _)| key.to_string_lossy().starts_with("GIT_"))
        {
            command.env_remove(key);
        }
        command
            .current_dir(self.0.path()?)
            .env("LC_ALL", "C")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args([
                "--no-optional-locks",
                "--no-replace-objects",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "protocol.allow=never",
                "-c",
                "core.untrackedCache=false",
            ]);
        if literal {
            command.arg("--literal-pathspecs");
        }
        command.args(args).stdin(Stdio::null());
        Ok(command)
    }

    pub fn detect(repo: &'a Repository) -> Result<Option<Self>> {
        let git = Self(repo);
        let probe = git
            .command(true, &["rev-parse", "--is-inside-work-tree"])?
            .output();
        match probe {
            Ok(output) if output.status.success() && output.stdout == b"true\n" => Ok(Some(git)),
            Ok(output)
                if output.status.success()
                    || output.stderr.starts_with(b"fatal: not a git repository") =>
            {
                Ok(None)
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    && !repo
                        .path()?
                        .ancestors()
                        .any(|directory| directory.join(".git").exists()) =>
            {
                Ok(None)
            }
            _ => anyhow::bail!("Could not read Git for this workspace."),
        }
    }

    fn run(
        &self,
        literal: bool,
        args: &[&str],
        limit: usize,
    ) -> Result<(Vec<u8>, Option<ExitStatus>)> {
        let child = self
            .command(literal, args)?
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let result = finish(child, limit)?;
        self.0.path()?;
        Ok(result)
    }

    pub fn paths(&self) -> Result<Vec<String>> {
        // Git's glob pathspec can omit untracked files in a package once its
        // last tracked path is removed. Stream the scoped, ignore-aware list
        // and retain only Markdown paths.
        let mut child = self
            .command(
                true,
                &[
                    "ls-files",
                    "--cached",
                    "--others",
                    "--exclude-standard",
                    "--deduplicate",
                    "-z",
                ],
            )?
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let result =
            (|| {
                let mut paths = Vec::new();
                let mut entry = Vec::new();
                let mut total = 0;
                while output.read_until(0, &mut entry)? != 0 {
                    if let Some(path) = entry
                        .strip_suffix(&[0])
                        .and_then(|bytes| std::str::from_utf8(bytes).ok())
                    {
                        if components(path).is_ok() {
                            total += path.len();
                            ensure!(total <= 32 * 1024 * 1024,
                            "Too many Markdown paths to list. Choose a narrower workspace folder.");
                            paths.push(path.to_owned());
                        }
                    }
                    entry.clear();
                }
                Ok(paths)
            })();
        if result.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        let paths = result?;
        ensure!(
            status.success(),
            "Could not list Markdown paths in this workspace."
        );
        self.0.path()?;
        Ok(paths)
    }

    pub fn check_path(&self, path: &str) -> Result<()> {
        components(path)?;
        let literal = format!("./{path}");
        let (_, status) = self.run(false, &["check-ignore", "-q", "--", &literal], 16)?;
        match status.and_then(|status| status.code()) {
            Some(1) => Ok(()),
            Some(0) => anyhow::bail!("Git ignores this Markdown path. Choose a different path or update the ignore rules."),
            _ => anyhow::bail!("Git could not check this Markdown path. Verify that it is inside the workspace and contains no symbolic links."),
        }
    }

    pub fn status(&self) -> Result<Status> {
        let (output, status) = self.run(
            true,
            &[
                "status",
                "--porcelain=v2",
                "-z",
                "--branch",
                "--no-ahead-behind",
                "--untracked-files=normal",
                "--ignore-submodules=none",
            ],
            16_384,
        )?;
        ensure!(
            status.is_none_or(|value| value.success()),
            "Could not read the Git working-tree status."
        );
        let mut entries = output.split(|byte| *byte == 0);
        let mut branch = None;
        let mut head = None;
        for entry in entries.by_ref() {
            if let Some(value) = entry.strip_prefix(b"# branch.oid ") {
                if matches!(value.len(), 40 | 64) && value.iter().all(u8::is_ascii_hexdigit) {
                    head = Some(String::from_utf8_lossy(value).into_owned());
                }
            } else if let Some(value) = entry.strip_prefix(b"# branch.head ") {
                if value != b"(detached)" {
                    branch = Some(String::from_utf8_lossy(value).into_owned());
                }
            } else if !entry.starts_with(b"# ") {
                return Ok(Status {
                    branch,
                    head,
                    dirty: !entry.is_empty(),
                });
            }
        }
        Ok(Status {
            branch,
            head,
            dirty: false,
        })
    }

    pub fn baseline(&self, path: &str) -> Result<(Option<String>, Baseline)> {
        components(path)?;
        let head = self.run(true, &["rev-parse", "--verify", "-q", "HEAD"], 128)?;
        if head.1.and_then(|status| status.code()) == Some(1) {
            return Ok((None, Baseline::NoHead));
        }
        ensure!(
            head.1.is_some_and(|status| status.success()),
            "Could not read Git HEAD."
        );
        let commit = std::str::from_utf8(&head.0)?.trim_end();
        let (entry, status) = self.run(true, &["ls-tree", "-z", commit, "--", path], 8192)?;
        ensure!(
            status.is_some_and(|status| status.success()),
            "Could not inspect the path at HEAD."
        );
        if entry.is_empty() {
            return Ok((Some(commit.to_owned()), Baseline::Missing));
        }
        let entry = std::str::from_utf8(&entry)?;
        let (descriptor, _) = entry
            .split_once('\t')
            .context("Could not inspect the path at HEAD.")?;
        let (mode, blob) = descriptor
            .split_once(" blob ")
            .context("HEAD has no regular Markdown file at this path.")?;
        ensure!(
            matches!(mode, "100644" | "100755"),
            "HEAD has no regular Markdown file at this path."
        );
        let (text, status) = self.run(true, &["cat-file", "blob", blob], LIMIT as usize)?;
        ensure!(
            status.is_some_and(|status| status.success()) && !text.contains(&0),
            "The file at HEAD is unavailable or exceeds the Markdown size limit."
        );
        Ok((
            Some(commit.to_owned()),
            Baseline::File(
                String::from_utf8(text).context("The file at HEAD does not use UTF-8.")?,
            ),
        ))
    }
}

pub enum Baseline {
    NoHead,
    Missing,
    File(String),
}
