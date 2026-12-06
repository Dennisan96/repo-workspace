use super::{diagram_objects, optional_field, valid_id, validate_label};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SequenceDiagram {
    #[serde(rename = "type")]
    diagram_type: SequenceType,
    pub(super) id: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) title: Option<String>,
    #[serde(deserialize_with = "diagram_objects")]
    participants: Vec<Participant>,
    #[serde(deserialize_with = "diagram_objects")]
    messages: Vec<Message>,
    #[serde(
        default,
        deserialize_with = "diagram_objects",
        skip_serializing_if = "Vec::is_empty"
    )]
    blocks: Vec<Block>,
    #[serde(
        default,
        deserialize_with = "diagram_objects",
        skip_serializing_if = "Vec::is_empty"
    )]
    notes: Vec<Note>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum SequenceType {
    Sequence,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Participant {
    id: String,
    label: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<ParticipantKind>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum ParticipantKind {
    Actor,
    Service,
    Database,
    Queue,
    External,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Message {
    id: String,
    from: String,
    to: String,
    label: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<MessageKind>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum MessageKind {
    Sync,
    Async,
    Reply,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Block {
    id: String,
    kind: BlockKind,
    label: String,
    from_message: String,
    to_message: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    else_before: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    else_label: Option<String>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum BlockKind {
    Alt,
    Opt,
    Loop,
    Par,
}

impl BlockKind {
    fn name(&self) -> &'static str {
        match self {
            Self::Alt => "alt",
            Self::Opt => "opt",
            Self::Loop => "loop",
            Self::Par => "par",
        }
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Note {
    id: String,
    participant: String,
    #[serde(
        default,
        deserialize_with = "optional_field",
        skip_serializing_if = "Option::is_none"
    )]
    after_message: Option<String>,
    label: String,
}

impl SequenceDiagram {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(
            valid_id(&self.id),
            "Invalid sequence diagram ID: {}",
            self.id
        );
        if let Some(title) = &self.title {
            validate_label(title, true)?;
        }
        ensure!(
            (1..=12).contains(&self.participants.len()),
            "A sequence diagram needs 1–12 participants."
        );
        ensure!(
            (1..=40).contains(&self.messages.len()),
            "A sequence diagram needs 1–40 messages."
        );
        ensure!(
            self.blocks.len() <= 12,
            "A sequence diagram supports up to 12 blocks."
        );
        ensure!(
            self.notes.len() <= 16,
            "A sequence diagram supports up to 16 notes."
        );

        let mut participants = HashSet::new();
        for participant in &self.participants {
            let id = participant.id.as_str();
            ensure!(
                valid_id(id) && participants.insert(id),
                "Invalid or duplicate participant ID: {id}"
            );
            validate_label(&participant.label, false)?;
        }
        let mut messages = HashMap::new();
        for (index, message) in self.messages.iter().enumerate() {
            let id = message.id.as_str();
            ensure!(
                valid_id(id) && messages.insert(id, index).is_none(),
                "Invalid or duplicate message ID: {id}"
            );
            ensure!(
                participants.contains(message.from.as_str())
                    && participants.contains(message.to.as_str()),
                "Unknown endpoint for message {id}."
            );
            validate_label(&message.label, false)?;
        }

        let mut blocks = HashSet::new();
        let mut ranges = Vec::new();
        for block in &self.blocks {
            let id = block.id.as_str();
            ensure!(
                valid_id(id) && blocks.insert(id),
                "Invalid or duplicate block ID: {id}"
            );
            validate_label(&block.label, false)?;
            let from = *messages
                .get(block.from_message.as_str())
                .with_context(|| format!("Unknown first message for block {id}."))?;
            let to = *messages
                .get(block.to_message.as_str())
                .with_context(|| format!("Unknown last message for block {id}."))?;
            ensure!(from <= to, "Reversed message range for block {id}.");
            for &(start, end) in &ranges {
                let disjoint = to < start || end < from;
                let nested = (from, to) != (start, end)
                    && ((from <= start && end <= to) || (start <= from && to <= end));
                ensure!(
                    disjoint || nested,
                    "Block {id} must be disjoint from or nested within another block."
                );
            }
            ranges.push((from, to));
            ensure!(
                block.kind == BlockKind::Alt
                    || (block.else_before.is_none() && block.else_label.is_none()),
                "Only alt blocks can have an else branch."
            );
            if let Some(before) = &block.else_before {
                ensure!(
                    messages
                        .get(before.as_str())
                        .is_some_and(|&index| from < index && index <= to),
                    "Invalid else message for block {id}."
                );
            }
            if let Some(label) = &block.else_label {
                validate_label(label, true)?;
            }
        }

        let mut notes = HashSet::new();
        for note in &self.notes {
            let id = note.id.as_str();
            ensure!(
                valid_id(id) && notes.insert(id),
                "Invalid or duplicate note ID: {id}"
            );
            ensure!(
                participants.contains(note.participant.as_str()),
                "Unknown participant for note {id}."
            );
            ensure!(
                note.after_message
                    .as_ref()
                    .is_none_or(|message| messages.contains_key(message.as_str())),
                "Unknown message for note {id}."
            );
            validate_label(&note.label, false)?;
        }
        Ok(())
    }

    pub(super) fn mermaid(&self, lines: &mut Vec<String>) {
        use super::portable::escape_mermaid_text as escape;
        lines.push("sequenceDiagram".to_owned());
        let mut participants = HashMap::new();
        for (index, participant) in self.participants.iter().enumerate() {
            participants.insert(participant.id.as_str(), index);
            let keyword = if participant.kind == Some(ParticipantKind::Actor) {
                "actor"
            } else {
                "participant"
            };
            let label = escape(&participant.label);
            lines.push(format!("  {keyword} p{index} as {label}"));
        }
        let emit_notes = |lines: &mut Vec<String>, after_message: Option<&str>| {
            for note in self
                .notes
                .iter()
                .filter(|note| note.after_message.as_deref() == after_message)
            {
                let actor = participants[note.participant.as_str()];
                lines.push(format!("  Note over p{actor}: {}", escape(&note.label)));
            }
        };
        let order: HashMap<_, _> = self
            .messages
            .iter()
            .enumerate()
            .map(|(index, message)| (message.id.as_str(), index))
            .collect();
        let mut blocks: Vec<_> = self.blocks.iter().collect();
        blocks.sort_by_key(|block| {
            (
                order[block.from_message.as_str()],
                std::cmp::Reverse(order[block.to_message.as_str()]),
            )
        });
        let mut active: Vec<&Block> = Vec::new();
        emit_notes(lines, None);
        for (index, message) in self.messages.iter().enumerate() {
            for (depth, block) in active.iter().enumerate() {
                if block.else_before.as_deref() != Some(&message.id) {
                    continue;
                }
                // Mermaid binds else to the innermost block. Split descendants
                // at the divider and continue their current branch afterward.
                let descendants = &active[depth + 1..];
                lines.extend(descendants.iter().map(|_| "  end".to_owned()));
                lines.push(format!(
                    "  else {}",
                    escape(
                        block
                            .else_label
                            .as_deref()
                            .filter(|label| !label.trim().is_empty())
                            .unwrap_or("Otherwise")
                    )
                ));
                for child in descendants {
                    let label = child
                        .else_before
                        .as_ref()
                        .filter(|divider| order[divider.as_str()] < index)
                        .map_or(child.label.as_str(), |_| {
                            child.else_label.as_deref().unwrap_or("Otherwise")
                        });
                    lines.push(format!("  {} {}", child.kind.name(), escape(label)));
                }
            }
            for block in blocks
                .iter()
                .copied()
                .filter(|block| block.from_message == message.id)
            {
                lines.push(format!("  {} {}", block.kind.name(), escape(&block.label)));
                active.push(block);
            }
            let from = participants[message.from.as_str()];
            let to = participants[message.to.as_str()];
            let arrow = match message.kind {
                Some(MessageKind::Async) => "-)",
                Some(MessageKind::Reply) => "-->>",
                Some(MessageKind::Sync) | None => "->>",
            };
            lines.push(format!("  p{from}{arrow}p{to}: {}", escape(&message.label)));
            emit_notes(lines, Some(&message.id));
            while active
                .last()
                .is_some_and(|block| block.to_message == message.id)
            {
                active.pop();
                lines.push("  end".to_owned());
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
            "type":"sequence","id":"delivery","title":"Deliver invoice",
            "participants":[{"id":"client","kind":"actor","label":"Client: team; #1"},{"id":"api","label":"Invoice API"}],
            "messages":[
                {"id":"send","from":"client","to":"api","label":"Send payload"},
                {"id":"save","from":"api","to":"api","label":"Store; then signal","kind":"async"},
                {"id":"ack","from":"api","to":"client","label":"Acknowledge","kind":"reply"},
                {"id":"done","from":"api","to":"client","label":"Finish"}
            ],
            "blocks":[
                {"id":"loop","kind":"loop","label":"Retry","from_message":"send","to_message":"ack"},
                {"id":"alt","kind":"alt","label":"Valid","from_message":"send","to_message":"done","else_before":"ack","else_label":"Invalid"}
            ],
            "notes":[{"id":"request","participant":"client","label":"Reuse request key"},
                {"id":"received","participant":"api","after_message":"save","label":"Payload is durable"}]
        })
    }

    fn validate(value: Value) -> Result<()> {
        serde_json::from_value::<Diagram>(value)?.validate()
    }

    #[test]
    fn sequence_validates_references_text_types_and_nested_ranges() -> Result<()> {
        let sample = sample();
        validate(sample.clone())?;
        for (path, value) in [
            ("/type", json!(null)),
            ("/id", json!("bad id")),
            ("/title", json!(null)),
            ("/participants", json!([])),
            ("/participants/0", json!(["client", "Label"])),
            ("/participants/0/id", json!("api")),
            ("/participants/0/kind", json!(null)),
            ("/messages", json!([])),
            ("/messages/0/id", json!("save")),
            ("/messages/0/to", json!("missing")),
            ("/messages/0/label", json!("  ")),
            ("/messages/1/kind", json!("unknown")),
            ("/blocks/0/type", json!("loop")),
            ("/blocks/0/from_message", json!("done")),
            ("/blocks/0/to_message", json!("done")),
            ("/blocks/0/to_message", json!("missing")),
            ("/blocks/1/else_before", json!("send")),
            ("/blocks/1/else_before", json!("missing")),
            ("/notes/0/participant", json!("missing")),
            ("/notes/1/after_message", json!("missing")),
            ("/notes/1/label", json!("Line\nbreak")),
        ] {
            let mut invalid = sample.clone();
            if path == "/blocks/0/type" {
                invalid["blocks"][0]["type"] = value;
            } else {
                *invalid.pointer_mut(path).unwrap() = value;
            }
            assert!(validate(invalid).is_err(), "accepted invalid {path}");
        }
        let mut partial = sample.clone();
        partial["blocks"][1]["from_message"] = json!("save");
        assert!(validate(partial).is_err());
        let mut non_alt = sample.clone();
        non_alt["blocks"][1]["kind"] = json!("opt");
        assert!(validate(non_alt).is_err());
        let mut missing_type = sample;
        missing_type.as_object_mut().unwrap().remove("type");
        assert!(validate(missing_type).is_err());
        Ok(())
    }

    #[test]
    fn sequence_mermaid_splits_nested_frames_at_else_and_round_trips() -> Result<()> {
        let authored = format!("Intro\r\n\r\n```workspace-diagram\r\n{}\r\n```", sample());
        let exported = portable::portable_markdown(&authored);
        for expected in [
            "sequenceDiagram",
            "actor p0 as Client#58; team#59; #35;1",
            "p0->>p1: Send payload",
            "p1-)p1: Store#59; then signal",
            "Note over p1: Payload is durable",
            "end\r\n  else Invalid\r\n  loop Retry\r\n  p1-->>p0: Acknowledge",
        ] {
            assert!(exported.contains(expected), "{expected}\n{exported}");
        }
        assert_eq!(portable::restore_markdown(&exported), authored);
        let typed: Diagram = serde_json::from_value(sample())?;
        assert_eq!(serde_json::to_value(&typed)?, sample());
        Ok(())
    }
}
