use super::*;
use crate::output_images::{Content, Output, Part, Source, Unavailable, MAX_ENCODED};

use crate::output_images::MAX_PARTS_PER_ITEM;
const MAX_TEXT_BYTES: usize = 64 * 1024;

pub(super) fn inline(mime: &str, base64: &str) -> Source {
    if base64.len() > MAX_ENCODED {
        Source::Unavailable(Unavailable::TooLarge)
    } else {
        Source::Inline {
            mime: mime.to_owned(),
            base64: base64.to_owned(),
        }
    }
}

fn data_url(url: &Value) -> Source {
    url.as_str()
        .and_then(|url| url.strip_prefix("data:"))
        .and_then(|data| data.split_once(";base64,"))
        .map_or(
            Source::Unavailable(Unavailable::ProviderReference),
            |(mime, data)| inline(mime, data),
        )
}

pub(super) fn image(source: Source, caption: Option<&str>) -> Content {
    Content::Image {
        source,
        caption: caption.map(|text| text[..text.floor_char_boundary(512)].to_owned()),
    }
}

pub(super) fn part(slot: usize, content: Content) -> Part {
    Part {
        slot: slot as u32,
        content,
    }
}

pub(super) fn text(text: &str) -> Content {
    let end = text.floor_char_boundary(MAX_TEXT_BYTES);
    Content::Text(if end == text.len() {
        text.to_owned()
    } else {
        format!("{}\n[Tool output truncated.]", &text[..end])
    })
}

pub(super) fn blocks(content: &Value) -> Vec<Part> {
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

pub(super) fn emit(id: &str, parts: Vec<Part>, out: &mut Vec<Action>) {
    if !parts.is_empty() {
        out.push(Action::Output {
            item_id: id.to_owned(),
            output: Output::Parts(parts),
        });
    }
}
