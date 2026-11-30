use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
};

#[path = "diagram/portable.rs"]
pub(crate) mod portable;

const OPEN: &str = "```workspace-diagram";
const CLOSE: &str = "```";
const MAX_ID: usize = 64;
const MAX_LABEL: usize = 160;
const MAX_NODES: usize = 24;
const MAX_EDGES: usize = 48;
pub(crate) const MAX_NODE_COORDINATE: i32 = 8192;
pub(crate) const MAX_OPERATIONS: usize = MAX_NODES + MAX_EDGES + MAX_NODES;

type NodePosition = [i32; 2];

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Diagram {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    #[serde(
        default,
        deserialize_with = "diagram_groups",
        skip_serializing_if = "Vec::is_empty"
    )]
    groups: Vec<Group>,
    #[serde(
        default,
        deserialize_with = "LayoutHints::from_object",
        skip_serializing_if = "LayoutHints::is_empty"
    )]
    layout: LayoutHints,
}

#[derive(Default, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
struct LayoutHints {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    main_path: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    return_edges: Vec<String>,
}

impl LayoutHints {
    fn from_object<'de, D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        // Struct deserialization also accepts positional arrays. This field
        // is an optional JSON object in both the diagram and the tool schema.
        let object = serde_json::Map::deserialize(deserializer)?;
        serde_json::from_value(serde_json::Value::Object(object)).map_err(serde::de::Error::custom)
    }

    fn is_empty(&self) -> bool {
        self.main_path.is_empty() && self.return_edges.is_empty()
    }

    fn validate(&self, edges: &[Edge], known_edges: &HashSet<&str>) -> Result<()> {
        let mut returns = HashSet::new();
        for id in &self.return_edges {
            ensure!(
                known_edges.contains(id.as_str()),
                "Unknown return edge: {id}"
            );
            ensure!(returns.insert(id.as_str()), "Duplicate return edge: {id}");
        }

        let mut visited = HashSet::new();
        let mut previous_end = None;
        for id in &self.main_path {
            let edge = edges
                .iter()
                .find(|edge| edge.id == *id)
                .with_context(|| format!("Unknown main path edge: {id}"))?;
            ensure!(
                !returns.contains(id.as_str()),
                "Main path edge {id} cannot also be a return edge."
            );
            if let Some(end) = previous_end {
                ensure!(
                    end == edge.from,
                    "Main path edges must be contiguous at {id}."
                );
            } else {
                visited.insert(edge.from.as_str());
            }
            ensure!(
                visited.insert(edge.to.as_str()),
                "Main path cannot revisit a node at {id}."
            );
            previous_end = Some(edge.to.as_str());
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Node {
    id: String,
    label: String,
    #[serde(
        default,
        deserialize_with = "node_kind",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<NodeKind>,
    #[serde(
        default,
        deserialize_with = "node_position",
        skip_serializing_if = "Option::is_none"
    )]
    position: Option<NodePosition>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum NodeKind {
    Service,
    Database,
    Queue,
    External,
}

fn node_kind<'de, D>(deserializer: D) -> std::result::Result<Option<NodeKind>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    NodeKind::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Group {
    id: String,
    label: String,
    nodes: Vec<String>,
}

fn diagram_groups<'de, D>(deserializer: D) -> std::result::Result<Vec<Group>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Vec::<serde_json::Map<String, serde_json::Value>>::deserialize(deserializer)?
        .into_iter()
        .map(|group| {
            serde_json::from_value::<Group>(serde_json::Value::Object(group))
                .map_err(serde::de::Error::custom)
        })
        .collect()
}

