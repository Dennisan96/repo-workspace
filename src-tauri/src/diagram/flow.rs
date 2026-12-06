use super::{valid_id, validate_label, ElementKind, NodePosition, MAX_NODE_COORDINATE};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_NODES: usize = 24;
const MAX_EDGES: usize = 48;
pub(crate) const MAX_OPERATIONS: usize = MAX_NODES + MAX_EDGES + MAX_NODES;

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct FlowDiagram {
    pub(super) id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) title: Option<String>,
    pub(super) nodes: Vec<Node>,
    pub(super) edges: Vec<Edge>,
    #[serde(
        default,
        deserialize_with = "diagram_groups",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub(super) groups: Vec<Group>,
    #[serde(
        default,
        deserialize_with = "LayoutHints::from_object",
        skip_serializing_if = "LayoutHints::is_empty"
    )]
    pub(super) layout: LayoutHints,
}

#[derive(Default, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub(super) struct LayoutHints {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) main_path: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) return_edges: Vec<String>,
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
pub(super) struct Node {
    pub(super) id: String,
    pub(super) label: String,
    #[serde(
        default,
        deserialize_with = "node_kind",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) kind: Option<NodeKind>,
    #[serde(
        default,
        deserialize_with = "node_position",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) position: Option<NodePosition>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum NodeKind {
    Service,
    Database,
    Queue,
    External,
    Decision,
    Terminal,
}

fn node_kind<'de, D>(deserializer: D) -> std::result::Result<Option<NodeKind>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    NodeKind::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Group {
    pub(super) id: String,
    pub(super) label: String,
    pub(super) nodes: Vec<String>,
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
pub(super) struct Edge {
    pub(super) id: String,
    pub(super) from: String,
    pub(super) to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) label: Option<String>,
    #[serde(
        default,
        deserialize_with = "edge_style",
        skip_serializing_if = "is_default_edge_style"
    )]
    pub(super) style: Option<EdgeStyle>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum EdgeStyle {
    Solid,
    Dashed,
    Bidirectional,
}

fn edge_style<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<EdgeStyle>, D::Error> {
    EdgeStyle::deserialize(deserializer)
        .map(|style| Some(style).filter(|style| *style != EdgeStyle::Solid))
}

fn is_default_edge_style(style: &Option<EdgeStyle>) -> bool {
    matches!(style, None | Some(EdgeStyle::Solid))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiagramOperations {
    pub(super) diagram_id: String,
    pub(super) edits: Vec<Operation>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Operation {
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

impl FlowDiagram {
    pub(super) fn validate(&self) -> Result<()> {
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
    pub(super) fn apply_operation(&mut self, edit: Operation) -> Result<()> {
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

    pub(super) fn set_label(
        &mut self,
        kind: ElementKind,
        element_id: &str,
        label: &str,
    ) -> Result<()> {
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
