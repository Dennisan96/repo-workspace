use super::{load, Budget, Source, Unavailable, MAX_IMAGES, MAX_PARTS_PER_ITEM};
use crate::session_store::Snapshot;
use percent_encoding::percent_decode_str;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use rusqlite::{Connection, Transaction};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};

pub fn capture(
    db: &Transaction<'_>,
    session: &str,
    run: &str,
    folder: (&Path, &str),
    snapshot: &mut Snapshot,
) -> anyhow::Result<()> {
    let mut budget = Budget::from_snapshot(snapshot, run);
    let prefix = format!("{run}:");
    for item in snapshot.chat["items"].as_array_mut().expect("chat items") {
        if item["kind"] != "assistant"
            || !item["id"]
                .as_str()
                .is_some_and(|id| id.starts_with(&prefix))
            || item["markdownImages"].is_array()
        {
            continue;
        }
        capture_item(db, session, folder, &mut budget, item)?;
    }
    Ok(())
}

pub(crate) fn capture_item(
    db: &Connection,
    session: &str,
    folder: (&Path, &str),
    budget: &mut Budget,
    item: &mut Value,
) -> anyhow::Result<()> {
    let Some(text) = item["text"].as_str().filter(|text| text.contains("![")) else {
        return Ok(());
    };
    let native: Vec<_> = item["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "image" && part["imageId"].is_string())
        .collect();
    let mut paths = HashMap::new();
    let mut bindings = Vec::new();
    for (slot, destination) in destinations(text).take(MAX_PARTS_PER_ITEM).enumerate() {
        // Link destinations can contain arbitrary prose or inline data. The
        // renderer supplies a fallback when a destination has no binding.
        if destination.len() > 4096 {
            continue;
        }
        let path = percent_decode_str(&destination).decode_utf8().ok();
        let part = if let Some(part) = paths.get(path.as_deref().unwrap_or(&destination)) {
            Value::clone(part)
        } else {
            let part = capture_path(
                db,
                session,
                folder,
                budget,
                &native,
                &destination,
                path.as_deref(),
            )?;
            paths.insert(
                path.as_deref().unwrap_or(&destination).to_owned(),
                part.clone(),
            );
            part
        };
        let mut binding = part;
        binding["slot"] = json!(slot);
        binding["destination"] = json!(destination);
        bindings.push(binding);
    }
    if !bindings.is_empty() {
        item["markdownImages"] = json!(bindings);
    }
    Ok(())
}

fn destinations(text: &str) -> impl Iterator<Item = String> + '_ {
    let mut depth = 0usize;
    Parser::new_ext(text, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH).filter_map(
        move |event| {
            match event {
                Event::Start(Tag::Image { dest_url, .. }) => {
                    depth += 1;
                    // Inner images only contribute to the outer image's label.
                    (depth == 1).then(|| dest_url.into_string())
                }
                Event::End(TagEnd::Image) => {
                    depth -= 1;
                    None
                }
                _ => None,
            }
        },
    )
}

fn capture_path(
    db: &Connection,
    session: &str,
    folder: (&Path, &str),
    budget: &mut Budget,
    native: &[&Value],
    destination: &str,
    path: Option<&str>,
) -> anyhow::Result<Value> {
    // An exact path on this answer's stored native output can refer to a
    // provider-owned file outside the bound folder. Reuse its blob, never its path.
    let same_path = native.iter().find(|part| {
        part["sourcePath"]
            .as_str()
            .is_some_and(|source| source == destination || Some(source) == path)
    });
    if let Some(part) = same_path {
        return Ok((**part).clone());
    }
    if destination.starts_with("//")
        || destination.split_once(':').is_some_and(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        })
    {
        return Ok(json!({"type":"image","reason":"Remote image links are unavailable."}));
    }
    let image = match path.filter(|path| is_local_path(path)) {
        Some(path) if budget.count < MAX_IMAGES || !native.is_empty() => load(
            &Source::Workspace {
                path: path.trim_start_matches("./").into(),
                sha256: None,
            },
            Some(folder),
        ),
        Some(_) => Err(Unavailable::TurnLimit),
        None => Err(Unavailable::Unsupported),
    };
    if let Ok(image) = &image {
        let id = super::image_id(session, &image.bytes);
        if let Some(part) = native.iter().find(|part| part["imageId"] == id) {
            return Ok((**part).clone());
        }
    }
    budget.image_part(db, session, 0, None, image)
}

fn is_local_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\0')
        && !path.starts_with("//")
        && !path.split('/').next().unwrap_or_default().contains(':')
}

pub fn native_sources(text: &str) -> Vec<(String, super::Part)> {
    destinations(text)
        .take(MAX_PARTS_PER_ITEM)
        .enumerate()
        .filter_map(|(slot, destination)| {
            if destination.len() > 4096 || is_inline(&destination) {
                return None;
            }
            let path = percent_decode_str(&destination).decode_utf8().ok();
            let source = match path.as_deref().filter(|path| is_local_path(path)) {
                Some(path) => Source::Workspace {
                    path: path.trim_start_matches("./").into(),
                    sha256: None,
                },
                None => Source::Unavailable(Unavailable::ProviderReference),
            };
            Some((
                destination,
                super::Part {
                    slot: slot as u32,
                    content: super::Content::Image {
                        source,
                        caption: None,
                    },
                },
            ))
        })
        .collect()
}

fn is_inline(destination: &str) -> bool {
    destination
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
}

pub fn redact_inline(text: &str) -> Option<String> {
    if !text.contains("![") {
        return None;
    }
    let inline = destinations(text)
        .filter(|destination| is_inline(destination))
        .collect::<Vec<_>>();
    if inline.is_empty() {
        return None;
    }
    let mut clean = text.to_owned();
    for destination in inline {
        clean = clean.replace(&destination, "image-unavailable:");
    }
    Some(clean)
}
