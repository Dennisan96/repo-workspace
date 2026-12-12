use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
};

#[path = "diagram/class_diagram.rs"]
mod class_diagram;
#[path = "diagram/er.rs"]
mod er;
use class_diagram::ClassDiagram;
use er::ErDiagram;

#[path = "diagram/flow.rs"]
mod flow;
#[path = "diagram/sequence.rs"]
mod sequence;
#[path = "diagram/state.rs"]
mod state;
pub use flow::FlowDiagram;
pub(crate) use flow::{DiagramOperations, MAX_OPERATIONS};

#[path = "diagram/chart.rs"]
mod chart;
#[path = "diagram/gantt.rs"]
mod gantt;
pub use chart::ChartDiagram;
pub use gantt::GanttDiagram;

#[path = "diagram/portable.rs"]
pub(crate) mod portable;

const OPEN: &str = "```workspace-diagram";
const CLOSE: &str = "```";
pub(crate) const MAX_ID: usize = 64;
pub(crate) const MAX_LABEL: usize = 160;
pub(crate) const MAX_NODE_COORDINATE: i32 = 8192;
type NodePosition = [i32; 2];

#[derive(PartialEq)]
pub enum Diagram {
    Flow(FlowDiagram),
    Sequence(sequence::SequenceDiagram),
    State(state::StateDiagram),
    Er(ErDiagram),
    Class(ClassDiagram),
    Gantt(GanttDiagram),
    Chart(ChartDiagram),
}

impl<'de> Deserialize<'de> for Diagram {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        let mut object = serde_json::Map::deserialize(deserializer)?;
        let kind = object.get("type").cloned().unwrap_or_else(|| "flow".into());
        match kind.as_str() {
            Some("flow") => {
                object.remove("type");
                serde_json::from_value(serde_json::Value::Object(object))
                    .map(Self::Flow)
                    .map_err(serde::de::Error::custom)
            }
            Some("sequence") => serde_json::from_value(serde_json::Value::Object(object))
                .map(Self::Sequence)
                .map_err(serde::de::Error::custom),
            Some("state") => serde_json::from_value(serde_json::Value::Object(object))
                .map(Self::State)
                .map_err(serde::de::Error::custom),
            Some("er") => {
                object.remove("type");
                serde_json::from_value(serde_json::Value::Object(object))
                    .map(Self::Er)
                    .map_err(serde::de::Error::custom)
            }
            Some("class") => {
                object.remove("type");
                serde_json::from_value(serde_json::Value::Object(object))
                    .map(Self::Class)
                    .map_err(serde::de::Error::custom)
            }
            Some("gantt") => {
                object.remove("type");
                serde_json::from_value(serde_json::Value::Object(object))
                    .map(Self::Gantt)
                    .map_err(serde::de::Error::custom)
            }
            Some("chart") => {
                object.remove("type");
                serde_json::from_value(serde_json::Value::Object(object))
                    .map(Self::Chart)
                    .map_err(serde::de::Error::custom)
            }
            _ => Err(serde::de::Error::custom(format!(
                "Invalid diagram type {kind}. Supported types: flow, sequence, state, er, class, gantt, chart."
            ))),
        }
    }
}

impl Serialize for Diagram {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Self::Flow(flow) => flow.serialize(serializer),
            Self::Sequence(sequence) => sequence.serialize(serializer),
            Self::State(state) => state.serialize(serializer),
            Self::Er(er) => tagged("er", er, serializer),
            Self::Class(class) => tagged("class", class, serializer),
            Self::Gantt(gantt) => tagged("gantt", gantt, serializer),
            Self::Chart(chart) => tagged("chart", chart, serializer),
        }
    }
}

fn tagged<T: Serialize, S: serde::Serializer>(
    kind: &str,
    diagram: &T,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct Tagged<'a, T> {
        #[serde(rename = "type")]
        kind: &'a str,
        #[serde(flatten)]
        diagram: &'a T,
    }
    Tagged { kind, diagram }.serialize(serializer)
}

fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ElementKind {
    Node,
    Edge,
}

struct Block {
    bytes: Range<usize>,
    diagram: Diagram,
}

