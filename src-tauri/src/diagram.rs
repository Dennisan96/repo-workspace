use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, ops::Range};

const OPEN: &str = "```workspace-diagram";
const CLOSE: &str = "```";
const MAX_ID: usize = 64;
const MAX_LABEL: usize = 160;
const MAX_NODES: usize = 24;
const MAX_EDGES: usize = 48;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Diagram {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    #[serde(
        default,
        deserialize_with = "LayoutHints::from_object",
        skip_serializing_if = "LayoutHints::is_empty"
    )]
    layout: LayoutHints,
}

#[derive(Default, Deserialize, Serialize)]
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

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Node {
    id: String,
    label: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Edge {
    id: String,
    from: String,
    to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

#[derive(Deserialize)]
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

pub fn review_units(body: &str) -> Vec<&str> {
    let mut chunks = Vec::new();
    let mut cursor = 0;
    if body.contains(OPEN) {
        // Keep an entire graph together when it is added, edited, or removed.
        for block in blocks(body).unwrap_or_default() {
            chunks.extend(body[cursor..block.bytes.start].split_inclusive('\n'));
            cursor = block.bytes.end;
            chunks.push(&body[block.bytes]);
        }
    }
    chunks.extend(body[cursor..].split_inclusive('\n'));
    chunks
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
    match kind {
        ElementKind::Node => {
            validate_label(label, false)?;
            let node = block
                .diagram
                .nodes
                .iter_mut()
                .find(|node| node.id == element_id)
                .with_context(|| format!("Unknown node {element_id} in diagram {diagram_id}"))?;
            node.label = label.to_owned();
        }
        ElementKind::Edge => {
            validate_label(label, true)?;
            let edge = block
                .diagram
                .edges
                .iter_mut()
                .find(|edge| edge.id == element_id)
                .with_context(|| format!("Unknown edge {element_id} in diagram {diagram_id}"))?;
            edge.label = (!label.is_empty()).then(|| label.to_owned());
        }
    }
    replace(body, block.bytes, &block.diagram)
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
        let units = review_units(&body);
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
