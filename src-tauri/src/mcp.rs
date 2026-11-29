use crate::store::{self, ARTIFACT};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::Path,
};
fn tools() -> Value {
    let empty = json!({"type":"object","properties":{},"additionalProperties":false});
    json!([
        {"name":"create_document","description":"Create the editable document in the workspace side panel. Use for a design doc, spec, plan, or other requested document. Supply a title and the full Markdown body, without duplicating the title. If a document exists, use read_artifact and suggest_changes instead.","inputSchema":{"type":"object","required":["title","markdown","operation_id"],"additionalProperties":false,"properties":{"title":{"type":"string","maxLength":512},"markdown":{"type":"string"},"operation_id":{"type":"string"}}}},
        {"name":"list_artifacts","description":"List the open document and its accepted version.","inputSchema":empty},
        {"name":"read_artifact","description":"Read the current artifact ID, accepted fields and pending proposals. A document has title and Markdown body. A delivery diagram also has node and edge fields.","inputSchema":empty},
        {"name":"suggest_changes","description":"Stage updates to the current document or diagram for human review. Use artifact_id, field names and version from read_artifact. When the edits address a document comment, include its exact Comment ID and a short reply in comment_replies. The reply appears on the version that completes the proposal. Keep unrelated edits in separate proposals. Use create_document to create a Markdown document. To create the event-delivery diagram, use event-delivery with a null base_version_id and at least one edit. Reuse the operation_id when retrying the same batch.","inputSchema":{"type":"object","required":["artifact_id","base_version_id","operation_id","edits"],"properties":{
            "artifact_id":{"enum":[ARTIFACT,"document"],"type":"string"},"base_version_id":{"type":["integer","null"],"minimum":1},"operation_id":{"type":"string"},
            "comment_replies":{"type":"array","maxItems":16,"items":{"type":"object","required":["comment_id","reply"],"additionalProperties":false,"properties":{"comment_id":{"type":"string"},"reply":{"type":"string","maxLength":4000}}}},
            "edits":{"type":"array","items":{"type":"object","required":["target","value"],"properties":{"target":{"type":"string"},"value":{"oneOf":[{"type":"string"},{"type":"array","items":{"type":"integer"},"minItems":2,"maxItems":2}]}}}}}}}
    ])
}
fn call(db: &mut rusqlite::Connection, author: &str, p: &Value) -> Result<Value> {
    let a = &p["arguments"];
    match p["name"].as_str() {
        Some("create_document") => store::create_document(
            db,
            author,
            a["operation_id"].as_str().unwrap_or(""),
            a["title"].as_str().unwrap_or(""),
            a["markdown"].as_str().unwrap_or(""),
        ),
        Some("list_artifacts") => {
            let s = store::snapshot(db)?;
            if s.is_null() {
                return Ok(json!([]));
            }
            let title = s["fields"]["title"]
                .as_str()
                .filter(|v| !v.is_empty())
                .or_else(|| {
                    s["pending"].as_array()?.first()?["edits"]
                        .as_array()?
                        .iter()
                        .find(|e| e["target"] == "title")?["value"]
                        .as_str()
                })
                .unwrap_or("Event delivery");
            Ok(json!([{"artifact_id":s["artifact_id"],"title":title,"version":s["version"]}]))
        }
        Some("read_artifact") => store::snapshot(db),
        Some("suggest_changes") => {
            let snapshot = store::snapshot(db)?;
            let expected = if snapshot.is_null() {
                json!(ARTIFACT)
            } else {
                snapshot["artifact_id"].clone()
            };
            ensure!(a["artifact_id"] == expected, "Unknown artifact");
            let base = match a.get("base_version_id") {
                Some(Value::Null) => 0,
                Some(v) => v.as_i64().filter(|n| *n > 0).ok_or_else(|| {
                    anyhow::anyhow!("Expected a positive base version or null for creation")
                })?,
                None => anyhow::bail!("Missing base_version_id"),
            };
            store::propose_with_replies(
                db,
                author,
                a["operation_id"].as_str().unwrap_or(""),
                base,
                serde_json::from_value(a["edits"].clone())?,
                a.get("comment_replies")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()?
                    .unwrap_or_default(),
            )
        }
        _ => anyhow::bail!("Unknown tool"),
    }
}
pub fn serve(path: &Path, author: &str, trace: Option<&crate::trace::Trace>) -> Result<()> {
    let mut db = store::open(path)?;
    for line in io::stdin().lock().lines() {
        let Ok(m) = serde_json::from_str::<Value>(&line?) else {
            continue;
        };
        let Some(id) = m.get("id") else { continue };
        let result = match m["method"].as_str() {
            Some("initialize") => {
                let protocol_version = match m["params"]["protocolVersion"].as_str() {
                    Some(v @ ("2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25")) => v,
                    _ => "2025-11-25",
                };
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "repo-artifacts", "version": "0.1.0"},
                    "instructions": include_str!("artifact-instructions.txt").trim(),
                })
            }
            Some("ping") => json!({}),
            Some("tools/list") => json!({"tools":tools()}),
            Some("tools/call") => match call(&mut db, author, &m["params"]) {
                Ok(v) => json!({"content":[{"type":"text","text":v.to_string()}]}),
                Err(e) => json!({"isError":true,"content":[{"type":"text","text":e.to_string()}]}),
            },
            _ => {
                println!(
                    "{}",
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unknown method"}})
                );
                continue;
            }
        };
        if let Some(t) = trace {
            let a = &m["params"]["arguments"];
            let body = a["markdown"].as_str().unwrap_or("");
            let failed = result["isError"] == true;
            t.note("artifact.mcp",json!({"method":m["method"],"tool":m["params"]["name"],"op":a["operation_id"],"body_bytes":body.len(),"failed":failed,
                "error":if failed{result["content"][0]["text"].clone()}else{Value::Null}}));
        }
        println!("{}", json!({"jsonrpc":"2.0","id":id,"result":result}));
        io::stdout().flush()?;
    }
    Ok(())
}