impl Diagram {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Flow(flow) => &flow.id,
            Self::Sequence(sequence) => &sequence.id,
            Self::State(state) => &state.id,
            Self::Er(diagram) => &diagram.id,
            Self::Class(diagram) => &diagram.id,
            Self::Gantt(gantt) => &gantt.id,
            Self::Chart(chart) => &chart.id,
        }
    }

    pub(crate) fn title(&self) -> Option<&str> {
        match self {
            Self::Flow(flow) => flow.title.as_deref(),
            Self::Sequence(sequence) => sequence.title.as_deref(),
            Self::State(state) => state.title.as_deref(),
            Self::Er(diagram) => diagram.title.as_deref(),
            Self::Class(diagram) => diagram.title.as_deref(),
            Self::Gantt(gantt) => gantt.title.as_deref(),
            Self::Chart(chart) => chart.title.as_deref(),
        }
    }

    pub(crate) fn kind_name(&self) -> &'static str {
        match self {
            Self::Flow(_) => "flow",
            Self::Sequence(_) => "sequence",
            Self::State(_) => "state",
            Self::Er(_) => "er",
            Self::Class(_) => "class",
            Self::Gantt(_) => "gantt",
            Self::Chart(_) => "chart",
        }
    }

    pub(crate) fn validate(&self) -> Result<()> {
        match self {
            Self::Flow(flow) => flow.validate(),
            Self::Sequence(sequence) => sequence.validate(),
            Self::State(state) => state.validate(),
            Self::Er(diagram) => diagram.validate(),
            Self::Class(diagram) => diagram.validate(),
            Self::Gantt(gantt) => gantt.validate(),
            Self::Chart(chart) => chart.validate(),
        }
    }

    // These accessors also handle future diagrams without editable graph elements.
    pub(crate) fn as_flow(&self) -> Option<&FlowDiagram> {
        match self {
            Self::Flow(flow) => Some(flow),
            _ => None,
        }
    }

    pub(crate) fn as_flow_mut(&mut self) -> Option<&mut FlowDiagram> {
        match self {
            Self::Flow(flow) => Some(flow),
            _ => None,
        }
    }

    fn fenced(&self) -> Result<String> {
        Ok(format!("{OPEN}\n{}\n{CLOSE}", serde_json::to_string(self)?))
    }
}

// These diagram schemas accept named records and omitted optional values.
fn record_array<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(
    deserializer: D,
) -> std::result::Result<Vec<T>, D::Error> {
    Vec::<serde_json::Map<String, serde_json::Value>>::deserialize(deserializer)?
        .into_iter()
        .map(|record| {
            serde_json::from_value(serde_json::Value::Object(record))
                .map_err(serde::de::Error::custom)
        })
        .collect()
}

fn optional_value<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() <= MAX_ID
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) fn validate_label(label: &str, allow_empty: bool) -> Result<()> {
    ensure!(
        (allow_empty || !label.trim().is_empty())
            && label.chars().count() <= MAX_LABEL
            && !label.chars().any(char::is_control),
        "Expected a single-line label up to {MAX_LABEL} characters."
    );
    Ok(())
}

// JSON objects and optional values must match the same shapes advertised to tools.
fn diagram_objects<'de, D, T>(deserializer: D) -> std::result::Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    Vec::<serde_json::Map<String, serde_json::Value>>::deserialize(deserializer)?
        .into_iter()
        .map(|object| {
            serde_json::from_value(serde_json::Value::Object(object))
                .map_err(serde::de::Error::custom)
        })
        .collect()
}

fn optional_field<'de, D, T>(deserializer: D) -> std::result::Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy)]
struct Fence {
    marker: u8,
    length: usize,
}

fn line_text(line: &str) -> &str {
    line.trim_end_matches(['\r', '\n', ' ', '\t'])
}

fn fence_at(line: &str) -> Option<(Fence, &str)> {
    let rest = line.trim_start_matches(' ');
    if line.len() - rest.len() >= 4 {
        return None;
    }
    let marker = *rest.as_bytes().first()?;
    if !matches!(marker, b'`' | b'~') {
        return None;
    }
    let length = rest.bytes().take_while(|byte| *byte == marker).count();
    (length >= 3).then(|| (Fence { marker, length }, rest[length..].trim()))
}

