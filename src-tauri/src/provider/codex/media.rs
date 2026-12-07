use super::super::*;
use crate::output_images::{
    Content, Output, Part, ProviderArtifact, Source, Unavailable, MAX_ENCODED, MAX_IMAGES,
};

#[derive(Default)]
pub(super) struct Transcript {
    final_answer: Option<String>,
    last_answer: Option<String>,
    published_answer: Option<String>,
    generated: Vec<Generation>,
    withheld: HashMap<String, Withheld>,
    resolved: HashSet<String>,
}

struct Generation {
    id: String,
    source: Option<Source>,
    pending: bool,
    needs_history: bool,
}

struct Withheld {
    server: String,
    tool: String,
    parts: Vec<Part>,
}

pub(super) struct Scope<'a> {
    pub thread: &'a str,
    pub turn: Option<&'a str>,
    pub parent: bool,
}

impl Transcript {
    pub fn answer(&mut self, id: &str, phase: &Value) {
        match phase.as_str() {
            Some("final_answer") => self.final_answer = Some(id.into()),
            Some("commentary" | "partial_answer") => {
                if self.last_answer.as_deref() == Some(id) {
                    self.last_answer = None;
                }
            }
            _ => self.last_answer = Some(id.into()),
        }
    }

    pub fn item(
        &mut self,
        scope: Scope<'_>,
        cwd: &Path,
        item: &Value,
        complete: bool,
        out: &mut Vec<Action>,
    ) {
        let Some(id) = string(&item["id"]) else {
            return;
        };
        let kind = str_or_empty(&item["type"]);
        if kind == "agentMessage" {
            if complete || string(&item["text"]).is_some() {
                self.answer(id, &item["phase"]);
            }
            return;
        }
        if kind == "imageGeneration" {
            self.generation(scope.thread, cwd, item, id, complete);
            return;
        }
        if !complete {
            return;
        }
        let parts = match kind {
            "imageView" => vec![media::part(
                0,
                media::image(
                    string(&item["path"]).map_or(
                        Source::Unavailable(Unavailable::Missing),
                        |path| Source::Workspace {
                            path: path.to_owned(),
                            sha256: None,
                        },
                    ),
                    Some("Viewed image"),
                ),
            )],
            "mcpToolCall" => {
                let result = &item["result"];
                let content = &result["content"];
                if item["server"] == "workspace_artifacts"
                    && item["tool"] == "preview_diagram"
                    && item["status"] != "failed"
                    && item["error"].is_null()
                {
                    let mut completion = crate::preview_receipts::Completion::from_content(
                        scope.parent.then_some(id),
                        content,
                    );
                    completion.scoped_call = scope.turn.and_then(|turn| {
                        crate::preview_receipts::scoped_call(scope.thread, turn, id)
                    });
                    out.push(Action::Output {
                        item_id: id.into(),
                        output: Output::Preview(completion),
                    });
                    return;
                }
                if let Some(parts) = withheld_mcp(content) {
                    self.defer(id, item, parts, out);
                    return;
                }
                let mut parts = media::blocks(content);
                if let Some(error) = string(&item["error"]["message"]) {
                    let slot = parts.last().map_or(0, |part| part.slot as usize + 1);
                    parts.push(media::part(slot, media::text(error)));
                }
                parts
            }
            "dynamicToolCall" => media::blocks(&item["contentItems"]),
            "functionCallOutput" => media::blocks(&item["output"]),
            _ => return,
        };
        // Full history can downgrade a live completion to a smaller/redacted preview.
        if !parts.is_empty() {
            self.withheld.remove(id);
            self.resolved.insert(id.into());
            media::emit(id, parts, out);
        }
    }

    fn defer(&mut self, id: &str, item: &Value, parts: Vec<Part>, out: &mut Vec<Action>) {
        if self.resolved.contains(id) || self.withheld.contains_key(id) {
            return;
        }
        if self.withheld.len() < MAX_IMAGES {
            self.withheld.insert(
                id.into(),
                Withheld {
                    server: str_or_empty(&item["server"]).into(),
                    tool: str_or_empty(&item["tool"]).into(),
                    parts,
                },
            );
        } else {
            media::emit(id, parts, out);
        }
    }

