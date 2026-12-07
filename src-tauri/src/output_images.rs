use crate::{preview_receipts, repo_markdown::Repository, session_store::Snapshot, store};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use rusqlite::{params, Connection, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::Cursor,
    path::{Path, PathBuf},
};

mod markdown;
pub(crate) use markdown::capture_item as capture_item_markdown;
pub use markdown::{
    capture as capture_markdown, native_sources as native_markdown,
    redact_inline as redact_inline_markdown,
};

pub const MAX_ENCODED: usize = 6 * 1024 * 1024;
pub const MAX_BYTES: usize = MAX_ENCODED / 4 * 3;
pub const MAX_TURN_BYTES: usize = 18 * 1024 * 1024;
pub const MAX_IMAGES: usize = 16;
const MAX_DIMENSION: u32 = 4096;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
pub const MAX_PARTS_PER_ITEM: usize = 128;

// Only carried by in-process provider actions. Transcript metadata is built by the store.
#[derive(Debug, PartialEq)]
pub enum Source {
    Inline {
        mime: String,
        base64: String,
    },
    Workspace {
        path: String,
        sha256: Option<String>,
    },
    Generated {
        base64: Option<String>,
        artifact: Option<ProviderArtifact>,
        missing: Unavailable,
    },
    Unavailable(Unavailable),
}