fn blocks(body: &str) -> Result<Vec<Block>> {
    let mut diagrams = Vec::new();
    let mut ids = HashSet::new();
    let mut lines = body.split_inclusive('\n');
    let mut offset = 0;
    let mut code: Option<Fence> = None;
    while let Some(line) = lines.next() {
        let start = offset;
        offset += line.len();
        let text = line_text(line);
        let Some((fence, info)) = fence_at(text) else {
            continue;
        };
        if let Some(active) = code {
            if fence.marker == active.marker && fence.length >= active.length && info.is_empty() {
                code = None;
            }
            continue;
        }
        if text != OPEN {
            if fence.marker != b'`' || !info.contains('`') {
                code = Some(fence);
            }
            continue;
        }
        let message =
            "A workspace-diagram fence must contain one JSON line followed by three backticks.";
        let content = lines.next().context(message)?;
        let close = lines.next().context(message)?;
        ensure!(line_text(close) == CLOSE, message);
        let diagram: Diagram = serde_json::from_str(content)
            .map_err(|error| anyhow::anyhow!("Invalid workspace-diagram JSON: {error}"))?;
        diagram.validate()?;
        ensure!(
            ids.insert(diagram.id().to_owned()),
            "Duplicate workspace-diagram ID: {}",
            diagram.id()
        );
        offset += content.len() + close.len();
        diagrams.push(Block {
            bytes: start..offset,
            diagram,
        });
    }
    Ok(diagrams)
}

pub fn validate_body(body: &str) -> Result<()> {
    if body.contains(OPEN) {
        blocks(body)?;
    }
    Ok(())
}

