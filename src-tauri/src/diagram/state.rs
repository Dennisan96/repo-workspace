use super::{diagram_objects, optional_field, valid_id, validate_label};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct StateDiagram {
    #[serde(rename = "type")]
    diagram_type: StateType,
    pub(super) id: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) title: Option<String>,
    #[serde(deserialize_with = "diagram_objects")]
    states: Vec<State>,
    #[serde(deserialize_with = "diagram_objects")]
    transitions: Vec<Transition>,
    #[serde(
        default,
        deserialize_with = "diagram_objects",
        skip_serializing_if = "Vec::is_empty"
    )]
    groups: Vec<Group>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum StateType {
    State,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct State {
    id: String,
    label: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<StateKind>,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    description: Option<String>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum StateKind {
    Initial,
    Normal,
    Terminal,
    Error,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Transition {
    id: String,
    from: String,
    to: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    label: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    guard: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<TransitionKind>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum TransitionKind {
    Normal,
    Error,
    Return,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Group {
    id: String,
    label: String,
    states: Vec<String>,
}

impl StateDiagram {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.id), "Invalid state diagram ID: {}", self.id);
        if let Some(title) = &self.title {
            validate_label(title, true)?;
        }
        ensure!(
            (1..=24).contains(&self.states.len()),
            "A state diagram needs 1–24 states."
        );
        ensure!(
            self.transitions.len() <= 48,
            "A state diagram supports up to 48 transitions."
        );
        ensure!(
            self.groups.len() <= 12,
            "A state diagram supports up to 12 groups."
        );
        let mut states = HashSet::new();
        for state in &self.states {
            let id = state.id.as_str();
            ensure!(
                valid_id(id) && states.insert(id),
                "Invalid or duplicate state ID: {id}"
            );
            validate_label(&state.label, false)?;
            if let Some(description) = &state.description {
                validate_label(description, true)?;
            }
        }
        let mut transitions = HashSet::new();
        for transition in &self.transitions {
            let id = transition.id.as_str();
            ensure!(
                valid_id(id) && transitions.insert(id),
                "Invalid or duplicate transition ID: {id}"
            );
            ensure!(
                states.contains(transition.from.as_str())
                    && states.contains(transition.to.as_str()),
                "Unknown endpoint for transition {id}."
            );
            for text in [&transition.label, &transition.guard].into_iter().flatten() {
                validate_label(text, true)?;
            }
        }
        let mut groups = HashSet::new();
        let mut grouped = HashSet::new();
        for group in &self.groups {
            let id = group.id.as_str();
            ensure!(
                valid_id(id) && groups.insert(id),
                "Invalid or duplicate state group ID: {id}"
            );
            validate_label(&group.label, false)?;
            ensure!(
                !group.states.is_empty(),
                "State group {id} needs at least one state."
            );
            for state in &group.states {
                ensure!(
                    states.contains(state.as_str()),
                    "Unknown state {state} in group {id}."
                );
                ensure!(
                    grouped.insert(state.as_str()),
                    "State {state} can only appear in one group."
                );
            }
        }
        Ok(())
    }

    pub(super) fn mermaid(&self, lines: &mut Vec<String>) {
        use super::portable::escape_mermaid_text as escape;
        lines.push("stateDiagram-v2".to_owned());
        let states: HashMap<_, _> = self
            .states
            .iter()
            .enumerate()
            .map(|(index, state)| (state.id.as_str(), index))
            .collect();
        let declare = |lines: &mut Vec<String>, index: usize, indent: &str| {
            let state = &self.states[index];
            lines.push(format!(
                "{indent}state \"{}\" as s{index}",
                escape(&state.label)
            ));
            if state.kind == Some(StateKind::Initial) {
                lines.push(format!("{indent}[*] --> s{index}"));
            }
            if state.kind == Some(StateKind::Terminal) {
                lines.push(format!("{indent}s{index} --> [*]"));
            }
        };
        let transition_line = |transition: &Transition| {
            let from = states[transition.from.as_str()];
            let to = states[transition.to.as_str()];
            let mut line = format!("s{from} --> s{to}");
            let label = transition.label.as_deref().unwrap_or_default().trim();
            let guard = transition.guard.as_deref().unwrap_or_default().trim();
            if !label.is_empty() || !guard.is_empty() {
                line.push_str(" : ");
                line.push_str(&escape(label));
                if !guard.is_empty() {
                    if !label.is_empty() {
                        line.push(' ');
                    }
                    line.push_str(&format!("[{}]", escape(guard)));
                }
            }
            line
        };
        let mut membership = HashMap::new();
        for (index, group) in self.groups.iter().enumerate() {
            for id in &group.states {
                membership.insert(id.as_str(), index);
            }
        }
        let same_group = |transition: &Transition, index: usize| {
            membership.get(transition.from.as_str()) == Some(&index)
                && membership.get(transition.to.as_str()) == Some(&index)
        };
        for (index, group) in self.groups.iter().enumerate() {
            lines.push(format!(
                "  state \"{}\" as g{index} {{",
                escape(&group.label)
            ));
            for id in &group.states {
                declare(lines, states[id.as_str()], "    ");
            }
            for transition in self
                .transitions
                .iter()
                .filter(|transition| same_group(transition, index))
            {
                lines.push(format!("    {}", transition_line(transition)));
            }
            lines.push("  }".to_owned());
        }
        for (index, state) in self.states.iter().enumerate() {
            if !membership.contains_key(state.id.as_str()) {
                declare(lines, index, "  ");
            }
        }
        for transition in &self.transitions {
            if !membership
                .get(transition.from.as_str())
                .is_some_and(|&index| same_group(transition, index))
            {
                lines.push(format!("  {}", transition_line(transition)));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagram::{portable, Diagram};
    use serde_json::{json, Value};

    fn sample() -> Value {
        json!({
            "type":"state","id":"invoice",
            "states":[
                {"id":"received","label":"Received","kind":"initial"},
                {"id":"active","label":"Active","description":"Stored in ledger"},
                {"id":"done","label":"Delivered","kind":"terminal"},
                {"id":"failed","label":"Write failed","kind":"error"}
            ],
            "transitions":[
                {"id":"start","from":"received","to":"active"},
                {"id":"retry","from":"active","to":"active","guard":"attempts < 3","kind":"return"},
                {"id":"deliver","from":"active","to":"done","label":"Notify: delivered; archive"}
            ],
            "groups":[{"id":"processing","label":"Invoice \"processing\"","states":["received","active"]}]
        })
    }

    fn validate(value: Value) -> Result<()> {
        serde_json::from_value::<Diagram>(value)?.validate()
    }

    #[test]
    fn state_validates_groups_transitions_and_optional_text() -> Result<()> {
        let sample = sample();
        validate(sample.clone())?;
        for (path, value) in [
            ("/states", json!([])),
            ("/states/0/id", json!("active")),
            ("/states/1/description", json!("a".repeat(161))),
            ("/states/1/description", json!("a\tb")),
            ("/states/2/kind", json!(null)),
            ("/transitions/0/from", json!("missing")),
            ("/transitions/1/guard", json!(null)),
            ("/transitions/1/guard", json!("a".repeat(161))),
            ("/transitions/1/kind", json!("loop")),
            ("/transitions/2/id", json!("retry")),
            ("/groups/0", json!(["processing", "Processing", ["active"]])),
            ("/groups/0/label", json!("")),
            ("/groups/0/states", json!([])),
            ("/groups/0/states", json!(["active", "active"])),
            ("/groups/0/states", json!(["missing"])),
        ] {
            let mut invalid = sample.clone();
            *invalid.pointer_mut(path).unwrap() = value;
            assert!(validate(invalid).is_err(), "accepted invalid {path}");
        }
        let mut grouped = sample.clone();
        grouped["groups"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"new","label":"Other","states":["active"]}));
        assert!(validate(grouped).is_err());
        validate(
            json!({"type":"state","id":"single","states":[{"id":"a","label":"Ready"}],"transitions":[]}),
        )?;
        Ok(())
    }

    #[test]
    fn state_mermaid_renders_groups_marks_endpoints_and_round_trips() -> Result<()> {
        let authored = format!("```workspace-diagram\n{}\n```\n", sample());
        let exported = portable::portable_markdown(&authored);
        for expected in [
            "stateDiagram-v2",
            "  state \"Invoice #34;processing#34;\" as g0 {",
            "    [*] --> s0",
            "    s0 --> s1\n",
            "    s1 --> s1 : [attempts #60; 3]",
            "  s2 --> [*]",
            "  s1 --> s2 : Notify#58; delivered#59; archive",
        ] {
            assert!(exported.contains(expected), "{expected}\n{exported}");
        }
        assert_eq!(portable::restore_markdown(&exported), authored);
        let typed: Diagram = serde_json::from_value(sample())?;
        assert_eq!(serde_json::to_value(&typed)?, sample());
        Ok(())
    }
}