    fn generation(&mut self, thread: &str, cwd: &Path, item: &Value, id: &str, complete: bool) {
        let index = match self.generated.iter().position(|image| image.id == id) {
            Some(index) => index,
            None if self.generated.len() < crate::output_images::MAX_PARTS_PER_ITEM => {
                self.generated.push(Generation {
                    id: id.into(),
                    source: Some(Source::Unavailable(Unavailable::ProviderInterrupted)),
                    pending: true,
                    needs_history: false,
                });
                self.generated.len() - 1
            }
            None => return,
        };
        if !complete {
            return;
        }
        let image = &mut self.generated[index];
        if !image.pending && !image.needs_history {
            return;
        }
        image.pending = false;
        let status = item["status"].as_str();
        if matches!(
            status,
            Some("failed" | "errored" | "declined" | "interrupted" | "cancelled")
        ) {
            image.needs_history = false;
            image.source = Some(Source::Unavailable(
                if matches!(status, Some("interrupted" | "cancelled")) {
                    Unavailable::ProviderInterrupted
                } else {
                    Unavailable::ProviderFailed
                },
            ));
            return;
        }
        if matches!(status, Some("in_progress" | "inProgress" | "generating")) {
            image.pending = true;
            return;
        }
        if index >= MAX_IMAGES {
            image.source = Some(Source::Unavailable(Unavailable::TurnLimit));
            return;
        }
        let data = string(&item["result"])
            .map(str::trim)
            .filter(|data| !data.is_empty());
        let artifact = string(&item["savedPath"])
            .and_then(|path| artifact_path(thread, id, cwd, Path::new(path)));
        let missing = if item["fileId"].is_string() {
            Unavailable::ProviderReference
        } else if item["savedPath"].is_string() {
            Unavailable::Unsupported
        } else {
            Unavailable::Missing
        };
        image.needs_history = artifact.is_none() && data.is_none_or(|data| data == "[redacted]");
        if image.needs_history && matches!(image.source, Some(Source::Generated { .. }) | None) {
            return;
        }
        image.source = Some(Source::Generated {
            base64: data
                .filter(|data| *data != "[redacted]" && data.len() <= MAX_ENCODED)
                .map(str::to_owned),
            artifact,
            missing: if data == Some("[redacted]") {
                Unavailable::ProviderRedacted
            } else if data.is_some_and(|data| data.len() > MAX_ENCODED) {
                Unavailable::TooLarge
            } else {
                missing
            },
        });
    }

    pub fn pending_generation(&self) -> bool {
        self.generated.iter().any(|image| image.pending)
    }

    pub fn needs_history(&self) -> bool {
        !self.withheld.is_empty() || self.generated.iter().any(|image| image.needs_history)
    }

    pub fn wants(&self, item: &Value) -> bool {
        let Some(id) = string(&item["id"]) else {
            return false;
        };
        if item["type"] == "imageGeneration" {
            return item["status"] == "completed"
                && self
                    .generated
                    .iter()
                    .any(|image| image.id == id && image.needs_history);
        }
        self.withheld.get(id).is_some_and(|pending| {
            item["type"] == "mcpToolCall"
                && str_or_empty(&item["server"]) == pending.server
                && str_or_empty(&item["tool"]) == pending.tool
        })
    }