pub fn review_units(body: &str) -> Vec<(&str, Option<String>)> {
    let mut chunks = Vec::new();
    let mut cursor = 0;
    if body.contains(OPEN) {
        for block in blocks(body).unwrap_or_default() {
            chunks.extend(
                body[cursor..block.bytes.start]
                    .split_inclusive('\n')
                    .map(|line| (line, None)),
            );
            cursor = block.bytes.end;
            chunks.push((&body[block.bytes], Some(block.diagram.id().to_owned())));
        }
    }
    chunks.extend(
        body[cursor..]
            .split_inclusive('\n')
            .map(|line| (line, None)),
    );
    chunks
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ElementTarget {
    pub diagram_id: String,
    pub kind: ElementKind,
    pub element_id: String,
}

#[derive(Clone)]
pub(crate) struct ElementChange {
    pub target: ElementTarget,
    pub before: ElementValue,
    pub after: ElementValue,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum ElementValue {
    Label(String),
    Position(Option<NodePosition>),
}

fn diagram_in_fence(fence: &str) -> Option<Diagram> {
    let block = blocks(fence).ok()?.into_iter().next()?;
    (block.bytes == (0..fence.len())).then_some(block.diagram)
}

impl ElementChange {
    pub fn is_position(&self) -> bool {
        matches!(self.after, ElementValue::Position(_))
    }

    pub fn overlaps(&self, other: &Self) -> bool {
        self.target == other.target && self.is_position() == other.is_position()
    }

    pub fn read<'a>(&self, body: &'a str) -> Option<(Range<usize>, &'a str, ElementValue)> {
        if !body.contains(OPEN) {
            return None;
        }
        let target = &self.target;
        let block = blocks(body)
            .ok()?
            .into_iter()
            .find(|block| block.diagram.id() == target.diagram_id)?;
        let flow = block.diagram.as_flow()?;
        let value = match target.kind {
            ElementKind::Node => {
                let node = flow
                    .nodes
                    .iter()
                    .find(|node| node.id == target.element_id)?;
                if self.is_position() {
                    ElementValue::Position(node.position)
                } else {
                    ElementValue::Label(node.label.clone())
                }
            }
            ElementKind::Edge => {
                let edge = flow
                    .edges
                    .iter()
                    .find(|edge| edge.id == target.element_id)?;
                ElementValue::Label(edge.label.clone().unwrap_or_default())
            }
        };
        let start = body[..block.bytes.start].split_inclusive('\n').count();
        let fence = &body[block.bytes];
        Some((
            start..start + fence.split_inclusive('\n').count(),
            fence,
            value,
        ))
    }

    pub fn apply(&self, fence: &str) -> Result<String> {
        let mut diagram = diagram_in_fence(fence).context("The diagram is no longer editable.")?;
        ensure!(
            diagram.id() == self.target.diagram_id,
            "The diagram changed."
        );
        let flow = diagram.as_flow_mut().context(FLOW_LABEL_ONLY)?;
        match &self.after {
            ElementValue::Label(label) => {
                let payload = label_payload(
                    fence,
                    flow,
                    self.target.kind,
                    &self.target.element_id,
                    label,
                )?;
                return replace_payload(fence, &payload);
            }
            ElementValue::Position(position) => {
                let node = flow
                    .nodes
                    .iter_mut()
                    .find(|node| node.id == self.target.element_id)
                    .context("The diagram node changed.")?;
                node.position = *position;
            }
        }

        replace_payload(fence, &serde_json::to_string(&diagram)?)
    }
}

pub(crate) fn element_changes(before: &str, after: &str) -> Option<Vec<ElementChange>> {
    let mut before = diagram_in_fence(before)?;
    let after = diagram_in_fence(after)?;
    let before = before.as_flow_mut()?;
    let after = after.as_flow()?;
    let mut edits = Vec::new();
    let mut record = |kind, element_id: &str, before_value, after_value| {
        if before_value != after_value {
            edits.push(ElementChange {
                target: ElementTarget {
                    diagram_id: before.id.clone(),
                    kind,
                    element_id: element_id.to_owned(),
                },
                before: before_value,
                after: after_value,
            });
        }
    };
    for (node, other) in before.nodes.iter_mut().zip(&after.nodes) {
        record(
            ElementKind::Node,
            &node.id,
            ElementValue::Label(std::mem::replace(&mut node.label, other.label.clone())),
            ElementValue::Label(other.label.clone()),
        );
        record(
            ElementKind::Node,
            &node.id,
            ElementValue::Position(std::mem::replace(&mut node.position, other.position)),
            ElementValue::Position(other.position),
        );
    }
    for (edge, other) in before.edges.iter_mut().zip(&after.edges) {
        record(
            ElementKind::Edge,
            &edge.id,
            ElementValue::Label(edge.label.clone().unwrap_or_default()),
            ElementValue::Label(other.label.clone().unwrap_or_default()),
        );
        edge.label.clone_from(&other.label);
    }
    (&*before == after && !edits.is_empty()).then_some(edits)
}

pub(crate) fn review_anchors(
    before: &[(&str, Option<String>)],
    after: &[(&str, Option<String>)],
) -> Vec<(usize, usize)> {
    let indices = after
        .iter()
        .enumerate()
        .filter_map(|(index, (_, id))| Some((id.as_ref()?, index)))
        .collect::<HashMap<_, _>>();
    let mut anchors = Vec::new();
    for (old, (_, id)) in before.iter().enumerate() {
        if let Some(&new) = id.as_ref().and_then(|id| indices.get(id)) {
            if anchors.last().is_some_and(|&(_, prev)| prev >= new) {
                // Keep graph moves atomic with their surroundings.
                return Vec::new();
            }
            anchors.push((old, new));
        }
    }
    anchors
}

fn replace(body: &str, bytes: Range<usize>, diagram: &Diagram) -> Result<String> {
    let mut updated = body.to_owned();
    let mut replacement = diagram.fenced()?;
    if body[bytes.clone()].ends_with('\n') {
        replacement.push('\n');
    }
    updated.replace_range(bytes, &replacement);
    Ok(updated)
}

fn replace_payload(fence: &str, json: &str) -> Result<String> {
    let mut lines = fence.split_inclusive('\n');
    let opening = lines.next().context("Missing diagram opening fence.")?;
    let payload = lines.next().context("Missing diagram payload.")?;
    let closing = lines.next().context("Missing diagram closing fence.")?;
    let ending = if payload.ends_with("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    Ok(format!("{opening}{json}{ending}{closing}"))
}

const FLOW_LABEL_ONLY: &str =
    "Targeted label edits are only supported for flow diagrams. Supply the full diagram object instead.";

pub(crate) fn edit_operations(body: &str, request: DiagramOperations) -> Result<DiagramEdit> {
    let DiagramOperations { diagram_id, edits } = request;
    ensure!(
        (1..=MAX_OPERATIONS).contains(&edits.len()),
        "Supply 1–{MAX_OPERATIONS} diagram operations."
    );
    let mut block = blocks(body)?
        .into_iter()
        .find(|block| block.diagram.id() == diagram_id)
        .with_context(|| format!("Unknown diagram ID: {diagram_id}"))?;
    let original = serde_json::to_string(&block.diagram)?;
    let kind = block.diagram.kind_name();
    let flow = block.diagram.as_flow_mut().with_context(|| format!(
        "Graph operations are only supported for flow diagrams. Supply the full diagram object for {kind} instead."
    ))?;
    for (index, edit) in edits.into_iter().enumerate() {
        flow.apply_operation(edit)
            .map_err(|error| anyhow::anyhow!("Diagram operation {} failed: {error}", index + 1))?;
    }
    block.diagram.validate()?;
    let payload = serde_json::to_string(&block.diagram)?;
    ensure!(
        original != payload,
        "The diagram operations make no changes."
    );
    Ok(DiagramEdit {
        bytes: block.bytes,
        payload,
    })
}

pub fn upsert(body: &str, diagram: Diagram) -> Result<String> {
    diagram.validate()?;
    if let Some(block) = blocks(body)?
        .into_iter()
        .find(|block| block.diagram.id() == diagram.id())
    {
        return replace(body, block.bytes, &diagram);
    }
    let mut updated = body.to_owned();
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    if !updated.is_empty() && !updated.ends_with("\n\n") && !updated.ends_with("\r\n\r\n") {
        updated.push('\n');
    }
    updated.push_str(&diagram.fenced()?);
    updated.push('\n');
    ensure!(
        blocks(&updated)?
            .iter()
            .any(|block| block.diagram.id() == diagram.id()),
        "Close the open Markdown fence before adding a diagram."
    );
    Ok(updated)
}

pub(crate) struct DiagramEdit {
    bytes: Range<usize>,
    pub payload: String,
}

impl DiagramEdit {
    pub fn apply(self, body: &str) -> Result<String> {
        let mut updated = body.to_owned();
        let fence = replace_payload(&body[self.bytes.clone()], &self.payload)?;
        updated.replace_range(self.bytes, &fence);
        Ok(updated)
    }
}

// Work on the validated source line. Reserializing a FlowDiagram would discard
// explicit defaults (e.g. style: solid) and reorder unrelated fields.
fn label_payload(
    fence: &str,
    flow: &FlowDiagram,
    kind: ElementKind,
    element_id: &str,
    label: &str,
) -> Result<String> {
    use serde_json::value::RawValue;
    #[derive(Deserialize)]
    struct Elements<'a> {
        #[serde(borrow)]
        nodes: Vec<&'a RawValue>,
        #[serde(borrow)]
        edges: Vec<&'a RawValue>,
    }
    let source = fence.lines().nth(1).context("Missing diagram payload.")?;
    let elements: Elements = serde_json::from_str(source)?;
    let (name, element) = match kind {
        ElementKind::Node => (
            "node",
            flow.nodes
                .iter()
                .zip(elements.nodes)
                .find_map(|(node, raw)| (node.id == element_id).then_some(raw)),
        ),
        ElementKind::Edge => (
            "edge",
            flow.edges
                .iter()
                .zip(elements.edges)
                .find_map(|(edge, raw)| (edge.id == element_id).then_some(raw)),
        ),
    };
    let element = element.with_context(|| format!("Unknown {name} {element_id}. Read the current diagram and check label_edit.element_kind and label_edit.element_id."))?.get();
    validate_label(label, kind == ElementKind::Edge)
        .map_err(|error| anyhow::anyhow!("Invalid label_edit.label for {name}. {error}"))?;
    let fields: HashMap<String, &RawValue> = serde_json::from_str(element)?;
    let existing = fields.get("label").map(|value| value.get());
    let old: Option<String> = serde_json::from_str(existing.unwrap_or("null"))?;
    ensure!(
        old.as_deref().unwrap_or_default() != label,
        "The {name} {element_id} already has this label. Supply a different label_edit.label."
    );
    let encoded = serde_json::to_string(label)?;
    let (original, replacement) = match existing {
        Some(value) if label.is_empty() => {
            // Only the label key and the separator can precede this parsed
            // value back to the previous comma. A first key uses the next comma.
            let span = element.substr_range(value).context("Missing edge label.")?;
            let member = if let Some(start) = element[..span.start].rfind(',') {
                &element[start..span.end]
            } else {
                let comma = element[span.end..]
                    .find(',')
                    .context("Missing edge fields.")?;
                &element[1..span.end + comma + 1]
            };
            (member, String::new())
        }
        Some(value) => (value, encoded),
        None => {
            let end = &element[element.len() - 1..];
            (end, format!(",\"label\":{encoded}}}"))
        }
    };
    let range = source
        .substr_range(original)
        .context("Could not locate the diagram label.")?;
    let mut payload = source.to_owned();
    payload.replace_range(range, &replacement);
    Ok(payload)
}

pub(crate) fn relabel(
    body: &str,
    diagram_id: &str,
    kind: ElementKind,
    element_id: &str,
    label: &str,
) -> Result<DiagramEdit> {
    let block = blocks(body)?
        .into_iter()
        .find(|block| block.diagram.id() == diagram_id)
        .with_context(|| format!("Unknown diagram ID: {diagram_id}. Read the current document and check label_edit.diagram_id."))?;
    let flow = block.diagram.as_flow().context(FLOW_LABEL_ONLY)?;
    let payload = label_payload(&body[block.bytes.clone()], flow, kind, element_id, label)?;
    Ok(DiagramEdit {
        bytes: block.bytes,
        payload,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const EXAMPLE: &str = r#"{"id":"delivery","nodes":[{"id":"router","label":"Router"},{"id":"worker","label":"Worker"}],"edges":[{"id":"first","from":"router","to":"worker","label":"Send"},{"id":"second","from":"router","to":"worker","label":"Send"},{"id":"loop","from":"worker","to":"worker"}]}"#;

    #[test]
    fn flow_serialization_preserves_legacy_bytes_and_omits_defaults() -> Result<()> {
        let diagram: Diagram = serde_json::from_str(EXAMPLE)?;
        assert_eq!(serde_json::to_string(&diagram)?, EXAMPLE);
        let mut explicit: Value = serde_json::from_str(EXAMPLE)?;
        explicit["type"] = json!("flow");
        explicit["edges"][0]["style"] = json!("solid");
        let parsed = serde_json::from_value::<Diagram>(explicit)?;
        assert!(parsed == diagram);
        assert_eq!(serde_json::to_string(&parsed)?, EXAMPLE);
        assert_eq!(parsed.id(), "delivery");
        assert_eq!(parsed.kind_name(), "flow");
        Ok(())
    }

    #[test]
    fn flow_extensions_validate_and_style_changes_use_whole_diagram_diffs() -> Result<()> {
        let mut graph: Value = serde_json::from_str(EXAMPLE)?;
        graph["type"] = json!("flow");
        graph["nodes"][0]["kind"] = json!("decision");
        graph["nodes"][1]["kind"] = json!("terminal");
        graph["edges"][0]["style"] = json!("dashed");
        graph["edges"][1]["style"] = json!("bidirectional");
        let body = upsert("", serde_json::from_value(graph.clone())?)?;
        let serialized = serde_json::to_value(blocks(&body)?.remove(0).diagram)?;
        assert_eq!(serialized["nodes"], graph["nodes"]);
        assert_eq!(serialized["edges"], graph["edges"]);
        assert!(serialized.get("type").is_none());

        let relabeled =
            relabel(&body, "delivery", ElementKind::Node, "router", "Valid?")?.apply(&body)?;
        assert_eq!(element_changes(&body, &relabeled).unwrap().len(), 1);
        let restyled = body.replace("dashed", "bidirectional");
        assert!(element_changes(&body, &restyled).is_none());

        for invalid_type in [json!("unsupported"), json!(""), json!(true), json!(null)] {
            graph["type"] = invalid_type;
            let error = serde_json::from_value::<Diagram>(graph.clone())
                .err()
                .unwrap();
            assert!(error.to_string().contains("Invalid diagram type"));
            assert!(error.to_string().contains("Supported types: flow"));
        }
        graph["type"] = json!("flow");
        for invalid_style in [json!("dotted"), json!(null), json!(true)] {
            graph["edges"][0]["style"] = invalid_style;
            assert!(serde_json::from_value::<Diagram>(graph.clone()).is_err());
        }
        graph["edges"][0]["style"] = json!("solid");
        graph["nodes"][0]["kind"] = json!("diamond");
        assert!(serde_json::from_value::<Diagram>(graph).is_err());
        Ok(())
    }

    #[test]
    fn review_keeps_a_fence_together_and_skips_examples_inside_code() -> Result<()> {
        let example = format!("````md\n{OPEN}\n{{example}}\n{CLOSE}\n````\n");
        let valid = format!("{OPEN}\n{EXAMPLE}\n{CLOSE}\n");
        let body = format!("{example}\n{valid}After.\n");
        assert_eq!(blocks(&body)?.len(), 1);
        let units = review_units(&body)
            .into_iter()
            .map(|(text, _)| text)
            .collect::<Vec<_>>();
        assert!(units.contains(&valid.as_str()));
        assert_eq!(units.concat(), body);
        Ok(())
    }

    #[test]
    fn validation_rejects_duplicate_dangling_and_incomplete_diagrams() {
        let valid = format!("{OPEN}\n{EXAMPLE}\n{CLOSE}\n");
        assert!(validate_body(&valid).is_ok());
        assert!(validate_body(&format!("{valid}{valid}")).is_err());
        assert!(
            validate_body(&valid.replace("\"from\":\"router\"", "\"from\":\"missing\"")).is_err()
        );
        assert!(validate_body(&valid.replace("\"id\":\"second\"", "\"id\":\"first\"")).is_err());
        assert!(validate_body(&format!("{OPEN}\n{EXAMPLE}")).is_err());
        assert!(validate_body(&valid.replace("{\"id\"", "{\n\"id\"")).is_err());
    }

    #[test]
    fn layout_hints_require_a_directed_main_path_and_distinct_known_returns() -> Result<()> {
        let mut graph: Value = serde_json::from_str(EXAMPLE)?;
        graph["edges"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"back","from":"worker","to":"router"}));
        let base = serde_json::from_value::<Diagram>(graph.clone())?.fenced()?;
        for layout in [json!({}), json!({"main_path":[],"return_edges":[]})] {
            graph["layout"] = layout;
            assert_eq!(
                serde_json::from_value::<Diagram>(graph.clone())?.fenced()?,
                base
            );
        }
        for layout in [
            json!(null),
            json!([]),
            json!({"main_path":null}),
            json!({"return_edges":null}),
            json!({"main_path":["missing"]}),
            json!({"return_edges":["missing"]}),
            json!({"return_edges":["back","back"]}),
            json!({"main_path":["first","second"]}),
            json!({"main_path":["first","back"]}),
            json!({"main_path":["loop"]}),
            json!({"main_path":["first"],"return_edges":["first"]}),
            json!({"unrecognized":[]}),
        ] {
            graph["layout"] = layout;
            assert!(
                validate_body(&format!("{OPEN}\n{graph}\n{CLOSE}")).is_err(),
                "{graph}"
            );
        }
        graph["layout"] = json!({"main_path":["first"],"return_edges":["back","loop"]});
        let body = upsert("", serde_json::from_value(graph)?)?;
        let updated =
            relabel(&body, "delivery", ElementKind::Edge, "back", "Retry")?.apply(&body)?;
        let block = blocks(&updated)?.remove(0);
        let diagram = block.diagram.as_flow().unwrap();
        assert_eq!(diagram.layout.main_path, ["first"]);
        assert_eq!(diagram.layout.return_edges, ["back", "loop"]);
        Ok(())
    }

    #[test]
    fn diagram_groups_require_known_exclusive_members_and_supported_node_kinds() -> Result<()> {
        let mut graph: Value = serde_json::from_str(EXAMPLE)?;
        graph["nodes"][0]["kind"] = json!("queue");
        graph["groups"] = json!([{"id":"zone","label":"Boundary","nodes":["router"]}]);
        let authored = format!("{OPEN}\n{graph}\n{CLOSE}");
        assert!(validate_body(&authored).is_ok());
        for groups in [
            json!([{"id":"zone","label":"Boundary","nodes":["unknown"]}]),
            json!([{"id":"zone","label":"Boundary","nodes":["router","router"]}]),
            json!([{"id":"zone","label":"Boundary","nodes":[]}]),
            json!([["zone", "Boundary", ["router"]]]),
            json!([
                {"id":"zone","label":"Boundary","nodes":["router"]},
                {"id":"another","label":"Other","nodes":["router"]}
            ]),
        ] {
            let mut invalid = graph.clone();
            invalid["groups"] = groups;
            assert!(validate_body(&format!("{OPEN}\n{invalid}\n{CLOSE}")).is_err());
        }
        graph["nodes"][0]["kind"] = json!("unknown");
        assert!(validate_body(&format!("{OPEN}\n{graph}\n{CLOSE}")).is_err());
        Ok(())
    }

    #[test]
    fn authored_positions_are_bounded_integer_pairs_and_survive_agent_labels() -> Result<()> {
        let mut graph: Value = serde_json::from_str(EXAMPLE)?;
        for position in [
            json!(null),
            json!([0]),
            json!([0, 1, 2]),
            json!([0, 1.25]),
            json!([0, "2"]),
            json!([0, -MAX_NODE_COORDINATE - 1]),
            json!({"x":0,"y":1}),
        ] {
            graph["nodes"][0]["position"] = position;
            assert!(validate_body(&format!("{OPEN}\n{graph}\n{CLOSE}")).is_err());
        }
        graph["nodes"][0]["position"] = json!([-110, 72.0]);
        let before = upsert("", serde_json::from_value(graph)?)?;
        let after = relabel(&before, "delivery", ElementKind::Node, "router", "Dispatch")?
            .apply(&before)?;
        let diagram = blocks(&after)?.remove(0).diagram;
        assert_eq!(
            diagram.as_flow().unwrap().nodes[0].position,
            Some([-110, 72])
        );
        assert_eq!(diagram.as_flow().unwrap().nodes[1].position, None);
        Ok(())
    }

    #[test]
    fn label_edits_preserve_source_defaults_and_support_adding_or_clearing_an_arrow_label(
    ) -> Result<()> {
        let source = r#"{"type":"flow","id":"delivery", "nodes":[{"label":"α","id":"a","position":[0, 11.0]}],"edges":[{"from":"a", "id":"reply", "to":"a","style":"solid"}],"groups":[], "layout":{"main_path":[]}}"#;
        let body = format!("{OPEN}\n{source}\n{CLOSE}\n");
        let rename = |body: &str, label| {
            relabel(body, "delivery", ElementKind::Edge, "reply", label)?.apply(body)
        };
        let labeled = rename(&body, r#"Say "α""#)?;
        assert_eq!(
            labeled,
            body.replace(r#""solid""#, r#""solid","label":"Say \"α\"""#)
        );
        let renamed = rename(&labeled, "Delivered")?;
        assert_eq!(renamed, labeled.replace(r#"Say \"α\""#, "Delivered"));
        let cleared = rename(&renamed, "")?;
        assert_eq!(cleared, body);
        assert!(rename(&body, "").is_err());
        let first = body.replace(r#"{"from""#, r#"{"label":"A, B","from""#);
        assert_eq!(rename(&first, "")?, body);
        Ok(())
    }

    #[test]
    fn relabel_uses_stable_ids_when_labels_match() -> Result<()> {
        let body = upsert("Introduction.", serde_json::from_str(EXAMPLE)?)?;
        let updated =
            relabel(&body, "delivery", ElementKind::Edge, "second", "Retry")?.apply(&body)?;
        assert!(updated.starts_with("Introduction.\n\n"));
        let block = blocks(&updated)?.remove(0);
        let graph = block.diagram.as_flow().unwrap();
        assert_eq!(graph.edges[0].label.as_deref(), Some("Send"));
        assert_eq!(graph.edges[1].label.as_deref(), Some("Retry"));
        assert_eq!(graph.edges[1].from, "router");
        assert!(relabel(&body, "delivery", ElementKind::Node, "second", "Retry").is_err());
        Ok(())
    }
}