#[derive(Debug, PartialEq)]
pub struct ProviderArtifact {
    pub path: PathBuf,
    // None uses the session's existing workspace binding.
    pub root: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Unavailable {
    Unsupported,
    Invalid,
    TooLarge,
    Dimensions,
    Missing,
    Changed,
    TurnLimit,
    ProviderReference,
    ProviderRedacted,
    ProviderTruncated,
    ProviderFailed,
    ProviderInterrupted,
}

impl Unavailable {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Unsupported => "Unsupported image source or format.",
            Self::Invalid => "Invalid or corrupt image.",
            Self::TooLarge => "Image exceeds the output size limit.",
            Self::Dimensions => "Image exceeds the output dimension limit.",
            Self::Missing => "Image content is unavailable.",
            Self::Changed => "Image source changed before it could be saved.",
            Self::TurnLimit => "Turn image limit reached.",
            Self::ProviderReference => {
                "The provider did not supply bytes for this image reference."
            }
            Self::ProviderRedacted => "The provider withheld this result.",
            Self::ProviderTruncated => "The provider truncated this image result.",
            Self::ProviderFailed => "Image generation failed.",
            Self::ProviderInterrupted => "Image generation was interrupted.",
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Content {
    Text(String),
    Image {
        source: Source,
        caption: Option<String>,
    },
}

#[derive(Debug, PartialEq)]
pub struct Part {
    pub slot: u32,
    pub content: Content,
}

#[derive(Debug, PartialEq)]
pub enum Output {
    Parts(Vec<Part>),
    Preview(preview_receipts::Completion),
}

pub fn persist(
    db: &Transaction<'_>,
    session: &str,
    run: &str,
    folder: Option<(&Path, &str)>,
    snapshot: &mut Snapshot,
    outputs: &[(String, Output)],
) -> anyhow::Result<()> {
    let mut budget = Budget::from_snapshot(snapshot, run);
    let items = snapshot.chat["items"].as_array_mut().expect("chat items");
    for (id, output) in outputs {
        let Some(item) = items.iter_mut().find(|item| {
            item["id"] == *id && matches!(item["kind"].as_str(), Some("assistant" | "activity"))
        }) else {
            continue;
        };
        match output {
            Output::Parts(parts) => budget.save_parts(db, session, folder, item, parts)?,
            Output::Preview(completion) => {
                let saved_part = |slot| {
                    item["parts"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|part| part["slot"] == slot)
                };
                let saved_image = saved_part(1);
                if saved_image.is_some_and(|part| part["imageId"].is_string()) {
                    continue;
                }
                let (report, image) =
                    match preview_receipts::claim(db, session, run, id, completion)? {
                        Some((report, image)) => (Some(report), Ok(image)),
                        None => (
                            completion.fallback_report.clone(),
                            completion
                                .fallback_png
                                .as_deref()
                                .ok_or(Unavailable::Missing)
                                .and_then(|png| inline("image/png", png)),
                        ),
                    };
                let mut parts = Vec::new();
                if let Some(report) = report {
                    parts.push(json!({"type":"text","slot":0,"text":report}));
                } else if let Some(saved_report) = saved_part(0) {
                    parts.push(saved_report.clone());
                }
                let metadata = parts
                    .first()
                    .and_then(|part| serde_json::from_str::<Value>(part["text"].as_str()?).ok());
                let caption = metadata
                    .as_ref()
                    .and_then(|report| report["title"].as_str())
                    .map(str::trim)
                    .filter(|title| !title.is_empty())
                    .unwrap_or("Diagram preview");
                let part = budget.image_part(db, session, 1, Some(caption), image)?;
                let previous_failure = saved_image.filter(|saved| saved["reason"].is_string());
                parts.push(if part["reason"].is_string() {
                    previous_failure.cloned().unwrap_or(part)
                } else {
                    part
                });
                item["parts"] = json!(parts);
            }
        }
        if item["parts"].is_array() {
            item["outputRunId"] = json!(run);
        }
    }
    Ok(())
}

pub struct Validated {
    pub mime: &'static str,
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

pub fn inline(mime: &str, base64: &str) -> Result<Validated, Unavailable> {
    if base64.len() > MAX_ENCODED {
        return Err(Unavailable::TooLarge);
    }
    let bytes = STANDARD.decode(base64).map_err(|_| Unavailable::Invalid)?;
    validate(bytes, Some(mime))
}

fn image_id(session: &str, bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(session.as_bytes());
    hash.update([0]);
    hash.update(bytes);
    format!("out-{:x}", hash.finalize())
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn validate(bytes: Vec<u8>, declared_mime: Option<&str>) -> Result<Validated, Unavailable> {
    if bytes.len() > MAX_BYTES {
        return Err(Unavailable::TooLarge);
    }
    let format = image::guess_format(&bytes).map_err(|_| {
        if declared_mime.is_some() {
            Unavailable::Invalid
        } else {
            Unavailable::Unsupported
        }
    })?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::WebP => "image/webp",
        _ => return Err(Unavailable::Unsupported),
    };
    if declared_mime.is_some_and(|declared| declared != mime) {
        return Err(Unavailable::Unsupported);
    }
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(|error| match error {
        image::ImageError::Limits(_) => Unavailable::Dimensions,
        _ => Unavailable::Invalid,
    })?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(Unavailable::Dimensions);
    }
    let mut pixels = vec![0; decoder.total_bytes() as usize];
    decoder
        .read_image(&mut pixels)
        .map_err(|_| Unavailable::Invalid)?;
    Ok(Validated {
        mime,
        bytes,
        width,
        height,
    })
}

pub(crate) fn load(
    source: &Source,
    folder: Option<(&Path, &str)>,
) -> Result<Validated, Unavailable> {
    match source {
        Source::Inline { mime, base64 } => inline(mime, base64),
        Source::Unavailable(reason) => Err(*reason),
        Source::Generated {
            base64,
            artifact,
            missing,
        } => {
            let inline = base64.as_deref().map(|data| {
                if data.len() > MAX_ENCODED {
                    return Err(Unavailable::TooLarge);
                }
                let bytes = STANDARD.decode(data).map_err(|_| Unavailable::Invalid)?;
                validate(bytes, None)
            });
            match inline {
                Some(Ok(image)) => Ok(image),
                original => artifact.as_ref().map_or_else(
                    || original.unwrap_or(Err(*missing)),
                    |artifact| load_artifact(artifact, folder),
                ),
            }
        }
        Source::Workspace { path, sha256 } => {
            let (folder, identity) = folder.ok_or(Unavailable::Unsupported)?;
            let bytes = read_path(folder, identity, Path::new(path))?;
            if sha256
                .as_ref()
                .is_some_and(|expected| !expected.eq_ignore_ascii_case(&digest(&bytes)))
            {
                return Err(Unavailable::Changed);
            }
            validate(bytes, None)
        }
    }
}

fn load_artifact(
    artifact: &ProviderArtifact,
    folder: Option<(&Path, &str)>,
) -> Result<Validated, Unavailable> {
    let bytes = if let Some(root) = &artifact.root {
        let identity = crate::workspace::folder_identity(root).map_err(|_| Unavailable::Missing)?;
        read_path(root, &identity, &artifact.path)?
    } else {
        let (root, identity) = folder.ok_or(Unavailable::Unsupported)?;
        read_path(root, identity, &artifact.path)?
    };
    validate(bytes, None)
}

fn read_path(root: &Path, identity: &str, path: &Path) -> Result<Vec<u8>, Unavailable> {
    let repo = Repository::open(root, identity).map_err(|_| Unavailable::Changed)?;
    let relative = if path.is_absolute() {
        path.strip_prefix(root)
            .map_err(|_| Unavailable::Unsupported)?
    } else {
        path
    };
    let bytes = repo
        .read_regular(
            relative.to_str().ok_or(Unavailable::Unsupported)?,
            MAX_BYTES,
        )
        .map_err(
            |error| match error.downcast_ref::<crate::repo_markdown::RegularReadError>() {
                Some(crate::repo_markdown::RegularReadError::TooLarge(_)) => Unavailable::TooLarge,
                Some(crate::repo_markdown::RegularReadError::Changed) => Unavailable::Changed,
                None => Unavailable::Missing,
            },
        )?
        .ok_or(Unavailable::Missing)?;
    repo.path().map_err(|_| Unavailable::Changed)?;
    Ok(bytes)
}

pub(crate) struct Budget {
    pub(crate) count: usize,
    bytes: usize,
}

impl Budget {
    fn from_snapshot(snapshot: &Snapshot, run: &str) -> Self {
        Self::for_items(
            snapshot.chat["items"].as_array().expect("chat items"),
            run,
            &["parts"],
        )
    }

