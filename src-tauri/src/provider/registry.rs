use super::{claude, codex};
use anyhow::{bail, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderKind {
    Codex,
    Claude,
}

type DiscoverCommands = fn(&Path, &Path) -> Result<Value>;
type NativeList = fn(&Path, &Path, Option<&str>) -> Result<Value>;
type NativeRead = fn(&Path, &Path, &str, Option<&str>) -> Result<Value>;
type LocalList = fn(&Path, Option<&str>) -> Result<Value>;
type LocalRead = fn(&Path, &str, Option<&str>) -> Result<Value>;

enum SessionDiscovery {
    Native { list: NativeList, read: NativeRead },
    Local { list: LocalList, read: LocalRead },
}

struct Registration {
    kind: ProviderKind,
    id: &'static str,
    label: &'static str,
    valid_resume_id: fn(&str) -> bool,
    discover_commands: Option<DiscoverCommands>,
    sessions: Option<SessionDiscovery>,
}

const PROVIDERS: &[Registration] = &[
    Registration {
        kind: ProviderKind::Codex,
        id: "codex",
        label: "Codex",
        valid_resume_id: codex::valid_resume_id,
        discover_commands: None,
        sessions: Some(SessionDiscovery::Native {
            list: crate::codex_sessions::list,
            read: crate::codex_sessions::read,
        }),
    },
    Registration {
        kind: ProviderKind::Claude,
        id: "claude",
        label: "Claude Code",
        valid_resume_id: claude::valid_resume_id,
        discover_commands: Some(crate::claude_commands::list),
        sessions: Some(SessionDiscovery::Local {
            list: crate::claude_sessions::list,
            read: crate::claude_sessions::read,
        }),
    },
];

pub fn catalog() -> Value {
    json!(ProviderKind::all()
        .map(|kind| {
            let provider = kind.registration();
            json!({
                "id": provider.id,
                "label": provider.label,
                "canDiscoverCommands": provider.discover_commands.is_some(),
                "canListSessions": provider.sessions.is_some(),
            })
        })
        .collect::<Vec<_>>())
}

impl ProviderKind {
    pub fn all() -> impl Iterator<Item = Self> {
        PROVIDERS.iter().map(|entry| entry.kind)
    }

    pub fn as_str(self) -> &'static str {
        self.registration().id
    }

    fn registration(self) -> &'static Registration {
        PROVIDERS
            .iter()
            .find(|entry| entry.kind == self)
            .expect("registered provider")
    }

    pub fn valid_resume_id(self, id: &str) -> bool {
        (self.registration().valid_resume_id)(id)
    }

    pub fn validate_resume(self, id: &str) -> Result<(), String> {
        if self.valid_resume_id(id) {
            Ok(())
        } else {
            Err(format!("Invalid {} session ID.", self.registration().label))
        }
    }

    pub fn discover_commands(
        self,
        folder: &Path,
        binary: impl FnOnce(Self) -> Result<PathBuf>,
    ) -> Result<Value> {
        let Some(discover) = self.registration().discover_commands else {
            bail!(
                "{} command discovery is unavailable before a turn starts.",
                self.registration().label
            );
        };
        discover(&binary(self)?, folder)
    }

    pub fn discover_sessions(
        self,
        folder: &Path,
        upstream_id: Option<&str>,
        cursor: Option<&str>,
        binary: impl FnOnce(Self) -> Result<PathBuf>,
    ) -> Result<Value> {
        match upstream_id {
            Some(id) => self.read_session(folder, id, cursor, binary),
            None => self.list_sessions(folder, cursor, binary),
        }
    }

    pub fn list_sessions(
        self,
        folder: &Path,
        cursor: Option<&str>,
        binary: impl FnOnce(Self) -> Result<PathBuf>,
    ) -> Result<Value> {
        match &self.registration().sessions {
            Some(SessionDiscovery::Native { list, .. }) => list(&binary(self)?, folder, cursor),
            Some(SessionDiscovery::Local { list, .. }) => list(folder, cursor),
            None => bail!(
                "Saved session discovery is unavailable for {}.",
                self.registration().label
            ),
        }
    }

    pub fn read_session(
        self,
        folder: &Path,
        id: &str,
        cursor: Option<&str>,
        binary: impl FnOnce(Self) -> Result<PathBuf>,
    ) -> Result<Value> {
        self.validate_resume(id).map_err(anyhow::Error::msg)?;
        match &self.registration().sessions {
            Some(SessionDiscovery::Native { read, .. }) => read(&binary(self)?, folder, id, cursor),
            Some(SessionDiscovery::Local { read, .. }) => read(folder, id, cursor),
            None => bail!(
                "Saved session discovery is unavailable for {}.",
                self.registration().label
            ),
        }
    }
}

impl TryFrom<&str> for ProviderKind {
    type Error = String;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Self::all()
            .find(|kind| kind.as_str() == value)
            .ok_or_else(|| "Unknown harness.".into())
    }
}