fn node_position<'de, D>(deserializer: D) -> std::result::Result<Option<NodePosition>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let coordinates = <[f64; 2]>::deserialize(deserializer)?;
    let limit = f64::from(MAX_NODE_COORDINATE);
    if coordinates
        .iter()
        .all(|coordinate| coordinate.fract() == 0.0 && coordinate.abs() <= limit)
    {
        Ok(Some(coordinates.map(|coordinate| coordinate as i32)))
    } else {
        Err(serde::de::Error::custom(
            "Expected two bounded integer node coordinates",
        ))
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Edge {
    id: String,
    from: String,
    to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiagramOperations {
    diagram_id: String,
    edits: Vec<Operation>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    AddNode(Node),
    AddEdge(Edge),
    ReconnectEdge {
        id: String,
        from: String,
        to: String,
    },
    UpdateGroup {
        id: String,
        #[serde(default, deserialize_with = "present")]
        label: Option<String>,
        #[serde(default, deserialize_with = "present")]
        nodes: Option<Vec<String>>,
    },
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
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
    pub(crate) fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.id), "Invalid diagram ID: {}", self.id);
        ensure!(
            (1..=MAX_NODES).contains(&self.nodes.len()) && self.edges.len() <= MAX_EDGES,
            "Diagram {} needs 1–{MAX_NODES} nodes and at most {MAX_EDGES} edges.",
            self.id
        );
        if let Some(title) = &self.title {
            validate_label(title, true).context("Invalid diagram title")?;
        }
        let mut nodes = HashSet::new();
        for node in &self.nodes {
            ensure!(
                valid_id(&node.id) && nodes.insert(node.id.as_str()),
                "Invalid or duplicate node ID in diagram {}: {}",
                self.id,
                node.id
            );
            validate_label(&node.label, false)
                .with_context(|| format!("Invalid label for node {}", node.id))?;
        }
        let mut groups = HashSet::new();
        let mut grouped = HashSet::new();
        for group in &self.groups {
            ensure!(
                valid_id(&group.id) && groups.insert(group.id.as_str()),
                "Invalid or duplicate group ID in diagram {}: {}",
                self.id,
                group.id
            );
            validate_label(&group.label, false)
                .with_context(|| format!("Invalid label for group {}", group.id))?;
            ensure!(!group.nodes.is_empty(), "Group {} needs a node.", group.id);
            for id in &group.nodes {
                ensure!(
                    nodes.contains(id.as_str()),
                    "Unknown node {id} in group {}.",
                    group.id
                );
                ensure!(
                    grouped.insert(id.as_str()),
                    "Node {id} belongs to more than one group or is repeated."
                );
            }
        }
        let mut edges = HashSet::new();
        for edge in &self.edges {
            ensure!(
                valid_id(&edge.id) && edges.insert(edge.id.as_str()),
                "Invalid or duplicate edge ID in diagram {}: {}",
                self.id,
                edge.id
            );
            ensure!(
                nodes.contains(edge.from.as_str()) && nodes.contains(edge.to.as_str()),
                "Edge {} in diagram {} refers to an unknown node.",
                edge.id,
                self.id
            );
            if let Some(label) = &edge.label {
                validate_label(label, true)
                    .with_context(|| format!("Invalid label for edge {}", edge.id))?;
            }
        }
        self.layout.validate(&self.edges, &edges)
    }

    fn fenced(&self) -> Result<String> {
        Ok(format!("{OPEN}\n{}\n{CLOSE}", serde_json::to_string(self)?))
    }
}

