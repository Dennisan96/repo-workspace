use super::{optional_value, record_array, valid_id, validate_label};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ClassDiagram {
    pub(super) id: String,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) title: Option<String>,
    #[serde(deserialize_with = "record_array")]
    classes: Vec<Class>,
    #[serde(deserialize_with = "record_array")]
    relations: Vec<Relation>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Class {
    id: String,
    label: String,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    stereotype: Option<Stereotype>,
    #[serde(
        default,
        deserialize_with = "record_array",
        skip_serializing_if = "Vec::is_empty"
    )]
    members: Vec<Member>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Stereotype {
    Interface,
    Abstract,
    Struct,
    Enum,
    Service,
}

impl Stereotype {
    fn name(self) -> &'static str {
        match self {
            Self::Interface => "interface",
            Self::Abstract => "abstract",
            Self::Struct => "struct",
            Self::Enum => "enum",
            Self::Service => "service",
        }
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Member {
    id: String,
    label: String,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    kind: Option<MemberKind>,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    visibility: Option<Visibility>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum MemberKind {
    Field,
    Method,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Visibility {
    Public,
    Private,
    Protected,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Relation {
    id: String,
    from: String,
    to: String,
    kind: RelationKind,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    label: Option<String>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum RelationKind {
    Inherits,
    Implements,
    Composes,
    Aggregates,
    Associates,
    Depends,
}

impl ClassDiagram {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.id), "Invalid diagram ID: {}", self.id);
        ensure!(
            (1..=16).contains(&self.classes.len()) && self.relations.len() <= 32,
            "Class diagram {} needs 1–16 classes and at most 32 relations.",
            self.id
        );
        if let Some(title) = &self.title {
            validate_label(title, true).context("Invalid diagram title")?;
        }
        let mut classes = HashSet::new();
        for class in &self.classes {
            ensure!(
                valid_id(&class.id) && classes.insert(class.id.as_str()),
                "Invalid or duplicate class ID: {}",
                class.id
            );
            validate_label(&class.label, false)
                .with_context(|| format!("Invalid label for class {}", class.id))?;
            ensure!(
                class.members.len() <= 20,
                "Class {} has more than 20 members.",
                class.id
            );
            let mut members = HashSet::new();
            for member in &class.members {
                ensure!(
                    valid_id(&member.id) && members.insert(member.id.as_str()),
                    "Invalid or duplicate member ID {} in class {}.",
                    member.id,
                    class.id
                );
                validate_label(&member.label, false).with_context(|| {
                    format!("Invalid label for member {}.{}", class.id, member.id)
                })?;
            }
        }
        let mut relations = HashSet::new();
        for relation in &self.relations {
            ensure!(
                valid_id(&relation.id) && relations.insert(relation.id.as_str()),
                "Invalid or duplicate relation ID: {}",
                relation.id
            );
            ensure!(
                classes.contains(relation.from.as_str()) && classes.contains(relation.to.as_str()),
                "Relation {} refers to an unknown class.",
                relation.id
            );
            if let Some(label) = &relation.label {
                validate_label(label, true)
                    .with_context(|| format!("Invalid label for relation {}", relation.id))?;
            }
        }
        Ok(())
    }

    pub(super) fn mermaid(&self, lines: &mut Vec<String>) {
        use super::portable::{escaped_label, label};
        lines.push("classDiagram".to_owned());
        let indices: HashMap<_, _> = self
            .classes
            .iter()
            .enumerate()
            .map(|(index, class)| (class.id.as_str(), index))
            .collect();
        for (index, class) in self.classes.iter().enumerate() {
            let name = label(class.label.trim());
            if class.stereotype.is_none() && class.members.is_empty() {
                lines.push(format!("  class c{index}[{name}]"));
                continue;
            }
            lines.push(format!("  class c{index}[{name}] {{"));
            if let Some(stereotype) = class.stereotype {
                lines.push(format!("    <<{}>>", stereotype.name()));
            }
            for member in &class.members {
                let prefix = match member.visibility {
                    None => "",
                    Some(Visibility::Public) => "+",
                    Some(Visibility::Private) => "-",
                    Some(Visibility::Protected) => "#",
                };
                let text = escaped_label(member.label.trim(), "{};");
                let suffix = if member.kind == Some(MemberKind::Method) && !text.contains('(') {
                    "()"
                } else {
                    ""
                };
                lines.push(format!("    {prefix}{text}{suffix}"));
            }
            lines.push("  }".to_owned());
        }
        for relation in &self.relations {
            let from = indices[relation.from.as_str()];
            let to = indices[relation.to.as_str()];
            let arrow = match relation.kind {
                RelationKind::Inherits => "--|>",
                RelationKind::Implements => "..|>",
                RelationKind::Composes => "*--",
                RelationKind::Aggregates => "o--",
                RelationKind::Associates => "-->",
                RelationKind::Depends => "..>",
            };
            let description = relation
                .label
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map_or_else(String::new, |text| {
                    format!(" : {}", escaped_label(text, ":{};"))
                });
            lines.push(format!("  c{from} {arrow} c{to}{description}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::diagram::{self, Diagram};
    use anyhow::Result;
    use serde_json::{json, Value};

    #[test]
    fn class_validation_accepts_omitted_members_and_cycles() -> Result<()> {
        let graph = json!({"type":"class","id":"schema","classes":[{"id":"a","label":"A"},{"id":"b","label":"B"}],
            "relations":[{"id":"self","from":"a","to":"a","kind":"depends"},{"id":"up","from":"a","to":"b","kind":"inherits"},
                {"id":"down","from":"b","to":"a","kind":"implements"}]});
        let diagram = serde_json::from_value::<Diagram>(graph.clone())?;
        diagram.validate()?;
        assert_eq!(serde_json::to_value(&diagram)?, graph);
        let body = diagram::upsert("", diagram)?;
        assert!(
            diagram::relabel(&body, "schema", diagram::ElementKind::Node, "a", "Changed").is_err()
        );

        let mut maximum = graph.clone();
        maximum["relations"] = json!((0..32)
            .map(|i| json!({
                "id":format!("r{i}"),"from":"a","to":"b","kind":"associates"
            }))
            .collect::<Vec<_>>());
        let mut classes = (0..14)
            .map(|i| json!({"id":format!("c{i}"),"label":"Class"}))
            .collect::<Vec<_>>();
        maximum["classes"]
            .as_array_mut()
            .unwrap()
            .append(&mut classes);
        serde_json::from_value::<Diagram>(maximum.clone())?.validate()?;
        maximum["classes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"extra","label":"Extra"}));
        assert!(serde_json::from_value::<Diagram>(maximum)?
            .validate()
            .is_err());
        Ok(())
    }

    #[test]
    fn class_validation_requires_known_kinds_unique_ids_and_named_records() -> Result<()> {
        let valid: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/er-class.json"))?;
        let graph = &valid["class"];
        for (path, value) in [
            ("/classes/1/id", graph["classes"][0]["id"].clone()),
            ("/classes/1/stereotype", json!("trait")),
            ("/classes/0/label", json!("  ")),
            ("/classes/0/members", Value::Null),
            ("/classes/0/members", json!([["id", "Label"]])),
            ("/classes/0/members/0/kind", json!("constant")),
            ("/classes/0/members/0/visibility", json!("package")),
            (
                "/classes/0/members/0/id",
                graph["classes"][0]["members"][1]["id"].clone(),
            ),
            ("/classes/0/members/0/label", json!("λ".repeat(161))),
            ("/relations/0", json!(["id", "service", "store", "depends"])),
            ("/relations/0/id", graph["relations"][1]["id"].clone()),
            ("/relations/0/kind", json!("contains")),
            ("/relations/0/to", json!("missing")),
        ] {
            let mut graph = graph.clone();
            *graph.pointer_mut(path).unwrap() = value;
            assert!(
                serde_json::from_value::<Diagram>(graph)
                    .map_err(anyhow::Error::from)
                    .and_then(|diagram| diagram.validate())
                    .is_err(),
                "{path}"
            );
        }
        Ok(())
    }
}