    pub fn publish(&mut self, finalizing: bool, out: &mut Vec<Action>) {
        for (id, withheld) in &mut self.withheld {
            media::emit(id, std::mem::take(&mut withheld.parts), out);
        }
        // Keep the native IDs and their original slots for late events, but
        // release each payload as soon as it is handed to session storage.
        let parts: Vec<_> = self
            .generated
            .iter_mut()
            .enumerate()
            .filter(|(_, image)| finalizing || !image.pending)
            .filter_map(|(slot, image)| {
                Some(media::part(
                    slot,
                    media::image(image.source.take()?, Some("Generated image")),
                ))
            })
            .collect();
        if parts.is_empty() {
            return;
        }
        let id = self.published_answer.get_or_insert_with(|| {
            self.final_answer
                .clone()
                .or_else(|| self.last_answer.clone())
                .unwrap_or_else(|| format!("generated-answer:{}", self.generated[0].id))
        });
        // The final assistant item can be empty on the wire. Upsert it without
        // a text field so an existing streamed or completed answer keeps its prose.
        out.push(Action::Item {
            item: json!({"id":id,"kind":"assistant"}),
            append: false,
        });
        media::emit(id, parts, out);
    }
}

fn artifact_path(thread: &str, id: &str, cwd: &Path, path: &Path) -> Option<ProviderArtifact> {
    if !path.is_absolute()
        || path.as_os_str().len() > 4096
        || thread.is_empty()
        || thread.len() > 128
        || id.is_empty()
        || id.len() > 220
    {
        return None;
    }
    // Match the installed extension's generated_images/<thread>/<call>.png
    // layout and its executor fallback under the bound workspace.
    let sanitize = |value: &str| {
        value
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                    ch
                } else {
                    '_'
                }
            })
            .collect::<String>()
    };
    let file = format!("{}.png", sanitize(id));
    let workspace_root = cwd.join("generated_images");
    if path == workspace_root.join(&file)
        || path == workspace_root.join(sanitize(thread)).join(&file)
    {
        return Some(ProviderArtifact {
            path: path.into(),
            root: None,
        });
    }
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))?;
    let home = home.canonicalize().ok()?;
    (path
        == home
            .join("generated_images")
            .join(sanitize(thread))
            .join(file))
    .then(|| ProviderArtifact {
        path: path.into(),
        root: Some(home),
    })
}

fn withheld_mcp(content: &Value) -> Option<Vec<Part>> {
    let blocks = content.as_array()?;
    let [block] = blocks.as_slice() else {
        return None;
    };
    let raw = string(&block["text"]).filter(|_| block["type"] == "text")?;
    if raw == "[redacted]" {
        return Some(vec![media::part(
            0,
            media::image(
                Source::Unavailable(Unavailable::ProviderRedacted),
                Some("Tool result"),
            ),
        )]);
    }
    let preview = raw.strip_prefix("{\"content\":[")?;
    if !has_truncation_marker(preview) {
        return None;
    }
    // Parse only complete leading blocks. Never persist the clipped serialized
    // result as text, since the middle of an encoded image can be in either half.
    let mut parts = Vec::new();
    let mut rest = preview;
    for slot in 0..crate::output_images::MAX_PARTS_PER_ITEM {
        let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
        let Some(Ok(block)) = stream.next() else {
            let remaining =
                if rest.contains("\"type\":\"image\"") || rest.contains("\"mimeType\":\"image/") {
                    media::image(
                        Source::Unavailable(Unavailable::ProviderTruncated),
                        Some("Tool image"),
                    )
                } else {
                    Content::Text("The provider truncated this tool result.".into())
                };
            parts.push(media::part(slot, remaining));
            break;
        };
        if block["type"] == "image" && string(&block["data"]).is_some_and(has_truncation_marker) {
            parts.push(media::part(
                slot,
                media::image(
                    Source::Unavailable(Unavailable::ProviderTruncated),
                    Some("Tool image"),
                ),
            ));
        } else {
            parts.extend(
                media::blocks(&json!([block]))
                    .into_iter()
                    .map(|part| media::part(slot, part.content)),
            );
        }
        let Some(tail) = rest[stream.byte_offset()..].trim_start().strip_prefix(',') else {
            break;
        };
        rest = tail;
    }
    Some(parts)
}

fn has_truncation_marker(text: &str) -> bool {
    text.contains(" chars truncated…") || (text.len() > 256 * 1024 && text.contains("..."))
}
