use super::*;
use crate::output_images::{Content, Output, Part, Source, Unavailable, MAX_ENCODED};

use crate::output_images::MAX_PARTS_PER_ITEM;
const MAX_TEXT_BYTES: usize = 64 * 1024;

pub(crate) fn inline(mime: &str, base64: &str) -> Source {
    if base64 == "[redacted]" {
        Source::Unavailable(Unavailable::ProviderRedacted)
    } else if base64.len() > MAX_ENCODED {
        Source::Unavailable(Unavailable::TooLarge)
    } else {
        Source::Inline {
            mime: mime.to_owned(),
            base64: base64.to_owned(),
        }
    }
}

pub(crate) fn data_url(url: &Value) -> Source {
    url.as_str()
        .and_then(|url| url.strip_prefix("data:"))
        .and_then(|data| data.split_once(";base64,"))
        .map_or(
            Source::Unavailable(Unavailable::ProviderReference),
            |(mime, data)| inline(mime, data),
        )
}

pub(crate) fn image(source: Source, caption: Option<&str>) -> Content {
    Content::Image {
        source,
        caption: caption.map(|text| text[..text.floor_char_boundary(512)].to_owned()),
    }
}

pub(crate) fn part(slot: usize, content: Content) -> Part {
    Part {
        slot: slot as u32,
        content,
    }
}

pub(crate) fn text(text: &str) -> Content {
    let end = text.floor_char_boundary(MAX_TEXT_BYTES);
    Content::Text(if end == text.len() {
        text.to_owned()
    } else {
        format!("{}\n[Tool output truncated.]", &text[..end])
    })
}

pub(crate) fn message_text(raw: &str) -> Content {
    // Redact whole destinations before clipping can remove their closing delimiter.
    let clean = crate::output_images::redact_inline_markdown(raw);
    text(clean.as_deref().unwrap_or(raw))
}

pub(crate) fn message_blocks(content: &Value) -> Vec<Part> {
    blocks_with(content, message_text)
}

pub(crate) fn blocks(content: &Value) -> Vec<Part> {
    blocks_with(content, text)
}

fn blocks_with(content: &Value, text: fn(&str) -> Content) -> Vec<Part> {
    if let Some(raw) = content.as_str().filter(|text| !text.is_empty()) {
        return vec![part(0, text(raw))];
    }
    let mut images = 0;
    elements(content)
        .take(MAX_PARTS_PER_ITEM)
        .enumerate()
        .filter_map(|(slot, block)| {
            let image_source = match block["type"].as_str()? {
                "text" | "inputText" | "input_text" => {
                    return string(&block["text"]).map(|raw| part(slot, text(raw)));
                }
                "image" if block["source"]["type"] == "base64" => {
                    let source = &block["source"];
                    inline(
                        str_or_empty(&source["media_type"]),
                        str_or_empty(&source["data"]),
                    )
                }
                "image" if block["data"].is_string() => inline(
                    str_or_empty(&block["mimeType"]),
                    str_or_empty(&block["data"]),
                ),
                "image" => Source::Unavailable(Unavailable::ProviderReference),
                "inputImage" => data_url(&block["imageUrl"]),
                "input_image" => data_url(&block["image_url"]),
                _ => return None,
            };
            images += 1;
            let source = if images > crate::output_images::MAX_IMAGES {
                Source::Unavailable(Unavailable::TurnLimit)
            } else {
                image_source
            };
            Some(part(
                slot,
                image(source, string(&block["annotations"]["title"])),
            ))
        })
        .collect()
}

pub(crate) fn emit(id: &str, parts: Vec<Part>, out: &mut Vec<Action>) {
    if !parts.is_empty() {
        out.push(Action::Output {
            item_id: id.to_owned(),
            output: Output::Parts(parts),
        });
    }
}

pub(crate) fn preview_parts(content: &Value) -> Vec<Part> {
    let raw = content.as_str().or_else(|| {
        let [block] = content.as_array()?.as_slice() else {
            return None;
        };
        (block["type"] == "text")
            .then(|| block["text"].as_str())
            .flatten()
    });
    let serialized = raw.filter(|text| text.starts_with("{\"content\":["));
    let decoded: Option<Value> = serialized.and_then(|text| serde_json::from_str(text).ok());
    let missing = if raw == Some("[redacted]") {
        Some(Unavailable::ProviderRedacted)
    } else if serialized.is_some() && decoded.is_none() {
        Some(Unavailable::ProviderTruncated)
    } else {
        None
    };
    let content = decoded.as_ref().map_or(content, |value| &value["content"]);
    let completion = crate::preview_receipts::Completion::from_content(None, content);
    let mut parts = if missing.is_some() {
        Vec::new()
    } else {
        blocks(content)
    };
    let caption = completion
        .fallback_report
        .as_deref()
        .and_then(|report| serde_json::from_str::<Value>(report).ok())
        .and_then(|report| report["title"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "Diagram preview".into());
    for part in &mut parts {
        match &mut part.content {
            Content::Image { caption: label, .. } => *label = Some(caption.clone()),
            Content::Text(raw) if raw.contains(crate::preview_receipts::REPORT_KEY) => {
                *raw = completion
                    .fallback_report
                    .clone()
                    .unwrap_or_else(|| "Diagram preview report unavailable.".into());
            }
            _ => {}
        }
    }
    if !parts
        .iter()
        .any(|part| matches!(part.content, Content::Image { .. }))
    {
        if parts.is_empty() {
            if let Some(report) = completion.fallback_report {
                parts.push(part(0, text(&report)));
            }
        }
        let slot = parts.last().map_or(0, |part| part.slot as usize + 1);
        parts.push(part(
            slot,
            image(
                Source::Unavailable(missing.unwrap_or(Unavailable::Missing)),
                Some(&caption),
            ),
        ));
    }
    parts
}
