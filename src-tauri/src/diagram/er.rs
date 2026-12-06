use super::{optional_value, record_array, valid_id, validate_label};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ErDiagram {
    pub(super) id: String,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    pub(super) title: Option<String>,
    #[serde(deserialize_with = "record_array")]
    entities: Vec<Entity>,
    #[serde(deserialize_with = "record_array")]
    relations: Vec<Relation>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Entity {
    id: String,
    label: String,
    #[serde(default, deserialize_with = "record_array")]
    fields: Vec<Field>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Field {
    id: String,
    name: String,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    field_type: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    key: Option<Key>,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    nullable: Option<bool>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Key {
    Pk,
    Fk,
    Uk,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Relation {
    id: String,
    from: String,
    to: String,
    from_cardinality: Cardinality,
    to_cardinality: Cardinality,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    label: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    identifying: Option<bool>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Cardinality {
    One,
    ZeroOrOne,
    Many,
    OneOrMany,
}

impl Cardinality {
    fn mermaid(&self) -> (&'static str, &'static str) {
        match self {
            Self::One => ("||", "||"),
            Self::ZeroOrOne => ("|o", "o|"),
            Self::Many => ("}o", "o{"),
            Self::OneOrMany => ("}|", "|{"),
        }
    }
}

impl ErDiagram {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.id), "Invalid diagram ID: {}", self.id);
        ensure!(
            (1..=16).contains(&self.entities.len()) && self.relations.len() <= 32,
            "ER diagram {} needs 1–16 entities and at most 32 relations.",
            self.id
        );
        if let Some(title) = &self.title {
            validate_label(title, true).context("Invalid diagram title")?;
        }
        let mut entities = HashSet::new();
        for entity in &self.entities {
            ensure!(
                valid_id(&entity.id) && entities.insert(entity.id.as_str()),
                "Invalid or duplicate entity ID: {}",
                entity.id
            );
            validate_label(&entity.label, false)
                .with_context(|| format!("Invalid label for entity {}", entity.id))?;
            ensure!(
                entity.fields.len() <= 20,
                "Entity {} has more than 20 fields.",
                entity.id
            );
            let mut fields = HashSet::new();
            for field in &entity.fields {
                ensure!(
                    valid_id(&field.id) && fields.insert(field.id.as_str()),
                    "Invalid or duplicate field ID {} in entity {}.",
                    field.id,
                    entity.id
                );
                validate_label(&field.name, false).with_context(|| {
                    format!("Invalid name for field {}.{}", entity.id, field.id)
                })?;
                if let Some(field_type) = &field.field_type {
                    validate_label(field_type, true).with_context(|| {
                        format!("Invalid type for field {}.{}", entity.id, field.id)
                    })?;
                }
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
                entities.contains(relation.from.as_str())
                    && entities.contains(relation.to.as_str()),
                "Relation {} refers to an unknown entity.",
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
        use super::portable::label;
        lines.push("erDiagram".to_owned());
        let indices: HashMap<_, _> = self
            .entities
            .iter()
            .enumerate()
            .map(|(index, entity)| (entity.id.as_str(), index))
            .collect();
        for (index, entity) in self.entities.iter().enumerate() {
            let name = label(entity.label.trim());
            if entity.fields.is_empty() {
                lines.push(format!("  e{index}[{name}]"));
                continue;
            }
            lines.push(format!("  e{index}[{name}] {{"));
            for field in &entity.fields {
                let authored_type = field.field_type.as_deref().unwrap_or("").trim();
                let field_type = attribute_word(authored_type, "unknown");
                let name = attribute_word(field.name.trim(), &format!("field_{}", field.id));
                let key = match field.key {
                    None => "",
                    Some(Key::Pk) => " PK",
                    Some(Key::Fk) => " FK",
                    Some(Key::Uk) => " UK",
                };
                let mut details = Vec::new();
                if name != field.name.trim() {
                    details.push(field.name.trim());
                }
                if !authored_type.is_empty() && authored_type != field_type {
                    details.push(authored_type);
                }
                if field.nullable == Some(true) {
                    details.push("nullable");
                }
                let comment = if details.is_empty() {
                    String::new()
                } else {
                    format!(" {}", label(&details.join(" · ")))
                };
                lines.push(format!("    {field_type} {name}{key}{comment}"));
            }
            lines.push("  }".to_owned());
        }
        for relation in &self.relations {
            let from = indices[relation.from.as_str()];
            let to = indices[relation.to.as_str()];
            let (left, _) = relation.from_cardinality.mermaid();
            let (_, right) = relation.to_cardinality.mermaid();
            let connector = if relation.identifying == Some(false) {
                ".."
            } else {
                "--"
            };
            // Mermaid requires a role. Use a space for an unlabeled relation.
            let role = label(
                relation
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(" "),
            );
            lines.push(format!("  e{from} {left}{connector}{right} e{to} : {role}"));
        }
    }
}

fn attribute_word(text: &str, fallback: &str) -> String {
    if text.is_empty() {
        return fallback.to_owned();
    }
    let mut word: String = text
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '[' | ']' | '(' | ')') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let first_token = word
        .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
        .next()
        .unwrap_or_default();
    if !word.starts_with(|ch: char| ch.is_ascii_alphabetic())
        || ["PK", "FK", "UK"]
            .iter()
            .any(|key| first_token.eq_ignore_ascii_case(key))
    {
        word.insert_str(0, "attr_");
    }
    word
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagram::Diagram;
    use serde_json::{json, Value};

    #[test]
    fn mermaid_attribute_words_avoid_reserved_key_tokens() {
        for word in ["PK", "fk-record", "UK[]", "pk(10)"] {
            assert_eq!(attribute_word(word, "unknown"), format!("attr_{word}"));
        }
        assert_eq!(attribute_word("pk_value", "unknown"), "pk_value");
        assert_eq!(
            attribute_word("numeric(10, 2)?", "unknown"),
            "numeric(10__2)_"
        );
    }

    #[test]
    fn er_validation_accepts_omitted_fields_and_self_relations() -> Result<()> {
        let graph = json!({"type":"er","id":"schema","entities":[{"id":"a","label":"Entity"}],
            "relations":[{"id":"self","from":"a","to":"a","from_cardinality":"one","to_cardinality":"many"}]});
        let diagram = serde_json::from_value::<Diagram>(graph.clone())?;
        diagram.validate()?;
        let serialized = serde_json::to_value(&diagram)?;
        assert_eq!(serialized["type"], "er");
        assert_eq!(serialized["entities"][0]["fields"], json!([]));
        assert!(serde_json::from_value::<Diagram>(serialized)? == diagram);

        let mut boundary = graph.clone();
        boundary["entities"][0]["fields"] = json!((0..20)
            .map(|i| json!({"id":format!("field{i}"),"name":"Name","field_type":"λ".repeat(160)}))
            .collect::<Vec<_>>());
        serde_json::from_value::<Diagram>(boundary.clone())?.validate()?;
        boundary["entities"][0]["fields"][0]["field_type"] = json!("λ".repeat(161));
        assert!(serde_json::from_value::<Diagram>(boundary)?
            .validate()
            .is_err());
        Ok(())
    }

    #[test]
    fn er_validation_rejects_malformed_records_and_references() -> Result<()> {
        let valid: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/er-class.json"))?;
        let graph = &valid["er"];
        for (path, value) in [
            ("/title", Value::Null),
            ("/entities", json!([])),
            ("/entities/0", json!(["a", "A", []])),
            ("/entities/0/id", graph["entities"][1]["id"].clone()),
            ("/entities/0/label", json!("   ")),
            ("/entities/0/fields", json!(vec![Value::Null; 21])),
            ("/entities/0/fields/0", json!(["id", "ID"])),
            (
                "/entities/0/fields/0/id",
                graph["entities"][0]["fields"][1]["id"].clone(),
            ),
            ("/entities/0/fields/0/name", json!("invalid\nname")),
            ("/entities/0/fields/0/key", json!("primary")),
            ("/entities/0/fields/2/nullable", json!("yes")),
            ("/relations/0/id", graph["relations"][1]["id"].clone()),
            ("/relations/0/from", json!("missing")),
            ("/relations/0/to_cardinality", json!("several")),
            ("/relations/2/identifying", Value::Null),
            (
                "/relations/0",
                json!({"id":"r","from":"account","to":"account","from_cardinality":"one",
                "to_cardinality":"one","unexpected":true}),
            ),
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