    pub(crate) fn for_items(items: &[Value], run: &str, fields: &[&str]) -> Self {
        let mut budget = Self { count: 0, bytes: 0 };
        for item in items {
            if item["outputRunId"] == run {
                for key in fields {
                    for part in item[*key].as_array().into_iter().flatten() {
                        if let Some(bytes) = part["byteLength"].as_u64() {
                            budget.count += 1;
                            budget.bytes = budget.bytes.saturating_add(bytes as usize);
                        }
                    }
                }
            }
        }
        budget
    }

    pub(crate) fn save_parts(
        &mut self,
        db: &Connection,
        session: &str,
        folder: Option<(&Path, &str)>,
        item: &mut Value,
        inputs: &[Part],
    ) -> anyhow::Result<()> {
        if inputs.is_empty() {
            return Ok(());
        }
        if !item["parts"].is_array() {
            item["parts"] = json!([]);
        }
        let parts = item["parts"].as_array_mut().expect("output parts");
        for input in inputs.iter().take(MAX_PARTS_PER_ITEM) {
            let index = parts.iter().position(|entry| entry["slot"] == input.slot);
            if index.is_some_and(|index| parts[index]["imageId"].is_string()) {
                // The same native slot can be delivered repeatedly or replayed after its file changes.
                continue;
            }
            if index.is_none() && parts.len() >= MAX_PARTS_PER_ITEM {
                break;
            }
            let value = match &input.content {
                Content::Text(text) => json!({"type":"text","slot":input.slot,"text":text}),
                Content::Image { source, caption } => {
                    let image = if self.count >= MAX_IMAGES {
                        Err(Unavailable::TurnLimit)
                    } else {
                        load(source, folder)
                    };
                    let source_path = match (source, &image) {
                        (
                            Source::Generated {
                                artifact: Some(artifact),
                                base64,
                                ..
                            },
                            Ok(image),
                        ) if base64.is_none()
                            || load_artifact(artifact, folder)
                                .is_ok_and(|saved| saved.bytes == image.bytes) =>
                        {
                            artifact.path.to_str()
                        }
                        _ => None,
                    };
                    let mut part =
                        self.image_part(db, session, input.slot, caption.as_deref(), image)?;
                    if part["imageId"].is_string() {
                        if let Some(path) = source_path {
                            part["sourcePath"] = json!(path);
                        }
                    }
                    part
                }
            };
            match index {
                Some(index)
                    if parts[index]["reason"].is_string() && value["reason"].is_string() => {}
                Some(index) => parts[index] = value,
                None => parts.push(value),
            }
        }
        parts.sort_by_key(|part| part["slot"].as_u64());
        Ok(())
    }