fn valid_id(id: &str) -> bool {
    id.len() <= MAX_ID
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn validate_label(label: &str, allow_empty: bool) -> Result<()> {
    ensure!(
        (allow_empty || !label.trim().is_empty())
            && label.chars().count() <= MAX_LABEL
            && !label.chars().any(char::is_control),
        "Expected a single-line label up to {MAX_LABEL} characters."
    );
    Ok(())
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
            .context("Invalid workspace-diagram JSON. Use one line with id, nodes, and edges.")?;
        diagram.validate()?;
        ensure!(
            ids.insert(diagram.id.clone()),
            "Duplicate workspace-diagram ID: {}",
            diagram.id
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
            chunks.push((&body[block.bytes], Some(block.diagram.id)));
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
            .find(|block| block.diagram.id == target.diagram_id)?;
        let value = match target.kind {
            ElementKind::Node => {
                let node = block
                    .diagram
                    .nodes
                    .into_iter()
                    .find(|node| node.id == target.element_id)?;
                if self.is_position() {
                    ElementValue::Position(node.position)
                } else {
                    ElementValue::Label(node.label)
                }
            }
            ElementKind::Edge => {
                let edge = block
                    .diagram
                    .edges
                    .into_iter()
                    .find(|edge| edge.id == target.element_id)?;
                ElementValue::Label(edge.label.unwrap_or_default())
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
        ensure!(diagram.id == self.target.diagram_id, "The diagram changed.");
        match &self.after {
            ElementValue::Label(label) => {
                diagram.set_label(self.target.kind, &self.target.element_id, label)?;
            }
            ElementValue::Position(position) => {
                let node = diagram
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
    (before == after && !edits.is_empty()).then_some(edits)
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

fn edited_block(body: &str, request: DiagramOperations) -> Result<Block> {
    let DiagramOperations { diagram_id, edits } = request;
    ensure!(
        (1..=MAX_OPERATIONS).contains(&edits.len()),
        "Supply 1–{MAX_OPERATIONS} diagram operations."
    );
    let mut block = blocks(body)?
        .into_iter()
        .find(|block| block.diagram.id == diagram_id)
        .with_context(|| format!("Unknown diagram ID: {diagram_id}"))?;
    let original = serde_json::to_string(&block.diagram)?;
    for (index, edit) in edits.into_iter().enumerate() {
        block
            .diagram
            .apply_operation(edit)
            .map_err(|error| anyhow::anyhow!("Diagram operation {} failed: {error}", index + 1))?;
    }
    block.diagram.validate()?;
    ensure!(
        original != serde_json::to_string(&block.diagram)?,
        "The diagram operations make no changes."
    );
    Ok(block)
}

pub(crate) fn preview_operations(body: &str, request: DiagramOperations) -> Result<Diagram> {
    Ok(edited_block(body, request)?.diagram)
}

pub(crate) fn apply_operations(body: &str, request: DiagramOperations) -> Result<String> {
    let block = edited_block(body, request)?;
    let replacement = replace_payload(
        &body[block.bytes.clone()],
        &serde_json::to_string(&block.diagram)?,
    )?;
    let mut updated = body.to_owned();
    updated.replace_range(block.bytes, &replacement);
    Ok(updated)
}

pub fn upsert(body: &str, diagram: Diagram) -> Result<String> {
    diagram.validate()?;
    if let Some(block) = blocks(body)?
        .into_iter()
        .find(|block| block.diagram.id == diagram.id)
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
            .any(|block| block.diagram.id == diagram.id),
        "Close the open Markdown fence before adding a diagram."
    );
    Ok(updated)
}

pub fn relabel(
    body: &str,
    diagram_id: &str,
    kind: ElementKind,
    element_id: &str,
    label: &str,
) -> Result<String> {
    let mut block = blocks(body)?
        .into_iter()
        .find(|block| block.diagram.id == diagram_id)
        .with_context(|| format!("Unknown diagram ID: {diagram_id}"))?;
    block.diagram.set_label(kind, element_id, label)?;
    replace(body, block.bytes, &block.diagram)
}

impl Diagram {
    fn apply_operation(&mut self, edit: Operation) -> Result<()> {
        match edit {
            Operation::AddNode(node) => self.nodes.push(node),
            Operation::AddEdge(edge) => self.edges.push(edge),
            Operation::ReconnectEdge { id, from, to } => {
                let edge = self
                    .edges
                    .iter_mut()
                    .find(|edge| edge.id == id)
                    .with_context(|| format!("Unknown edge {id} in diagram {}", self.id))?;
                edge.from = from;
                edge.to = to;
            }
            Operation::UpdateGroup { id, label, nodes } => {
                ensure!(
                    label.is_some() || nodes.is_some(),
                    "Supply a group label or node list."
                );
                let group = self
                    .groups
                    .iter_mut()
                    .find(|group| group.id == id)
                    .with_context(|| format!("Unknown group {id} in diagram {}", self.id))?;
                if let Some(label) = label {
                    group.label = label;
                }
                if let Some(nodes) = nodes {
                    group.nodes = nodes;
                }
            }
        }
        Ok(())
    }

    fn set_label(&mut self, kind: ElementKind, element_id: &str, label: &str) -> Result<()> {
        match kind {
            ElementKind::Node => {
                validate_label(label, false)?;
                let node = self
                    .nodes
                    .iter_mut()
                    .find(|node| node.id == element_id)
                    .with_context(|| format!("Unknown node {element_id} in diagram {}", self.id))?;
                node.label = label.to_owned();
            }
            ElementKind::Edge => {
                validate_label(label, true)?;
                let edge = self
                    .edges
                    .iter_mut()
                    .find(|edge| edge.id == element_id)
                    .with_context(|| format!("Unknown edge {element_id} in diagram {}", self.id))?;
                edge.label = (!label.is_empty()).then(|| label.to_owned());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const EXAMPLE: &str = r#"{"id":"delivery","nodes":[{"id":"router","label":"Router"},{"id":"worker","label":"Worker"}],"edges":[{"id":"first","from":"router","to":"worker","label":"Send"},{"id":"second","from":"router","to":"worker","label":"Send"},{"id":"loop","from":"worker","to":"worker"}]}"#;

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
        let updated = relabel(&body, "delivery", ElementKind::Edge, "back", "Retry")?;
        let diagram = blocks(&updated)?.remove(0).diagram;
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
        let after = relabel(&before, "delivery", ElementKind::Node, "router", "Dispatch")?;
        let diagram = blocks(&after)?.remove(0).diagram;
        assert_eq!(diagram.nodes[0].position, Some([-110, 72]));
        assert_eq!(diagram.nodes[1].position, None);
        Ok(())
    }

    #[test]
    fn relabel_uses_stable_ids_when_labels_match() -> Result<()> {
        let body = upsert("Introduction.", serde_json::from_str(EXAMPLE)?)?;
        let updated = relabel(&body, "delivery", ElementKind::Edge, "second", "Retry")?;
        assert!(updated.starts_with("Introduction.\n\n"));
        let graph = blocks(&updated)?.remove(0).diagram;
        assert_eq!(graph.edges[0].label.as_deref(), Some("Send"));
        assert_eq!(graph.edges[1].label.as_deref(), Some("Retry"));
        assert_eq!(graph.edges[1].from, "router");
        assert!(relabel(&body, "delivery", ElementKind::Node, "second", "Retry").is_err());
        Ok(())
    }
}
