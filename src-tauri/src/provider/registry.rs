use super::{claude, codex, Adapter};
use crate::native_history::Page;
use anyhow::{bail, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ProviderKind(&'static str);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SteerMode {
    #[allow(dead_code)] // Available for providers without either steering mode.
    None,
    NativeInTurn,
    InterruptAndResume,
}

type Discover = fn(&Path, &Path) -> Result<Value>;
type NativeList = fn(&Path, &Path, Option<&str>) -> Result<Value>;
type NativeRead = fn(&Path, &Path, &str, Option<&str>) -> Result<Page>;
type LocalList = fn(&Path, Option<&str>) -> Result<Value>;
type LocalRead = fn(&Path, &str, Option<&str>) -> Result<Page>;
type ConfirmResume = fn(&Path, &Path, &str) -> Result<()>;

pub(super) enum SessionDiscovery {
    Native { list: NativeList, read: NativeRead },
    Local { list: LocalList, read: LocalRead },
}

pub(super) struct Registration {
    pub(super) id: &'static str,
    pub(super) label: &'static str,
    pub(super) different_session: &'static str,
    pub(super) valid_resume_id: fn(&str) -> bool,
    pub(super) permission_modes: &'static [(&'static str, &'static str)],
    pub(super) steer_mode: SteerMode,
    pub(super) adapter: fn() -> Box<dyn Adapter>,
    pub(super) terminal_resume: Option<&'static [&'static str]>,
    pub(super) confirm_resume: Option<ConfirmResume>,
    pub(super) discover_commands: Option<Discover>,
    pub(super) discover_settings: Option<Discover>,
    pub(super) sessions: Option<SessionDiscovery>,
}

const PROVIDERS: &[&Registration] = &[
    &codex::REGISTRATION,
    &claude::REGISTRATION,
    #[cfg(test)]
    &super::fixture_adapter::REGISTRATION,
];

pub fn catalog() -> Value {
    json!(ProviderKind::all()
        .map(|kind| {
            let provider = kind.registration();
            json!({
                "id": provider.id,
                "label": provider.label,
                "available": crate::workspace::binary(kind).is_ok(),
                "fallbackModels": fallback_models(kind),
                "titleModel": kind.title_model(),
                "steerMode": kind.steer_mode(),
                "canDiscoverCommands": provider.discover_commands.is_some(),
                "canListSessions": provider.sessions.is_some(),
                "canResumeInTerminal": provider.terminal_resume.is_some(),
            })
        })
        .collect::<Vec<_>>())
}

fn fallback_models(kind: ProviderKind) -> Vec<Value> {
    let models: &[(&str, &str, &[&str], Option<&str>)] = match kind {
        ProviderKind::Claude => &[
            ("sonnet", "Sonnet", &["low", "medium", "high"], Some("high")),
            (
                "opus",
                "Opus",
                &["low", "medium", "high", "max"],
                Some("high"),
            ),
            ("haiku", "Haiku", &[], None),
        ],
        ProviderKind::Codex => &[
            (
                "gpt-5.4",
                "GPT-5.4",
                &["low", "medium", "high", "xhigh"],
                Some("medium"),
            ),
            (
                "gpt-5.4-mini",
                "GPT-5.4 Mini",
                &["low", "medium", "high", "xhigh"],
                Some("medium"),
            ),
            (
                "gpt-5.3-codex",
                "GPT-5.3 Codex",
                &["low", "medium", "high", "xhigh"],
                Some("medium"),
            ),
        ],
        _ => &[],
    };
    models
        .iter()
        .map(|(model, label, levels, default)| {
            json!({
                "value":model, "label":label, "supportsEffort":!levels.is_empty(),
                "supportedEffortLevels":levels, "defaultEffort":default
            })
        })
        .collect()
}

impl ProviderKind {
    #[allow(non_upper_case_globals, dead_code)]
    pub const Codex: Self = Self(codex::REGISTRATION.id);
    #[allow(non_upper_case_globals, dead_code)]
    pub const Claude: Self = Self(claude::REGISTRATION.id);

    pub fn all() -> impl Iterator<Item = Self> {
        PROVIDERS.iter().map(|entry| Self(entry.id))
    }

    pub(super) fn title_model(self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("haiku"),
            Self::Codex => Some("gpt-5.4-mini"),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        self.0
    }

    pub fn label(self) -> &'static str {
        self.registration().label
    }

    pub fn steer_mode(self) -> SteerMode {
        self.registration().steer_mode
    }

    pub fn terminal_resume(self) -> Result<&'static [&'static str]> {
        self.registration()
            .terminal_resume
            .ok_or_else(|| anyhow::anyhow!("Terminal handoff is unavailable for {}.", self.label()))
    }

    pub fn confirm_resume(
        self,
        folder: &Path,
        id: &str,
        binary: impl FnOnce(Self) -> Result<PathBuf>,
    ) -> Result<()> {
        if let Some(confirm) = self.registration().confirm_resume {
            confirm(&binary(self)?, folder, id)?;
        }
        Ok(())
    }

    pub(super) fn registration(self) -> &'static Registration {
        PROVIDERS
            .iter()
            .copied()
            .find(|entry| entry.id == self.0)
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

    pub fn discover_settings(
        self,
        folder: &Path,
        binary: impl FnOnce(Self) -> Result<PathBuf>,
    ) -> Result<Value> {
        let Some(discover) = self.registration().discover_settings else {
            bail!(
                "{} settings discovery is unavailable.",
                self.registration().label
            );
        };
        discover(&binary(self)?, folder)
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
    ) -> Result<Page> {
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