    pub(crate) fn image_part(
        &mut self,
        db: &Connection,
        session: &str,
        slot: u32,
        caption: Option<&str>,
        image: Result<Validated, Unavailable>,
    ) -> anyhow::Result<Value> {
        let mut part = json!({"type":"image","slot":slot});
        if let Some(caption) = caption {
            part["caption"] = json!(caption);
        }
        match image {
            Ok(image)
                if self.count < MAX_IMAGES
                    && self.bytes.saturating_add(image.bytes.len()) <= MAX_TURN_BYTES =>
            {
                self.count += 1;
                self.bytes += image.bytes.len();
                let id = image_id(session, &image.bytes);
                db.execute(
                    "INSERT INTO session_images(session,id,name,mime,bytes,draft,added_at)
                     VALUES (?,?,?,?,?,0,?) ON CONFLICT(session,id) DO NOTHING",
                    params![
                        session,
                        id,
                        "Agent output",
                        image.mime,
                        image.bytes,
                        store::now_ms()
                    ],
                )?;
                part["imageId"] = json!(id);
                part["mime"] = json!(image.mime);
                part["width"] = json!(image.width);
                part["height"] = json!(image.height);
                part["byteLength"] = json!(image.bytes.len());
            }
            Ok(_) => part["reason"] = json!(Unavailable::TurnLimit.message()),
            Err(reason) => part["reason"] = json!(reason.message()),
        }
        Ok(part)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};

    #[test]
    fn output_image_validation_enforces_dimensions_and_byte_and_count_limits() -> anyhow::Result<()>
    {
        let make_png = |width, height| -> anyhow::Result<Vec<u8>> {
            let mut bytes = Vec::new();
            PngEncoder::new(&mut bytes).write_image(
                &vec![0; (width * height * 4) as usize],
                width,
                height,
                ExtendedColorType::Rgba8,
            )?;
            Ok(bytes)
        };
        let too_wide = make_png(MAX_DIMENSION + 1, 1)?;
        assert!(matches!(
            validate(too_wide, None),
            Err(Unavailable::Dimensions)
        ));
        assert!(matches!(
            validate(vec![0; MAX_BYTES + 1], None),
            Err(Unavailable::TooLarge)
        ));
        let img = make_png(1, 1)?;
        assert!(matches!(
            validate(img.clone(), Some("image/jpeg")),
            Err(Unavailable::Unsupported)
        ));

        for (format, mime) in [
            (ImageFormat::Jpeg, "image/jpeg"),
            (ImageFormat::WebP, "image/webp"),
        ] {
            let mut encoded = Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(2, 2).write_to(&mut encoded, format)?;
            assert!(matches!(
                validate(encoded.into_inner(), Some(mime)),
                Ok(Validated {
                    width: 2,
                    height: 2,
                    ..
                })
            ));
        }

        let db = store::open(Path::new(":memory:"))?;
        crate::session_store::ensure_schema(&db)?;
        for (count, bytes) in [(MAX_IMAGES, 0), (0, MAX_TURN_BYTES - img.len() + 1)] {
            let mut budget = Budget { count, bytes };
            let part = budget.image_part(&db, "chat", 4, None, validate(img.clone(), None))?;
            assert_eq!(
                part,
                json!({"type":"image","slot":4,"reason":"Turn image limit reached."})
            );
        }
        let mut budget = Budget {
            count: MAX_IMAGES - 1,
            bytes: MAX_TURN_BYTES - img.len(),
        };
        assert!(
            budget.image_part(&db, "chat", 4, None, validate(img, None))?["imageId"].is_string()
        );
        assert_eq!((budget.count, budget.bytes), (MAX_IMAGES, MAX_TURN_BYTES));
        Ok(())
    }
}
