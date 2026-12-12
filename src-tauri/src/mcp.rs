use crate::{
    code_evidence, diagram, diagram_preview, document_patch, session_store,
    store::{self, legacy_artifact},
};
use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    path::Path,
};
mod comments;

fn document_id_schema() -> Value {
    json!({
        "type":"string",
        "minLength":1,
        "description":"Stable document ID from list_documents or a document reference. Requires a bound workspace. Omit to use the document pinned to this turn."
    })
}

fn flow_diagram_schema(id: &Value, label: &Value) -> Value {
    json!({"type":"object","description":"An editable graph with stable IDs. When staging, a matching diagram ID replaces the graph in place. A new ID appends a graph.","required":["id","nodes","edges"],"additionalProperties":false,"properties":{
        "id":id,"title":label,"type":{"const":"flow"},
        "nodes":{"type":"array","minItems":1,"maxItems":24,"items":{"type":"object","required":["id","label"],"additionalProperties":false,"properties":{"id":id,"label":label,
            "kind":{"enum":["service","database","queue","external","decision","terminal"],"description":"Optional semantic node kind."},
            "position":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"integer","minimum":-diagram::MAX_NODE_COORDINATE,"maximum":diagram::MAX_NODE_COORDINATE},
                "description":"Optional [x, y] for the node center in diagram coordinates. Omit to place the node automatically. Preserve existing positions when replacing a graph unless changing its layout."}
        }}},
        "edges":{"type":"array","maxItems":48,"items":{"type":"object","required":["id","from","to"],"additionalProperties":false,"properties":{"id":id,"from":id,"to":id,"label":label,"style":{"enum":["solid","dashed","bidirectional"]}}}},
        "groups":{"type":"array","maxItems":24,"description":"Labeled boundaries around nodes, such as services or trust zones. Each node may appear in one group.","items":{
            "type":"object","required":["id","label","nodes"],"additionalProperties":false,"properties":{
                "id":id,"label":label,"nodes":{"type":"array","minItems":1,"maxItems":24,"uniqueItems":true,"items":id}
            }
        }},
        "layout":{"type":"object","additionalProperties":false,"properties":{
            "main_path":{"type":"array","maxItems":23,"uniqueItems":true,"items":id,"description":"Ordered edge IDs forming a contiguous path without revisiting nodes. Aligns its steps in one column."},
            "return_edges":{"type":"array","maxItems":48,"uniqueItems":true,"items":id,"description":"Edge IDs for feedback or retry routes. Excludes them from row ordering. These IDs cannot appear on the main path."}
        }}
    }})
}

fn sequence_diagram_schema(id: &Value, label: &Value) -> Value {
    let required_label =
        json!({"type":"string","minLength":1,"maxLength":diagram::MAX_LABEL,"pattern":"\\S"});
    json!({"type":"object","description":"A sequence diagram with ordered messages and optional frames and notes. Supply the complete diagram to stage a revision.","required":["type","id","participants","messages"],"additionalProperties":false,"properties":{
        "type":{"const":"sequence"},"id":id,"title":label,
        "participants":{"type":"array","minItems":1,"maxItems":12,"items":{"type":"object","required":["id","label"],"additionalProperties":false,"properties":{
            "id":id,"label":required_label,"kind":{"enum":["actor","service","database","queue","external"]}
        }}},
        "messages":{"type":"array","minItems":1,"maxItems":40,"items":{"type":"object","required":["id","from","to","label"],"additionalProperties":false,"properties":{
            "id":id,"from":id,"to":id,"label":required_label,"kind":{"enum":["sync","async","reply"]}
        }}},
        "blocks":{"type":"array","maxItems":12,"description":"Inclusive message ranges must be disjoint or nested. An alt divider precedes a message inside the range after the first message; else_before and else_label are only valid for alt blocks.","items":{
            "type":"object","required":["id","kind","label","from_message","to_message"],"additionalProperties":false,
            "properties":{"id":id,"kind":{"enum":["alt","opt","loop","par"]},"label":required_label,"from_message":id,"to_message":id,"else_before":id,"else_label":label}
        }},
        "notes":{"type":"array","maxItems":16,"items":{"type":"object","required":["id","participant","label"],"additionalProperties":false,"properties":{
            "id":id,"participant":id,"after_message":id,"label":required_label
        }}}
    }})
}

fn state_diagram_schema(id: &Value, label: &Value) -> Value {
    let required_label =
        json!({"type":"string","minLength":1,"maxLength":diagram::MAX_LABEL,"pattern":"\\S"});
    json!({"type":"object","description":"A state machine with optional guards and composite groups. Supply the complete diagram to stage a revision.","required":["type","id","states","transitions"],"additionalProperties":false,"properties":{
        "type":{"const":"state"},"id":id,"title":label,
        "states":{"type":"array","minItems":1,"maxItems":24,"items":{"type":"object","required":["id","label"],"additionalProperties":false,"properties":{
            "id":id,"label":required_label,"kind":{"enum":["initial","normal","terminal","error"]},"description":label
        }}},
        "transitions":{"type":"array","maxItems":48,"items":{"type":"object","required":["id","from","to"],"additionalProperties":false,"properties":{
            "id":id,"from":id,"to":id,"label":label,"guard":label,"kind":{"enum":["normal","error","return"]}
        }}},
        "groups":{"type":"array","maxItems":12,"description":"Each state can belong to one composite group.","items":{"type":"object","required":["id","label","states"],"additionalProperties":false,"properties":{
            "id":id,"label":required_label,"states":{"type":"array","minItems":1,"maxItems":24,"uniqueItems":true,"items":id}
        }}}
    }})
}

fn er_diagram_schema(id: &Value, label: &Value) -> Value {
    let name =
        json!({"type":"string","minLength":1,"maxLength":diagram::MAX_LABEL,"pattern":"\\S"});
    let cardinality = json!({"enum":["one","zero_or_one","many","one_or_many"]});
    json!({"type":"object","description":"Entity-relationship diagram with selectable entities, fields and relations.","required":["type","id","entities","relations"],"additionalProperties":false,"properties":{
        "type":{"const":"er"},"id":id,"title":label,
        "entities":{"type":"array","minItems":1,"maxItems":16,"items":{"type":"object","required":["id","label"],"additionalProperties":false,"properties":{
            "id":id,"label":name,"fields":{"type":"array","maxItems":20,"items":{"type":"object","required":["id","name"],"additionalProperties":false,"properties":{
                "id":id,"name":name,"field_type":label,"key":{"enum":["pk","fk","uk"]},"nullable":{"type":"boolean"}
            }}}
        }}},
        "relations":{"type":"array","maxItems":32,"items":{"type":"object","required":["id","from","to","from_cardinality","to_cardinality"],"additionalProperties":false,"properties":{
            "id":id,"from":id,"to":id,"from_cardinality":cardinality,"to_cardinality":cardinality,"label":label,"identifying":{"type":"boolean","default":true}
        }}}
    }})
}

fn class_diagram_schema(id: &Value, label: &Value) -> Value {
    let name =
        json!({"type":"string","minLength":1,"maxLength":diagram::MAX_LABEL,"pattern":"\\S"});
    json!({"type":"object","description":"Class and interface diagram with selectable classes, members and relations.","required":["type","id","classes","relations"],"additionalProperties":false,"properties":{
        "type":{"const":"class"},"id":id,"title":label,
        "classes":{"type":"array","minItems":1,"maxItems":16,"items":{"type":"object","required":["id","label"],"additionalProperties":false,"properties":{
            "id":id,"label":name,"stereotype":{"enum":["interface","abstract","struct","enum","service"]},
            "members":{"type":"array","maxItems":20,"items":{"type":"object","required":["id","label"],"additionalProperties":false,"properties":{
                "id":id,"label":name,"kind":{"enum":["field","method"]},"visibility":{"enum":["public","private","protected"]}
            }}}
        }}},
        "relations":{"type":"array","maxItems":32,"items":{"type":"object","required":["id","from","to","kind"],"additionalProperties":false,"properties":{
            "id":id,"from":id,"to":id,"kind":{"enum":["inherits","implements","composes","aggregates","associates","depends"]},"label":label
        }}}
    }})
}

fn gantt_diagram_schema(id: &Value, label: &Value) -> Value {
    let name = json!({"type":"string","maxLength":label["maxLength"],"pattern":"\\S"});
    let time = json!({"type":"number","minimum":0,"maximum":365});
    json!({"type":"object","description":"A rollout timeline. Items use offsets in the chosen unit from start_date or the first timeline unit.","required":["type","id","sections","tasks"],"additionalProperties":false,"properties":{
        "type":{"const":"gantt"},"id":id,"title":label,
        "unit":{"enum":["hour","day","week","sprint","phase"],"default":"week"},
        "start_date":{"type":"string","format":"date","pattern":"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"},
        "sections":{"type":"array","minItems":1,"maxItems":10,"items":{
            "type":"object","required":["id","label"],"additionalProperties":false,"properties":{"id":id,"label":name}
        }},
        "tasks":{"type":"array","minItems":1,"maxItems":36,"description":"Tasks require duration > 0; milestones allow duration 0.","items":{
            "type":"object","required":["id","section","label","start","duration"],"additionalProperties":false,
            "properties":{"id":id,"section":id,"label":name,"start":time,"duration":time,
                "kind":{"enum":["task","milestone"]},"status":{"enum":["planned","active","done","critical"]},
                "depends_on":{"type":"array","maxItems":35,"uniqueItems":true,"items":id}}
        }}
    }})
}

fn chart_diagram_schema(id: &Value, label: &Value) -> Value {
    let name = json!({"type":"string","maxLength":label["maxLength"],"pattern":"\\S"});
    json!({"type":"object","description":"A bar or line chart with one value per category in each series.","required":["type","id","chart_kind","categories","series"],"additionalProperties":false,"properties":{
        "type":{"const":"chart"},"id":id,"title":label,"chart_kind":{"enum":["bar","line"]},
        "x_label":label,"y_label":label,"y_unit":{"type":"string","maxLength":24},
        "y_min":{"type":"number"},"y_max":{"type":"number"},
        "categories":{"type":"array","minItems":1,"maxItems":24,"items":name},
        "series":{"type":"array","minItems":1,"maxItems":6,"items":{
            "type":"object","required":["id","label","values"],"additionalProperties":false,
            "properties":{"id":id,"label":name,"values":{"type":"array","minItems":1,"maxItems":24,"items":{"type":"number"}}}
        }},
        "thresholds":{"type":"array","maxItems":4,"items":{
            "type":"object","required":["id","label","value"],"additionalProperties":false,
            "properties":{"id":id,"label":name,"value":{"type":"number"},"tone":{"enum":["warning","critical","target"]}}
        }}
    }})
}

fn diagram_schema(flow: &Value, id: &Value, label: &Value) -> Value {
    json!({"oneOf":[
        flow,
        sequence_diagram_schema(id, label),
        state_diagram_schema(id, label),
        er_diagram_schema(id, label),
        class_diagram_schema(id, label),
        gantt_diagram_schema(id, label),
        chart_diagram_schema(id, label),
    ]})
}

fn tools(workspace_available: bool, capture_available: bool) -> Value {
    let empty = json!({"type":"object","properties":{},"additionalProperties":false});
    let id = json!({"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"});
    let doc_id = document_id_schema();
    let label = json!({"type":"string","maxLength":diagram::MAX_LABEL});
    let replies = json!({"type":"array","maxItems":16,"items":{"type":"object","required":["comment_id","reply"],"additionalProperties":false,"properties":{"comment_id":{"type":"string"},"reply":{"type":"string","maxLength":4000}}}});
    let version = json!({"type":"integer","minimum":1,"description":"Copy version from read_artifact, or the version identified by the user's reference."});
    let proposal = json!({"type":"integer","minimum":1,"description":"For an uncommitted draft, copy base_proposal_id from the reference or initial_proposal_id from read_artifact. Omit for committed content."});
    let operation = json!({"type":"string","description":"A unique ID for this operation. Reuse it only to retry the same arguments."});
    let flow = flow_diagram_schema(&id, &label);
    let diagram = diagram_schema(&flow, &id, &label);
    let mut add_node = flow["properties"]["nodes"]["items"].clone();
    let mut add_edge = flow["properties"]["edges"]["items"].clone();
    for (schema, name) in [(&mut add_node, "add_node"), (&mut add_edge, "add_edge")] {
        schema["required"].as_array_mut().unwrap().push(json!("op"));
        schema["properties"]["op"] = json!({"const":name});
    }
    let label_edit = json!({
        "description":"Rename one flow node or arrow. Copy the stable IDs and kind from the reference. Use the same label_edit with base_version_id in preview_diagram and suggest_diagram.",
        "type":"object","required":["diagram_id","element_kind","element_id","label"],"additionalProperties":false,
        "properties":{"diagram_id":id,"element_kind":{"type":"string","enum":["node","edge"]},"element_id":id,"label":label}
    });
    let diagram_operations = json!({
        "type":"object","required":["diagram_id","edits"],"additionalProperties":false,
        "description":"Supply an object with diagram_id and an edits array. Each edit has an op and stable element IDs. Edits run in order and the entire batch must leave a valid graph. Copy the latest document version, preserve other elements, and reuse operation_id on retry.",
        "properties":{
            "diagram_id":id,
            "edits":{"type":"array","minItems":1,"maxItems":diagram::MAX_OPERATIONS,"items":{"oneOf":[
                add_node,
                add_edge,
                {"type":"object","required":["op","id","from","to"],"additionalProperties":false,
                    "description":"Reconnect an existing edge while keeping its ID and label. The existing layout hints must still be valid.",
                    "properties":{"op":{"const":"reconnect_edge"},"id":id,"from":id,"to":id}},
                {"type":"object","required":["op","id"],"additionalProperties":false,
                    "description":"Update an existing group. Supply its label, its complete node list, or both. Omitted fields are kept.",
                    "anyOf":[{"required":["label"]},{"required":["nodes"]}],
                    "properties":{"op":{"const":"update_group"},"id":id,"label":label,
                        "nodes":flow["properties"]["groups"]["items"]["properties"]["nodes"]}}
            ]}}
        }
    });
    let patch_item = json!({
        "oneOf":[
            {"type":"object","description":"Replace a unique exact text match in the Markdown body.","required":["kind","find","replace"],"additionalProperties":false,"properties":{
                "kind":{"const":"anchor"},
                "find":{"type":"string","minLength":1,"description":"Exact unique text to locate in the base Markdown body."},
                "replace":{"type":"string","description":"Replacement text. Pass an empty string to delete the matched text."}
            }},
            {"type":"object","description":"Replace a 1-indexed inclusive line range, or insert lines before or after a line.","required":["kind","start_line","content"],"additionalProperties":false,"properties":{
                "kind":{"const":"line_range"},
                "start_line":{"type":"integer","minimum":1,"description":"1-indexed start line (or target line for insert_before/insert_after; use line_count + 1 with insert_before to append)."},
                "end_line":{"type":"integer","minimum":1,"description":"1-indexed inclusive end line for replace mode. Defaults to start_line when omitted."},
                "mode":{"type":"string","enum":["replace","insert_before","insert_after"],"default":"replace"},
                "content":{"type":"string","description":"Replacement or inserted text. Pass an empty string in replace mode to delete the line range."}
            }},
            {"type":"object","description":"Edit a Markdown section identified by heading title or ancestor path (e.g. \"Rollout\" or \"Architecture > Router\").","required":["kind","heading","content"],"additionalProperties":false,"properties":{
                "kind":{"const":"section"},
                "heading":{"type":"string","minLength":1,"description":"Heading title or ' > '-separated ancestor heading path (optional leading '#' prefix supported)."},
                "mode":{"type":"string","enum":["replace_body","replace_section","prepend","append","insert_before"],"default":"replace_body"},
                "content":{"type":"string","description":"New section content. Pass an empty string in replace_body or replace_section to clear or delete."}
            }}
        ]
    });
    let mut list = json!([
        {"name":"create_document","description":"Commit version 1 of a new document and open it in the side panel. Supply the title and complete Markdown body. Include workspace-diagram fences in technical designs. Use sequence for API calls and failure paths, ER for typed schemas and cardinalities, class for service interfaces, state for lifecycles, and flow for grouped architecture with a main path and failure or retry branches.","inputSchema":{"type":"object","required":["title","markdown","operation_id"],"additionalProperties":false,"properties":{"title":{"type":"string","maxLength":512},"markdown":{"type":"string"},"operation_id":operation}}},
        {"name":"read_artifact","description":"Read a document, its version, and pending proposals. Markdown documents include source with a section outline and numbered lines usable with patch_document. For an older uncommitted document, source identifies the initial proposal as its base. Returns null when no document is pinned.","annotations":{"readOnlyHint":true,"openWorldHint":false},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"doc_id":doc_id}}},
        {"name":"patch_document","description":"Stage targeted edits to a Markdown document body without rewriting untouched sections. Supports one or more non-overlapping patches by exact unique anchor text, 1-indexed line range, or Markdown section heading, applied atomically against the base document.","inputSchema":{"type":"object","required":["base_version_id","operation_id","patches"],"additionalProperties":false,"properties":{
            "doc_id":doc_id,"base_version_id":version,"base_proposal_id":proposal,"operation_id":operation,"comment_replies":replies,
            "patches":{"type":"array","minItems":1,"maxItems":document_patch::MAX_PATCHES,"items":patch_item}
        }}},
        {"name":"suggest_changes","description":"Stage edits to the title or Markdown body for review. Use the complete new value for each edited field. Reserve full-body writes for title changes, major restructures, or whole-document rewrites; prefer patch_document for targeted prose edits.","inputSchema":{"type":"object","required":["base_version_id","operation_id","edits"],"properties":{
            "doc_id":doc_id,
            "artifact_id":{"enum":[legacy_artifact::ID,"document"],"type":"string","description":"Defaults to the current artifact. Use event-delivery when explicitly creating the legacy demo."},
            "base_version_id":{"type":["integer","null"],"minimum":1,"description":"Copy version from read_artifact. Null is only for creating the legacy event-delivery demo."},
            "base_proposal_id":proposal,"operation_id":operation,
            "comment_replies":replies,
            "edits":{"type":"array","items":{"type":"object","required":["target","value"],"properties":{"target":{"type":"string","description":"Use title or body for Markdown documents, or a field from an existing legacy diagram."},"value":{"oneOf":[{"type":"string"},{"type":"array","items":{"type":"integer"},"minItems":2,"maxItems":2}]}}}}}}},
        {"name":"suggest_diagram","description":"Stage a diagram edit for review. Supply exactly one of diagram, label_edit, or operations. Choose sequence for APIs, ER for schemas, class for interfaces, state for lifecycles, or flow for grouped system architecture. Preserve stable IDs on updates.","inputSchema":{"type":"object","required":["base_version_id","operation_id"],"additionalProperties":false,"oneOf":[{"required":["diagram"]},{"required":["label_edit"]},{"required":["operations"]}],"properties":{
            "base_version_id":version,"base_proposal_id":proposal,"operation_id":operation,"comment_replies":replies,
            "doc_id":doc_id,
            "diagram":diagram,
            "operations":diagram_operations,
            "label_edit":label_edit
        }}}
    ]);
    if workspace_available {
        list.as_array_mut()
            .unwrap()
            .extend(crate::chat_visuals::tools());
        if capture_available {
            list.as_array_mut().unwrap().extend(comments::tools());
            list.as_array_mut().unwrap().push(json!({
                "name":"list_documents",
                "description":"List documents in the bound workspace, including ones opened in other chats. Returns stable doc_id values, titles, file paths, versions, pending counts, and the document pinned to this turn. Does not open or select a document.",
                "annotations":{"readOnlyHint":true,"openWorldHint":false},
                "inputSchema":empty
            }));
            list.as_array_mut().unwrap().push(json!({
                "name":"check_citations",
                "description":"Compare a committed Markdown document with the bound working tree, including uncommitted edits. Returns citation statuses, captured excerpts, and current excerpts where available. Omit version to check the latest committed version.",
                "annotations":{"readOnlyHint":true,"openWorldHint":false},
                "inputSchema":{"type":"object","additionalProperties":false,"properties":{"doc_id":doc_id,"version":version}}
            }));
            list.as_array_mut().unwrap().push(json!({
                "name":"capture_code_evidence",
                "description":"Read an authorized file relative to the session folder and compare it with Git HEAD. The app stores the entire file text, revision and selected range in its local SQLite database (workspace.sqlite), even for a one-line citation. Capture does not write repository files. Returns an evidence ID, a page of selected lines, commit or working-copy provenance, Markdown citations and a permalink when available. Include a short distinguishing summary. Use inspect_code_evidence for more lines.",
                "annotations":{"readOnlyHint":false,"idempotentHint":true,"openWorldHint":false},
                "inputSchema":{"type":"object","required":["path"],"additionalProperties":false,"properties":{
                    "path":{"type":"string","minLength":1,"maxLength":1024,"description":"File path relative to the bound session folder (no leading slash, '..', or symlinks)."},
                    "start_line":{"type":"integer","minimum":1,"description":"First 1-based line to capture. Defaults to 1."},
                    "end_line":{"type":"integer","minimum":1,"description":"Last 1-based line to capture. Defaults to the last line of the file."},
                    "symbol":{"type":"string","minLength":1,"maxLength":120,"description":"Optional identifier verified to appear within the captured line range."},
                    "summary":{"type":"string","minLength":1,"maxLength":64,"description":"Concise 2–5 word label describing what this snippet shows (e.g. 'Turn submission', 'Versioned snapshot', 'Tab reattach'). Displayed when the reader expands inline citation clusters to distinguish co-anchored references."}
                }}
            }));
        }
        list.as_array_mut().unwrap().push(json!({
            "name":"inspect_code_evidence",
            "description":"Inspect the selected range of a snapshot in the app’s local SQLite database for the bound repository and obtain Markdown citations for the observed source or a proposal that uses it as context. For a continuation, pass nextLine as from_line.",
            "annotations":{"readOnlyHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","required":["id"],"additionalProperties":false,"properties":{
                "id":{"type":"string","pattern":"^[a-f0-9]{64}$","description":"The exact Code evidence ID from the user's reference."},
                "from_line":{"type":"integer","minimum":1,"description":"Omit for the first page of the captured range."}
            }}
        }));
        let offset = json!({"type":"integer","minimum":0,"maximum":100000,"default":0});
        list.as_array_mut().unwrap().push(json!({
            "name":"preview_diagram",
            "description":"Preview a full diagram, or pass the same label_edit or operations and base_version_id as for suggest_diagram. Returns a rendered PNG and layout observations at the saved panel width or the default width, without changing the document or staging a proposal. Before creating or updating a diagram, inspect the preview for clipped labels, crossings, and readable branches at panel width. Start with offsets of zero. Use scroll_x or scroll_y in CSS pixels to see additional areas.",
            "annotations":{"readOnlyHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","additionalProperties":false,
                "oneOf":[{"required":["diagram"],"not":{"anyOf":[{"required":["base_version_id"]},{"required":["base_proposal_id"]},{"required":["operations"]},{"required":["label_edit"]}]}},
                         {"required":["operations","base_version_id"],"not":{"required":["diagram"]}},
                         {"required":["label_edit","base_version_id"],"not":{"required":["diagram"]}}],
                "properties":{"doc_id":doc_id,"diagram":diagram,"operations":diagram_operations,"label_edit":label_edit,
                    "base_version_id":version,"base_proposal_id":proposal,"scroll_x":offset,"scroll_y":offset}
            }
        }));
    }
    list
}

fn bound_document_folder(db: &Connection, session_run: Option<(&str, &str)>) -> Result<String> {
    let (session, run) =
        session_run.context("Document targeting needs a bound Repo Workspace turn.")?;
    db.query_row(
        "SELECT b.folder FROM turn_runs t JOIN bindings b ON b.session = t.session
         WHERE t.session = ? AND t.run = ? AND b.folder <> ''
         AND b.folder = json_extract(t.intent, '$.folder')",
        [session, run],
        |row| row.get(0),
    )
    .optional()?
    .context("Document targeting needs a bound Repo Workspace turn.")
}

fn resolve_document(
    db: &Connection,
    arguments: &Value,
    session_run: Option<(&str, &str)>,
) -> Result<Option<String>> {
    let Some(explicit) = arguments.get("doc_id") else {
        return match session_run {
            Some((sid, run)) => session_store::turn_doc_id(db, sid, run),
            None => Ok(Some(store::DEFAULT_DOC.to_owned())),
        };
    };
    let doc_id = explicit
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .context("Supply a non-empty doc_id from list_documents or a document reference.")?;
    let folder = bound_document_folder(db, session_run)?;
    ensure!(
        store::document_meta(db, doc_id)?.is_some_and(|doc| doc.repo_path == folder),
        "Document is unavailable in the bound workspace."
    );
    Ok(Some(doc_id.to_owned()))
}

fn list_documents(db: &Connection, session_run: Option<(&str, &str)>) -> Result<Value> {
    let folder = bound_document_folder(db, session_run)?;
    let (session, run) =
        session_run.context("Document targeting needs a bound Repo Workspace turn.")?;
    let list = session_store::list_workspace_documents(db, session, &folder)?;
    let documents: Vec<_> = list["documents"]
        .as_array()
        .expect("workspace documents array")
        .iter()
        .map(|doc| {
            json!({
                "doc_id": doc["id"],
                "title": doc["title"],
                "file_path": doc["filePath"],
                "version": doc["version"],
                "pending_count": doc["pendingCount"],
            })
        })
        .collect();
    let pinned = session_store::turn_doc_id(db, session, run)?
        .filter(|id| documents.iter().any(|doc| doc["doc_id"] == *id));
    Ok(json!({ "documents": documents, "pinned_doc_id": pinned }))
}

fn markdown_body(snapshot: &Value, proposal_id: Option<i64>) -> Option<&str> {
    match proposal_id {
        None => snapshot["fields"]["body"].as_str(),
        Some(id) => snapshot["pending"]
            .as_array()?
            .iter()
            .find(|p| p["id"].as_i64() == Some(id) && p["base"] == snapshot["version"])?["edits"]
            .as_array()?
            .iter()
            .find(|edit| edit["target"] == "body")?["value"]
            .as_str(),
    }
}

fn read_artifact(db: &Connection, doc_id: &str) -> Result<Value> {
    let mut snapshot = store::snapshot_doc(db, doc_id, false)?;
    if snapshot["artifact_id"] == "document" {
        let proposal_id = &snapshot["initial_proposal_id"];
        if let Some(body) = markdown_body(&snapshot, proposal_id.as_i64()) {
            snapshot["source"] = document_patch::source(body, &snapshot["version"], proposal_id);
        }
    }
    Ok(snapshot)
}

fn call(
    db: &mut rusqlite::Connection,
    author: &str,
    p: &Value,
    session_run: Option<(&str, &str)>,
) -> Result<Value> {
    let a = &p["arguments"];
    let session = session_run.map(|(sid, _)| sid);
    match p["name"].as_str() {
        Some("create_document") => {
            let op = a["operation_id"].as_str().unwrap_or("");
            let title = a["title"].as_str().unwrap_or("");
            let markdown = a["markdown"].as_str().unwrap_or("");
            if let Some((sid, run)) = session_run {
                store::proposal_transaction(db, |tx| {
                    // A retry may arrive on a different turn with a different tool
                    // operation ID, even after the first creation committed.
                    let request: Option<String> = tx.query_row(
                        "SELECT json_extract(intent, '$.submission.userItem.designRequestId')
                         FROM turn_runs WHERE session=? AND run=?",
                        (sid, run),
                        |row| row.get(0),
                    )?;
                    let design_op = request.map(|id| format!("design:{id}"));
                    let op = design_op.as_deref().unwrap_or(op);
                    let doc_ids = session_store::session_doc_ids(tx, sid)?;
                    if let Some(existing) = store::find_proposal_doc(tx, author, op, &doc_ids)? {
                        return store::create_document_tx(
                            tx, &existing, "", author, op, title, markdown,
                        );
                    }
                    let active = session_store::turn_doc_id(tx, sid, run)?;
                    let repo_path = session_store::session_folder(tx, sid)?.unwrap_or_default();
                    let target = match active.as_deref() {
                        Some(active) if store::can_create_artifact_in(tx, active)? => {
                            active.to_owned()
                        }
                        _ => session_store::new_id(tx)?,
                    };
                    let receipt = store::create_document_tx(
                        tx, &target, &repo_path, author, op, title, markdown,
                    )?;
                    session_store::set_turn_doc(tx, sid, run, active.as_deref(), &target)?;
                    Ok(receipt)
                })
            } else {
                store::create_document(db, author, op, title, markdown)
            }
        }
        // Older harness turns may still call these tools by name.
        Some("list_artifacts") => {
            let doc_ids = match session {
                Some(sid) => session_store::session_doc_ids(db, sid)?,
                None => vec![store::DEFAULT_DOC.to_owned()],
            };
            let mut items = Vec::new();
            for doc_id in doc_ids {
                let s = store::snapshot_doc(db, &doc_id, false)?;
                if s.is_null() {
                    continue;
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
                    .unwrap_or(legacy_artifact::TITLE);
                items.push(json!({
                    "artifact_id": s["artifact_id"],
                    "doc_id": doc_id,
                    "file_path": s["file_path"],
                    "title": title,
                    "version": s["version"]
                }));
            }
            Ok(json!(items))
        }
        Some("list_documents") => list_documents(db, session_run),
        Some("read_artifact") => match resolve_document(db, a, session_run)? {
            Some(doc_id) => read_artifact(db, &doc_id),
            None => Ok(Value::Null),
        },
        Some("patch_document") => {
            let doc_id = resolve_document(db, a, session_run)?
                .context("Create a document with create_document first.")?;
            let base = a["base_version_id"]
                .as_i64()
                .filter(|version| *version > 0)
                .ok_or_else(|| anyhow::anyhow!("Expected a document version"))?;
            let requested_proposal = match a.get("base_proposal_id") {
                None | Some(Value::Null) => None,
                Some(value) => Some(
                    value
                        .as_i64()
                        .filter(|id| *id > 0)
                        .ok_or_else(|| anyhow::anyhow!("Expected a positive base_proposal_id."))?,
                ),
            };
            let op = a["operation_id"].as_str().unwrap_or("");
            ensure!(
                !op.is_empty() && op.len() <= 200,
                "Supply an operation ID up to 200 bytes."
            );
            let patches: Vec<document_patch::PatchOp> = serde_json::from_value(
                a.get("patches")
                    .cloned()
                    .ok_or_else(|| anyhow::anyhow!("Supply a non-empty patches array."))?,
            )?;
            let draft = store::edit_draft_in(db, &doc_id, author, op, base, requested_proposal)?;
            let accepted;
            let fields = if let Some((_, fields)) = &draft {
                fields
            } else {
                if store::snapshot_doc(db, &doc_id, false)?.is_null() {
                    anyhow::bail!("Create a document with create_document first.");
                }
                accepted = store::committed_version_in(db, &doc_id, base)?;
                ensure!(
                    accepted["artifact_id"] == "document",
                    "Targeted document patches require a Markdown document."
                );
                &accepted["fields"]
            };
            let body = fields["body"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("The selected version has no Markdown body"))?;
            let updated = document_patch::apply_patches(body, &patches)?;
            let edits = vec![store::Edit {
                target: "body".into(),
                value: json!(updated),
            }];
            let replies = comment_replies(a)?;
            match draft {
                Some((id, fields)) => store::propose_draft_in(
                    db, &doc_id, author, op, base, id, fields, edits, replies,
                ),
                None => store::propose_with_replies_in(
                    db, &doc_id, "", author, op, base, edits, replies,
                ),
            }
        }
        Some(name @ ("suggest_diagram" | "suggest_diagram_label")) => {
            let targeted = targeted_diagram_edit(a, name == "suggest_diagram_label")?;
            let doc_id = resolve_document(db, a, session_run)?
                .ok_or_else(|| anyhow::anyhow!("Create a document with create_document first."))?;
            let base = diagram_base(a)?;
            let op = a["operation_id"]
                .as_str()
                .filter(|id| !id.trim().is_empty())
                .context("Supply a unique operation_id. Reuse it only to retry the same edit.")?;
            let requested_draft = diagram_draft(a)?;
            let draft = store::edit_draft_in(db, &doc_id, author, op, base, requested_draft)?;
            let accepted;
            let fields = if let Some((_, fields)) = &draft {
                fields
            } else {
                accepted = store::committed_version_in(db, &doc_id, base)?;
                ensure!(
                    accepted["artifact_id"] == "document",
                    "Editable inline diagrams belong to a Markdown document."
                );
                &accepted["fields"]
            };
            let body = fields["body"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("The selected version has no Markdown body"))?;
            let updated = match targeted {
                Some(edit) => edit.candidate(body)?.apply(body)?,
                None => diagram::upsert(body, serde_json::from_value(a["diagram"].clone())?)?,
            };
            let edits = vec![store::Edit {
                target: "body".into(),
                value: json!(updated),
            }];
            let replies = comment_replies(a)?;
            match draft {
                Some((id, fields)) => store::propose_draft_in(
                    db, &doc_id, author, op, base, id, fields, edits, replies,
                ),
                None if targeted.is_some() => store::proposal_transaction(db, |tx| {
                    // Compare the head in the same transaction that stages a new proposal.
                    // A retry still needs the stored receipt through normal proposal validation.
                    ensure!(
                        store::next_version_in(tx, &doc_id)? - 1 == base
                            || store::find_proposal_doc(tx, author, op, std::slice::from_ref(&doc_id))?.is_some(),
                        "The document version changed. Read the current version and retry with a new operation ID."
                    );
                    store::propose_with_replies_tx(
                        tx, &doc_id, "", author, op, base, edits, replies,
                    )
                }),
                None => store::propose_with_replies_in(
                    db, &doc_id, "", author, op, base, edits, replies,
                ),
            }
        }
        Some("suggest_changes") => {
            let active = resolve_document(db, a, session_run)?;
            let snapshot = match &active {
                Some(doc_id) => store::snapshot_doc(db, doc_id, false)?,
                None => Value::Null,
            };
            let expected = if a["base_proposal_id"].is_i64() {
                json!("document")
            } else if snapshot.is_null() {
                json!(legacy_artifact::ID)
            } else {
                snapshot["artifact_id"].clone()
            };
            if let Some(provided) = a.get("artifact_id") {
                ensure!(*provided == expected, "Unknown artifact");
            } else {
                ensure!(
                    !snapshot.is_null(),
                    "Create a document with create_document first."
                );
            }
            let base = match a.get("base_version_id") {
                Some(Value::Null) => 0,
                Some(v) => v.as_i64().filter(|n| *n > 0).ok_or_else(|| {
                    anyhow::anyhow!("Expected a positive base version or null for creation")
                })?,
                None => anyhow::bail!("Missing base_version_id"),
            };
            ensure!(
                base != 0 || (a.get("doc_id").is_none() && a["artifact_id"] == legacy_artifact::ID),
                "Use an existing base version with doc_id. A new Markdown document starts with create_document."
            );
            let op = a["operation_id"].as_str().unwrap_or("");
            let edits = serde_json::from_value(a["edits"].clone())?;
            let replies = comment_replies(a)?;
            let attach = session_run.filter(|_| active.is_none());
            let doc_id = match active {
                Some(id) => id,
                None => session_store::new_id(db)?,
            };
            let repo_path = match session {
                Some(sid) => session_store::session_folder(db, sid)?.unwrap_or_default(),
                None => String::new(),
            };
            if let Some(requested) = a["base_proposal_id"].as_i64() {
                let (id, fields) =
                    store::edit_draft_in(db, &doc_id, author, op, base, Some(requested))?
                        .ok_or_else(|| anyhow::anyhow!("The draft is unavailable."))?;
                store::propose_draft_in(db, &doc_id, author, op, base, id, fields, edits, replies)
            } else {
                store::proposal_transaction(db, |tx| {
                    let receipt = store::propose_with_replies_tx(
                        tx, &doc_id, &repo_path, author, op, base, edits, replies,
                    )?;
                    if let Some((sid, run)) = attach {
                        session_store::set_turn_doc(tx, sid, run, None, &doc_id)?;
                    }
                    Ok(receipt)
                })
            }
        }
        _ => anyhow::bail!("Unknown tool"),
    }
}

fn comment_replies(arguments: &Value) -> Result<Vec<store::CommentReply>> {
    Ok(arguments
        .get("comment_replies")
        .cloned()
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default())
}

enum FolderGuard<'a> {
    Session {
        root: &'a Path,
        folder: &'a Path,
    },
    #[cfg(test)]
    Verified {
        folder: &'a Path,
        identity: &'a str,
    },
}

impl<'a> FolderGuard<'a> {
    fn require(&self, session_run: Option<(&str, &str)>) -> Result<(&'a Path, String)> {
        match *self {
            Self::Session { root, folder } => {
                let (session, run) = session_run.ok_or_else(|| {
                    anyhow::anyhow!(
                        "Code evidence capture needs an active Repo Workspace chat with a bound folder."
                    )
                })?;
                let (folder, identity) = bound_evidence_repo(root, session, run, folder)?;
                crate::workspace::require_folder(folder, &identity)?;
                Ok((folder, identity))
            }
            #[cfg(test)]
            Self::Verified { folder, identity } => {
                crate::workspace::require_folder(folder, identity)?;
                Ok((folder, identity.to_owned()))
            }
        }
    }
}

fn bound_evidence_repo<'a>(
    root: &Path,
    session: &str,
    run: &str,
    folder: &'a Path,
) -> Result<(&'a Path, String)> {
    let registry = store::connect_read_only(&session_store::db_path(root))?;
    let raw: Option<String> = registry
        .query_row(
            "SELECT intent FROM turn_runs WHERE run=? AND session=?",
            [run, session],
            |row| row.get(0),
        )
        .optional()?;
    let raw = raw.context("The session folder is unavailable or has changed.")?;
    let intent: Value = serde_json::from_str(&raw)?;
    let bound_folder = intent["folder"]
        .as_str()
        .context("The session folder is unavailable or has changed.")?;
    let identity = intent["folderIdentity"]
        .as_str()
        .context("The session folder is unavailable or has changed.")?;
    ensure!(
        Path::new(bound_folder) == folder,
        "The session folder is unavailable or has changed."
    );
    Ok((folder, identity.to_owned()))
}

fn diagram_base(args: &Value) -> Result<i64> {
    args["base_version_id"]
        .as_i64()
        .filter(|id| *id > 0)
        .context("Supply a positive base_version_id from read_artifact or the referenced version.")
}

fn diagram_draft(args: &Value) -> Result<Option<i64>> {
    args.get("base_proposal_id")
        .map(|id| {
            id.as_i64().filter(|id| *id > 0).context(
                "Supply a positive base_proposal_id for a draft or omit it for committed content.",
            )
        })
        .transpose()
}

#[derive(Clone, Copy)]
enum TargetedEdit<'a> {
    Operations(&'a Value),
    Label { edit: &'a Value, legacy: bool },
}

fn targeted_diagram_edit(args: &Value, legacy: bool) -> Result<Option<TargetedEdit<'_>>> {
    let label = if legacy {
        Some(args)
    } else {
        args.get("label_edit")
    };
    match (args.get("diagram"), args.get("operations"), label) {
        (Some(_), None, None) => Ok(None),
        (None, Some(ops), None) => Ok(Some(TargetedEdit::Operations(ops))),
        (None, None, Some(edit)) => Ok(Some(TargetedEdit::Label { edit, legacy })),
        _ => anyhow::bail!("Pass exactly one of diagram, label_edit, or operations."),
    }
}

impl TargetedEdit<'_> {
    fn candidate(self, body: &str) -> Result<diagram::DiagramEdit> {
        match self {
            Self::Operations(ops) => {
                diagram::edit_operations(body, parse_diagram_operations(ops.clone())?)
            }
            Self::Label { edit, legacy } => label_candidate(body, edit, legacy),
        }
    }
}

fn label_candidate(body: &str, edit: &Value, legacy: bool) -> Result<diagram::DiagramEdit> {
    let fields = edit.as_object().context(
        "Supply label_edit as an object with diagram_id, element_kind, element_id and label.",
    )?;
    if !legacy {
        for field in fields.keys() {
            ensure!(matches!(field.as_str(), "diagram_id" | "element_kind" | "element_id" | "label"),
                "Unknown label_edit.{field}. Supply only diagram_id, element_kind, element_id and label.");
        }
    }
    let id = |key: &str| {
        edit[key]
            .as_str()
            .filter(|id| diagram::valid_id(id))
            .with_context(|| {
                format!(
                    "Supply label_edit.{key} as a stable ID from the reference or read_artifact."
                )
            })
    };
    let kind = match edit["element_kind"].as_str() {
        Some("node") => diagram::ElementKind::Node,
        Some("edge") => diagram::ElementKind::Edge,
        _ => anyhow::bail!("Set label_edit.element_kind to 'node' or 'edge' (for an arrow)."),
    };
    let label = edit["label"]
        .as_str()
        .context("Supply label_edit.label as a single-line string.")?;
    diagram::relabel(body, id("diagram_id")?, kind, id("element_id")?, label)
}

fn parse_diagram_operations(value: Value) -> Result<diagram::DiagramOperations> {
    ensure!(
        value.is_object(),
        "Pass operations as an object with diagram_id and an edits array."
    );
    if let Some(edits) = value["edits"].as_array() {
        for (index, edit) in edits.iter().enumerate() {
            ensure!(matches!(edit["op"].as_str(), Some("add_node" | "add_edge" | "reconnect_edge" | "update_group")),
                "Invalid operations.edits[{index}].op ({}). Use add_node, add_edge, reconnect_edge or update_group. To rename one node or arrow, replace operations with label_edit and supply diagram_id, element_kind, element_id and label.", edit["op"]);
        }
    }
    Ok(serde_json::from_value(value)?)
}

fn preview_request(
    db: &Connection,
    doc_id: Option<&str>,
    mut arguments: Value,
) -> Result<diagram_preview::Request> {
    if let Some(edit) = targeted_diagram_edit(&arguments, false)? {
        let base = diagram_base(&arguments)?;
        let doc_id = doc_id.context("Choose an existing document for a targeted diagram edit.")?;
        let snapshot = store::snapshot_doc(db, doc_id, false)?;
        ensure!(snapshot["artifact_id"] == "document" && snapshot["version"].as_i64() == Some(base),
            "The document version changed or is unavailable. Read the current document before previewing.");
        let draft = diagram_draft(&arguments)?.or(snapshot["initial_proposal_id"].as_i64());
        let body = markdown_body(&snapshot, draft)
            .context("The selected document or draft has no current Markdown body. Read the current document before previewing.")?;
        let candidate = edit.candidate(body)?;
        let args = arguments.as_object_mut().unwrap();
        for field in [
            "base_version_id",
            "base_proposal_id",
            "operations",
            "label_edit",
        ] {
            args.remove(field);
        }
        args.insert(
            "diagram".to_owned(),
            serde_json::from_str(&candidate.payload)?,
        );
    }
    arguments
        .as_object_mut()
        .context("Supply diagram preview arguments.")?
        .remove("doc_id");
    Ok(serde_json::from_value(arguments)?)
}

fn tool_result(
    db: &mut rusqlite::Connection,
    author: &str,
    params: &Value,
    session_run: Option<(&str, &str)>,
    folder: Option<&FolderGuard<'_>>,
    root: Option<&Path>,
) -> Result<Value> {
    if let Some(name @ (crate::chat_visuals::PREVIEW | crate::chat_visuals::PUBLISH)) =
        params["name"].as_str()
    {
        let (session, run) =
            session_run.context("Chat visuals need an active Repo Workspace turn.")?;
        let root = root.context("Chat visuals need a workspace data directory.")?;
        return crate::chat_visuals::call(db, root, session, run, name, &params["arguments"]);
    }
    if matches!(
        params["name"].as_str(),
        Some("list_comments" | "reply_to_comment")
    ) {
        let session_run =
            session_run.context("Comment tools need an active Repo Workspace turn.")?;
        let guard = folder.context("Comment tools need a bound Repo Workspace folder.")?;
        let (folder, identity) = guard.require(Some(session_run))?;
        let binding = session_store::FolderBinding {
            folder: folder
                .to_str()
                .context("Invalid workspace folder.")?
                .to_owned(),
            identity,
        };
        let receipt = comments::call(db, author, params, session_run, &binding)?;
        return Ok(json!({"content":[{"type":"text","text":receipt.to_string()}]}));
    }
    if params["name"] == "check_citations" {
        let mut version = None;
        if let Some(args) = params.get("arguments") {
            let args = args
                .as_object()
                .context("Pass citation check arguments as an object.")?;
            ensure!(
                args.keys()
                    .all(|key| matches!(key.as_str(), "version" | "doc_id")),
                "Only version and doc_id may be specified."
            );
            version = args
                .get("version")
                .map(|value| {
                    value
                        .as_i64()
                        .filter(|version| *version > 0)
                        .context("Supply a positive committed version.")
                })
                .transpose()?;
        }
        let (session, run) =
            session_run.context("Citation checks need an active Repo Workspace turn.")?;
        let guard = folder.context("Citation checks need a bound Repo Workspace folder.")?;
        let (folder, identity) = match *guard {
            FolderGuard::Session { root, folder } => {
                bound_evidence_repo(root, session, run, folder)?
            }
            #[cfg(test)]
            FolderGuard::Verified { folder, identity } => (folder, identity.to_owned()),
        };
        let tx = db.unchecked_transaction()?;
        let doc_id = resolve_document(&tx, &params["arguments"], session_run)?
            .context("This turn has no pinned document.")?;
        let repo = code_evidence::EvidenceRepo {
            path: folder,
            identity: Some(&identity),
        };
        let result = code_evidence::audit::check(&tx, repo, &doc_id, version, None)?;
        return Ok(json!({"content":[{"type":"text","text":result.to_string()}]}));
    }
    if params["name"] == "capture_code_evidence" {
        ensure!(
            session_run.is_some(),
            "Code evidence capture needs an active Repo Workspace chat with a bound folder."
        );
        let guard = folder.ok_or_else(|| {
            anyhow::anyhow!(
                "Code evidence capture needs an active Repo Workspace chat with a bound folder."
            )
        })?;
        let (folder, identity) = guard.require(session_run)?;
        let repo = code_evidence::EvidenceRepo {
            path: folder,
            identity: Some(&identity),
        };
        let arguments = &params["arguments"];
        let path = arguments["path"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Supply a file path relative to the session folder."))?;
        let start_line = arguments
            .get("start_line")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
        let end_line = arguments
            .get("end_line")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
        let symbol = arguments
            .get("symbol")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
        let summary = arguments
            .get("summary")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
        let evidence = code_evidence::capture_for_agent(
            db, repo, path, start_line, end_line, symbol, summary,
        )?;
        return Ok(json!({"content":[{"type":"text","text":evidence.to_string()}]}));
    }
    if params["name"] == "inspect_code_evidence" {
        ensure!(
            session_run.is_some(),
            "Code evidence needs a bound Repo Workspace chat."
        );
        let arguments = &params["arguments"];
        let id = arguments["id"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Supply the Code evidence ID."))?;
        let from_line = arguments
            .get("from_line")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
        let guard = folder.context("Code evidence needs a bound Repo Workspace chat.")?;
        let (folder, _) = guard.require(session_run)?;
        let evidence = code_evidence::for_agent(db, folder, id, from_line)?;
        return Ok(json!({"content":[{"type":"text","text":evidence.to_string()}]}));
    }
    if params["name"] == "preview_diagram" {
        let (session, run) = session_run.ok_or_else(|| {
            anyhow::anyhow!(
                "Diagram preview needs an active Repo Workspace chat with a bound folder."
            )
        })?;
        let doc_id = resolve_document(db, &params["arguments"], session_run)?;
        let request = preview_request(db, doc_id.as_deref(), params["arguments"].clone())?;
        let root = root.context("Diagram preview needs a workspace data directory.")?;
        let mut preview =
            diagram_preview::render(db, session, doc_id.as_deref(), request, root, run)?;
        let call_id = (author == "codex")
            .then(|| params["_meta"]["callId"].as_str())
            .flatten();
        let metadata = &params["_meta"]["x-codex-turn-metadata"];
        let scoped_call = call_id.and_then(|call| {
            crate::preview_receipts::scoped_call(
                metadata["thread_id"].as_str()?,
                metadata["turn_id"].as_str()?,
                call,
            )
        });
        // A full image remains usable in the MCP result even if receipt storage fails.
        if let Err(error) = crate::preview_receipts::stage(
            db,
            session,
            run,
            scoped_call.as_deref().or(call_id),
            &mut preview,
        ) {
            eprintln!("Could not save diagram preview receipt: {error}");
        }
        return Ok(json!({"content":[
            {"type":"text","text":preview.report.to_string()},
            {"type":"image","mimeType":"image/png","data":preview.png}
        ]}));
    }
    let mut receipt = call(db, author, params, session_run)?;
    if receipt["status"] == "pending" && receipt["proposal_id"].is_i64() {
        let location = if params["name"] == "create_document" {
            "Document"
        } else {
            "Document → Changes"
        };
        receipt["review_location"] = json!(location);
    }
    Ok(json!({"content":[{"type":"text","text":receipt.to_string()}]}))
}

pub fn serve(
    path: &Path,
    author: &str,
    trace: Option<&crate::trace::Trace>,
    folder: Option<&Path>,
) -> Result<()> {
    let mut db = store::open(path)?;
    session_store::ensure_schema(&db)?;
    let session_run = trace.and_then(crate::trace::Trace::session_run);
    let folder_guard = folder.and_then(|folder| {
        path.parent()
            .map(|root| FolderGuard::Session { root, folder })
    });
    let mut stdout = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let Ok(m) = serde_json::from_str::<Value>(&line?) else {
            continue;
        };
        let Some(id) = m.get("id") else { continue };
        let result = match m["method"].as_str() {
            Some("initialize") => {
                let protocol_version = m["params"]["protocolVersion"]
                    .as_str()
                    .filter(|v| {
                        matches!(
                            *v,
                            "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25"
                        )
                    })
                    .unwrap_or("2025-11-25");
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "repo-artifacts", "version": "0.1.0"},
                    "instructions": include_str!("artifact-instructions.txt").trim(),
                })
            }
            Some("ping") => json!({}),
            Some("tools/list") => {
                json!({"tools":tools(session_run.is_some(), folder_guard.is_some())})
            }
            Some("tools/call") => match session_run
                .map_or(Ok(()), |(_, run)| {
                    crate::session_store::ToolLease::check(path.parent().unwrap(), run)
                })
                .and_then(|()| {
                    tool_result(
                        &mut db,
                        author,
                        &m["params"],
                        session_run,
                        folder_guard.as_ref(),
                        path.parent(),
                    )
                }) {
                Ok(content) => content,
                Err(e) => json!({"isError":true,"content":[{"type":"text","text":e.to_string()}]}),
            },
            _ => Value::Null,
        };
        let response = if result.is_null() {
            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unknown method"}})
        } else {
            if let Some(t) = trace {
                let a = &m["params"]["arguments"];
                let body = a["markdown"].as_str().unwrap_or("");
                let failed = result["isError"] == true;
                t.note("artifact.mcp",json!({"method":m["method"],"tool":m["params"]["name"],"op":a["operation_id"],"body_bytes":body.len(),"failed":failed,
                    "error":if failed{result["content"][0]["text"].clone()}else{Value::Null}}));
            }
            json!({"jsonrpc":"2.0","id":id,"result":result})
        };
        serde_json::to_writer(&mut stdout, &response)?;
        stdout.write_all(b"\n")?;
        stdout.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool_result(
        db: &mut rusqlite::Connection,
        author: &str,
        params: &Value,
        session_run: Option<(&str, &str)>,
        folder: Option<&FolderGuard<'_>>,
    ) -> Result<Value> {
        super::tool_result(db, author, params, session_run, folder, None)
    }

    fn call(db: &mut rusqlite::Connection, author: &str, p: &Value) -> Result<Value> {
        super::call(db, author, p, None)
    }

    #[test]
    fn artifact_instructions_diagrams_validate() -> Result<()> {
        let instructions = include_str!("artifact-instructions.txt");
        assert_eq!(instructions.matches("```workspace-diagram\n").count(), 3);
        diagram::validate_body(instructions)
    }

    #[test]
    fn creation_receipt_is_committed_and_followup_tools_stage_review() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let mut run = |name: &str, arguments: Value| -> Result<Value> {
            let output = tool_result(
                &mut db,
                "codex",
                &json!({"name":name,"arguments":arguments}),
                None,
                None,
            )?;
            Ok(serde_json::from_str(
                output["content"][0]["text"].as_str().unwrap(),
            )?)
        };
        let receipt = run(
            "create_document",
            json!({
                "title":"Delivery", "markdown":"Retry once.", "operation_id":"create"
            }),
        )?;
        assert_eq!(receipt["status"], "committed");
        assert_eq!(receipt["version"], 1);
        assert!(receipt.get("review_location").is_none());
        for (tool, args) in [
            (
                "patch_document",
                json!({"patches":[{"kind":"anchor","find":"once","replace":"twice"}]}),
            ),
            (
                "suggest_changes",
                json!({"edits":[{"target":"title","value":"Retry policy"}]}),
            ),
            (
                "suggest_diagram",
                json!({"diagram":{"id":"delivery","nodes":[{"id":"a","label":"Intake"}],"edges":[]}}),
            ),
        ] {
            let mut args = args;
            args["base_version_id"] = json!(1);
            args["operation_id"] = json!(tool);
            let pending = run(tool, args)?;
            assert_eq!(pending["status"], "pending");
            assert_eq!(pending["base_version_id"], 1);
            assert_eq!(pending["review_location"], "Document → Changes");
        }
        let doc = run("read_artifact", json!({}))?;
        assert_eq!(
            doc["fields"],
            json!({"title":"Delivery","body":"Retry once."})
        );
        assert_eq!(doc["pending"].as_array().unwrap().len(), 3);
        assert!(doc["initial_proposal_id"].is_null());
        assert_eq!(
            crate::review_queue::list(&db)?["changes"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        Ok(())
    }

    #[test]
    fn a_turn_patches_its_pinned_document_after_the_chat_switches() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        session_store::ensure_schema(&db)?;
        for (id, title) in [("spec", "Shared Spec"), ("rollout", "Rollout Plan")] {
            store::create_document_in(
                &mut db,
                id,
                "/repo",
                "codex",
                "create",
                title,
                "Original prose.",
            )?;
        }
        session_store::set_active_doc(&db, "chat", "spec")?;
        db.execute(
            "INSERT INTO turn_runs VALUES (?, ?, ?, '{}', 0)",
            ("turn", "chat", json!({"documentId":"spec"}).to_string()),
        )?;
        session_store::set_active_doc(&db, "chat", "rollout")?;

        let turn = Some(("chat", "turn"));
        let read = super::call(&mut db, "codex", &json!({"name":"read_artifact"}), turn)?;
        assert_eq!(read["fields"]["title"], "Shared Spec");
        let patch = json!({"name":"patch_document","arguments":{
            "base_version_id":1,"operation_id":"turn-patch",
            "patches":[{"kind":"anchor","find":"Original prose.","replace":"Revised prose."}]
        }});
        let staged = super::call(&mut db, "codex", &patch, turn)?;
        assert_eq!(staged["status"], "pending");
        assert_eq!(super::call(&mut db, "codex", &patch, turn)?, staged);
        assert_eq!(
            store::snapshot_doc(&db, "rollout", false)?["pending"],
            json!([])
        );
        let version = store::apply_in(
            &mut db,
            "spec",
            1,
            &[staged["proposal_id"].as_i64().unwrap()],
        )?;
        assert_eq!(
            store::committed_version_in(&db, "spec", version)?["fields"]["body"],
            "Revised prose."
        );
        assert_eq!(
            session_store::active_doc_id(&db, "chat")?.as_deref(),
            Some("rollout")
        );
        Ok(())
    }

    #[test]
    fn explicit_targets_are_bound_and_committed_source_is_patchable() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        session_store::ensure_schema(&db)?;
        db.execute("INSERT INTO bindings VALUES ('chat', '/repo')", [])?;
        for (id, repo, title) in [
            ("observer", "/repo", "Counters"),
            ("target", "/repo", "Queue"),
            ("elsewhere", "/private", "Private notes"),
        ] {
            store::create_document_in(
                &mut db, id, repo, "codex", "create", title,
                "Dispatch\r\n========\r\n\r\n## Admission\r\nCheck queue size.\r\n\r\n```text\r\n# ignored\r\n```\r\n\r\n# Completion\r\nRelease one slot.",
            )?;
        }
        const TURN: Option<(&str, &str)> = Some(("chat", "turn"));
        db.execute(
            "INSERT INTO turn_runs VALUES ('turn', 'chat', ?, '{}', 0)",
            [json!({"folder":"/repo","documentId":"observer"}).to_string()],
        )?;
        session_store::set_active_doc(&db, "chat", "observer")?;
        let list = super::call(&mut db, "codex", &json!({"name":"list_documents"}), TURN)?;
        assert_eq!(list["pinned_doc_id"], "observer");
        let mut ids: Vec<_> = list["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|doc| doc["doc_id"].as_str().unwrap())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, ["observer", "target"]);
        assert_eq!(
            list["documents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|doc| doc["doc_id"] == "target")
                .unwrap()["title"],
            "Queue"
        );

        let mut patch = json!({"name":"patch_document","arguments":{
            "operation_id":"targeted",
            "patches":[{"kind":"line_range","start_line":5,"content":"Check the active count."}]
        }});
        for id in ["elsewhere", "unknown"] {
            patch["arguments"]["doc_id"] = json!(id);
            let read = json!({"name":"read_artifact","arguments":{"doc_id":id}});
            for request in [&read, &patch] {
                let err = super::call(&mut db, "codex", request, TURN).unwrap_err();
                assert_eq!(
                    err.to_string(),
                    "Document is unavailable in the bound workspace."
                );
            }
        }
        assert!(resolve_document(&db, &json!({"doc_id":null}), TURN).is_err());
        assert!(resolve_document(&db, &json!({"doc_id":"target"}), None).is_err());

        let request = json!({"name":"read_artifact","arguments":{"doc_id":"target"}});
        let read = super::call(&mut db, "codex", &request, TURN)?;
        assert!(read["fields"]["body"]
            .as_str()
            .unwrap()
            .contains("Check queue size."));
        assert_eq!(read["source"]["base_version_id"], read["version"]);
        assert_eq!(
            read["source"]["base_proposal_id"],
            read["initial_proposal_id"]
        );
        assert!(read["initial_proposal_id"].is_null());
        assert_eq!(read["pending"], json!([]));
        assert_eq!(read["source"]["line_count"], 12);
        assert_eq!(
            read["source"]["outline"],
            json!([
                {"level":1,"title":"Dispatch","path":["Dispatch"],"start_line":1,"end_line":10},
                {"level":2,"title":"Admission","path":["Dispatch","Admission"],"start_line":4,"end_line":10},
                {"level":1,"title":"Completion","path":["Completion"],"start_line":11,"end_line":12}
            ])
        );
        assert_eq!(
            read["source"]["lines"][4],
            json!({"line":5,"text":"Check queue size."})
        );

        patch["arguments"]["doc_id"] = json!("target");
        patch["arguments"]["base_version_id"] = read["source"]["base_version_id"].clone();
        patch["arguments"]["base_proposal_id"] = read["source"]["base_proposal_id"].clone();
        let staged = super::call(&mut db, "codex", &patch, TURN)?;
        assert_eq!(staged["doc_id"], "target");
        let version = store::apply_in(
            &mut db,
            "target",
            read["version"].as_i64().unwrap(),
            &[staged["proposal_id"].as_i64().unwrap()],
        )?;
        assert!(
            store::committed_version_in(&db, "target", version)?["fields"]["body"]
                .as_str()
                .unwrap()
                .contains("## Admission\r\nCheck the active count.\r\n")
        );
        patch["arguments"]["operation_id"] = json!("stale");
        let stale = super::call(&mut db, "codex", &patch, TURN)?;
        assert_eq!(stale["base_version_id"], 1);
        store::dismiss_in(&db, "target", stale["proposal_id"].as_i64().unwrap())?;
        assert_eq!(
            store::snapshot_doc(&db, "target", false)?["pending"],
            json!([])
        );
        assert_eq!(
            store::snapshot_doc(&db, "observer", false)?["pending"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            session_store::active_doc_id(&db, "chat")?.as_deref(),
            Some("observer")
        );
        assert_eq!(
            session_store::turn_doc_id(&db, "chat", "turn")?.as_deref(),
            Some("observer")
        );
        let committed = super::call(&mut db, "codex", &request, TURN)?;
        assert!(committed["source"]["base_proposal_id"].is_null());
        assert_eq!(committed["source"]["base_version_id"], version);
        Ok(())
    }

    #[test]
    fn design_retries_reuse_one_document_across_turns() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        session_store::ensure_schema(&db)?;
        let mut create = |run: &str, request: &str, body: &str| {
            let intent = json!({"submission":{"userItem":{"designRequestId":request}}});
            db.execute(
                "INSERT INTO turn_runs VALUES (?, 'chat', ?, '{}', 0)",
                (run, intent.to_string()),
            )?;
            super::call(
                &mut db,
                "codex",
                &json!({"name":"create_document","arguments":{
                    "operation_id":run,"title":"Delivery","markdown":body
                }}),
                Some(("chat", run)),
            )
        };
        let first = create("first", "request", "Retry once.")?;
        assert_eq!(create("retry", "request", "Retry once.")?, first);
        assert!(create("conflict", "request", "Retry twice.").is_err());
        let separate = create("next", "another", "Retry once.")?;
        assert_ne!(separate["doc_id"], first["doc_id"]);
        assert_eq!(session_store::session_doc_ids(&db, "chat")?.len(), 2);
        Ok(())
    }

    #[test]
    fn failed_turn_attachment_rolls_back_document_creation_before_retry() -> Result<()> {
        let requests = [
            json!({"name":"create_document","arguments":{
                "operation_id":"retry","title":"Delivery policy","markdown":"Retry once."
            }}),
            json!({"name":"suggest_changes","arguments":{
                "artifact_id":legacy_artifact::ID,"operation_id":"retry","base_version_id":null,
                "edits":[{"target":"body","value":"Retry once."}]
            }}),
        ];
        for request in requests {
            let mut db = store::open(Path::new(":memory:"))?;
            session_store::ensure_schema(&db)?;
            db.execute(
                "INSERT INTO turn_runs VALUES ('turn','chat','{}','{}',0)",
                [],
            )?;
            db.execute_batch(
                "CREATE TRIGGER fail_attach BEFORE INSERT ON session_documents
                 BEGIN SELECT RAISE(ABORT, 'forced attach failure'); END;",
            )?;
            let turn = Some(("chat", "turn"));
            let failure = super::call(&mut db, "codex", &request, turn).unwrap_err();
            assert!(
                failure.to_string().contains("forced attach failure"),
                "{failure}"
            );
            let counts = |db: &rusqlite::Connection| -> rusqlite::Result<(i64, i64)> {
                db.query_row(
                    "SELECT (SELECT count(*) FROM documents), (SELECT count(*) FROM doc_proposals)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            };
            assert_eq!(counts(&db)?, (0, 0));
            db.execute_batch("DROP TRIGGER fail_attach;")?;
            let receipt = super::call(&mut db, "codex", &request, turn)?;
            if request["name"] == "create_document" {
                assert_eq!(receipt["status"], "committed");
                let mut conflict = request.clone();
                for field in ["title", "markdown"] {
                    conflict["arguments"][field] = json!("Other text");
                    assert!(super::call(&mut db, "codex", &conflict, turn)
                        .unwrap_err()
                        .to_string()
                        .contains("Operation ID already used"));
                    conflict = request.clone();
                }
            } else {
                assert_eq!(receipt["status"], "pending");
            }
            assert_eq!(super::call(&mut db, "codex", &request, turn)?, receipt);
            assert_eq!(counts(&db)?, (1, 1));
            assert_eq!(
                session_store::turn_doc_id(&db, "chat", "turn")?.as_deref(),
                receipt["doc_id"].as_str()
            );
        }
        Ok(())
    }

    #[test]
    fn preview_discovery_is_scoped_to_a_workspace_and_shares_the_diagram_schema() -> Result<()> {
        let names = |list: &Value| {
            list.as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["name"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert!(!names(&tools(false, false)).iter().any(|name| matches!(
            name.as_str(),
            "list_documents" | "preview_diagram" | "capture_code_evidence" | "check_citations"
        )));
        assert!(!names(&tools(true, false)).iter().any(|name| matches!(
            name.as_str(),
            "list_documents" | "capture_code_evidence" | "check_citations"
        )));
        let listed = tools(true, true);
        assert_eq!(
            names(&listed),
            [
                "create_document",
                "read_artifact",
                "patch_document",
                "suggest_changes",
                "suggest_diagram",
                "preview_chat_visual",
                "publish_chat_visual",
                "list_comments",
                "reply_to_comment",
                "list_documents",
                "check_citations",
                "capture_code_evidence",
                "inspect_code_evidence",
                "preview_diagram"
            ]
        );
        let locate = |name| {
            listed
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap()
        };
        assert_eq!(
            locate("preview_diagram")["inputSchema"]["properties"]["diagram"],
            locate("suggest_diagram")["inputSchema"]["properties"]["diagram"],
        );
        let properties = &locate("preview_diagram")["inputSchema"]["properties"];
        let flow = &properties["diagram"]["oneOf"][0]["properties"];
        assert_eq!(flow["type"]["const"], "flow");
        let operations = &properties["operations"]["properties"]["edits"]["items"]["oneOf"];
        let kinds = json!(["service", "database", "queue", "external", "decision", "terminal"]);
        let styles = json!(["solid", "dashed", "bidirectional"]);
        assert_eq!(flow["nodes"]["items"]["properties"]["kind"]["enum"], kinds);
        assert_eq!(
            flow["edges"]["items"]["properties"]["style"]["enum"],
            styles
        );
        assert_eq!(operations[0]["properties"]["kind"]["enum"], kinds);
        assert_eq!(operations[1]["properties"]["style"]["enum"], styles);
        let layout = &flow["layout"];
        assert_eq!(layout["type"], "object");
        assert_eq!(layout["properties"]["main_path"]["uniqueItems"], true);
        assert_eq!(layout["properties"]["return_edges"]["uniqueItems"], true);
        let mut db = store::open(Path::new(":memory:"))?;
        let request = json!({"name":"preview_diagram","arguments":{}});
        assert!(tool_result(&mut db, "codex", &request, None, None)
            .unwrap_err()
            .to_string()
            .contains("active Repo Workspace chat"));
        assert!(tool_result(&mut db, "codex", &request, Some(("chat", "turn")), None).is_err());
        assert!(store::snapshot(&db)?.is_null());
        Ok(())
    }

    #[test]
    fn capture_code_evidence_tool_verifies_folder_identity_and_paths() -> Result<()> {
        use std::{
            fs,
            process::Command,
            time::{SystemTime, UNIX_EPOCH},
        };
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let root = std::env::temp_dir().join(format!(
            "workspace-mcp-capture-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&root)?;
        let root = root.canonicalize()?;
        let result = (|| -> Result<()> {
            let repo = root.join("repo");
            fs::create_dir_all(repo.join("src"))?;
            fs::write(
                repo.join("src/worker.js"),
                "const MAX = 3;\nexport function runJob() {\n  return MAX;\n}\n",
            )?;
            fs::write(root.join("outside.txt"), "secret\n")?;
            #[cfg(unix)]
            std::os::unix::fs::symlink(root.join("outside.txt"), repo.join("link.js"))?;
            for args in [
                &["init", "--quiet"][..],
                &["config", "user.name", "Test"],
                &["config", "user.email", "test@example.invalid"],
                &["add", "src/worker.js"],
                &["commit", "--quiet", "-m", "Add worker"],
            ] {
                let status = Command::new("git")
                    .args([
                        "-c",
                        "commit.gpgsign=false",
                        "-c",
                        "core.hooksPath=/dev/null",
                    ])
                    .args(args)
                    .current_dir(&repo)
                    .status()?;
                ensure!(status.success(), "git {args:?} failed");
            }
            let identity = crate::workspace::folder_identity(&repo)?;
            let guard = FolderGuard::Verified {
                folder: &repo,
                identity: &identity,
            };
            let mut db = store::open(Path::new(":memory:"))?;

            // Missing session or folder is rejected.
            let capture_req = json!({"name":"capture_code_evidence","arguments":{
                "path":"src/worker.js","start_line":2,"end_line":4,"symbol":"runJob"
            }});
            assert!(tool_result(&mut db, "codex", &capture_req, None, Some(&guard)).is_err());
            assert!(
                tool_result(&mut db, "codex", &capture_req, Some(("chat", "turn")), None).is_err()
            );

            // Valid committed capture succeeds and is inspectable by ID.
            let response = tool_result(
                &mut db,
                "codex",
                &capture_req,
                Some(("chat", "turn")),
                Some(&guard),
            )?;
            let captured: Value =
                serde_json::from_str(response["content"][0]["text"].as_str().unwrap())?;
            assert_eq!(captured["provenance"], "verified_at_capture");
            assert_eq!(captured["symbol"], "runJob");
            assert_eq!(captured["summary"], Value::Null);
            assert_eq!(captured["startLine"], 2);
            assert_eq!(captured["endLine"], 4);

            // Capture with semantic summary embeds it in citation and inspection payloads.
            let summary_req = json!({"name":"capture_code_evidence","arguments":{
                "path":"src/worker.js","start_line":2,"end_line":4,"symbol":"runJob","summary":"Job runner entry"
            }});
            let summary_resp = tool_result(
                &mut db,
                "codex",
                &summary_req,
                Some(("chat", "turn")),
                Some(&guard),
            )?;
            let summarized: Value =
                serde_json::from_str(summary_resp["content"][0]["text"].as_str().unwrap())?;
            assert_eq!(summarized["summary"], "Job runner entry");
            assert!(summarized["citation"]
                .as_str()
                .unwrap()
                .contains("Verified current behavior · Job runner entry · src/worker.js:2–4"));
            let id = captured["id"].as_str().unwrap();
            let inspected = tool_result(
                &mut db,
                "codex",
                &json!({"name":"inspect_code_evidence","arguments":{"id":id}}),
                Some(("chat", "turn")),
                Some(&guard),
            )?;
            let inspected: Value =
                serde_json::from_str(inspected["content"][0]["text"].as_str().unwrap())?;
            assert_eq!(inspected["citation"], captured["citation"]);

            // Traversal and symlinks are rejected.
            let escape_req =
                json!({"name":"capture_code_evidence","arguments":{"path":"../outside.txt"}});
            assert!(tool_result(
                &mut db,
                "codex",
                &escape_req,
                Some(("chat", "turn")),
                Some(&guard),
            )
            .is_err());
            #[cfg(unix)]
            {
                let link_req =
                    json!({"name":"capture_code_evidence","arguments":{"path":"link.js"}});
                assert!(tool_result(
                    &mut db,
                    "codex",
                    &link_req,
                    Some(("chat", "turn")),
                    Some(&guard),
                )
                .is_err());
            }

            // Moving/replacing the bound folder invalidates folder identity.
            let moved = root.join("moved");
            fs::rename(&repo, &moved)?;
            #[cfg(unix)]
            std::os::unix::fs::symlink(&moved, &repo)?;
            assert!(tool_result(
                &mut db,
                "codex",
                &capture_req,
                Some(("chat", "turn")),
                Some(&guard),
            )
            .unwrap_err()
            .to_string()
            .contains("unavailable or has changed"));
            Ok(())
        })();
        let _ = fs::remove_dir_all(&root);
        result
    }

    #[test]
    fn preview_diagram_edit_commits_the_revised_draft_and_retires_its_ancestors() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let body = concat!(
            "A durable queue.\n\n```workspace-diagram\n",
            r#"{"id":"delivery","nodes":[{"id":"a","label":"Router"},{"id":"b","label":"Worker"}],"edges":[{"id":"first","from":"a","to":"b","label":"Send"},{"id":"second","from":"a","to":"b","label":"Send"}]}"#,
            "\n```\n\nLog outcomes."
        );
        let original = store::create_legacy_document_draft(
            &mut db,
            store::DEFAULT_DOC,
            "codex",
            "create",
            "Delivery",
            body,
        )?["proposal_id"]
            .as_i64()
            .unwrap();
        let mut change = json!({"name":"suggest_diagram_label","arguments":{
            "base_version_id":1,"base_proposal_id":original,"operation_id":"rename","diagram_id":"delivery","element_kind":"edge",
            "element_id":"second","label":"Retry","comment_replies":[{"comment_id":"older-comment","reply":"Staged a retry label."}]
        }});
        let first = call(&mut db, "codex", &change)?;
        assert_eq!(call(&mut db, "codex", &change)?, first);
        let first = first["proposal_id"].as_i64().unwrap();
        let alternative = store::propose(
            &mut db,
            "You",
            "competing",
            1,
            vec![store::Edit {
                target: "body".into(),
                value: json!("A competing edit."),
            }],
        )?;
        change["arguments"]["base_proposal_id"] = json!(first);
        change["arguments"]["operation_id"] = json!("rename-again");
        change["arguments"]["label"] = json!("Retry after timeout");
        change["arguments"]["comment_replies"] =
            json!([{"comment_id":"new-comment","reply":"Clarified the retry trigger."}]);
        let revised = call(&mut db, "codex", &change)?["proposal_id"]
            .as_i64()
            .unwrap();
        let latest = crate::review_queue::list(&db)?;
        let edited = latest["changes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["proposal"] == revised && row["target"] == "body")
            .unwrap();
        assert_eq!(edited["draft_parent"], first);
        assert_eq!(edited["draft_diff"].as_array().unwrap().len(), 1);
        assert!(edited["draft_diff"][0]["before"]
            .as_str()
            .unwrap()
            .contains("\"label\":\"Retry\""));
        assert!(!edited["draft_diff"][0]["after"]
            .as_str()
            .unwrap()
            .contains("A durable queue."));
        let picks = serde_json::from_value(
            json!([{"proposal":revised,"index":0},{"proposal":revised,"index":1}]),
        )?;
        assert_eq!(
            crate::review_queue::commit(&mut db, 1, "first-save", picks)?,
            2
        );
        let state = store::snapshot(&db)?;
        let body = state["fields"]["body"].as_str().unwrap();
        assert!(body.contains("\"label\":\"Retry after timeout\""));
        assert!(body.contains("\"label\":\"Send\""));
        assert!(body.starts_with("A durable queue.") && body.ends_with("Log outcomes."));
        assert_eq!(state["fields"]["title"], "Delivery");
        assert_eq!(state["pending"].as_array().unwrap().len(), 1);
        assert_eq!(state["pending"][0]["id"], alternative["proposal_id"]);
        assert_eq!(state["addressed_comments"][0]["comment_id"], "new-comment");
        assert_eq!(state["addressed_comments"].as_array().unwrap().len(), 1);
        assert_eq!(call(&mut db, "codex", &change)?["status"], "applied");
        change["arguments"]["operation_id"] = json!("stale");
        assert!(call(&mut db, "codex", &change)
            .unwrap_err()
            .to_string()
            .contains("draft changed"));
        assert_eq!(store::committed_versions(&db)?, vec![2]);
        Ok(())
    }

    #[test]
    fn suggest_and_preview_diagram_accept_the_same_flow_extensions() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        store::create_document(&mut db, "codex", "create", "Flow", "Intro")?;
        let graph = json!({
            "id":"delivery","type":"flow",
            "nodes":[{"id":"a","label":"Start","kind":"terminal"},{"id":"b","label":"Valid?","kind":"decision"}],
            "edges":[{"id":"send","from":"a","to":"b","style":"dashed"},
                {"id":"sync","from":"b","to":"a","style":"bidirectional"}]
        });
        let suggestion = |diagram: &Value| {
            json!({"name":"suggest_diagram","arguments":{
                "base_version_id":1,"operation_id":"flow-extensions","diagram":diagram
            }})
        };
        preview_request(&db, None, json!({"diagram":graph}))?;
        call(&mut db, "codex", &suggestion(&graph))?;
        let snapshot = store::snapshot(&db)?;
        let body = snapshot["pending"][0]["edits"][0]["value"]
            .as_str()
            .unwrap();
        let proposed: Value =
            serde_json::from_str(body.lines().find(|line| line.starts_with('{')).unwrap())?;
        assert!(proposed.get("type").is_none());
        assert_eq!(proposed["nodes"], graph["nodes"]);
        assert_eq!(proposed["edges"], graph["edges"]);
        for (field, value, error_text) in [
            ("/type", json!("unknown"), "Supported types: flow"),
            ("/nodes/1/kind", json!("unknown"), "unknown variant"),
            ("/edges/0/style", json!(null), "invalid type"),
            ("/edges/1/style", json!("unknown"), "unknown variant"),
        ] {
            let mut invalid = graph.clone();
            *invalid.pointer_mut(field).unwrap() = value;
            let error = preview_request(&db, None, json!({"diagram":invalid}))
                .err()
                .unwrap();
            assert!(error.to_string().contains(error_text), "{error}");
            let mut request = suggestion(&invalid);
            request["arguments"]["operation_id"] = json!(field);
            let error = call(&mut db, "codex", &request).unwrap_err();
            assert!(error.to_string().contains(error_text), "{error}");
        }
        Ok(())
    }

    #[test]
    fn sequence_and_state_share_tool_validation_and_stage_typed_diagrams() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        store::create_document(&mut db, "codex", "create", "Diagrams", "Intro")?;
        let listed = tools(true, true);
        let preview = listed
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "preview_diagram")
            .unwrap();
        let schemas = preview["inputSchema"]["properties"]["diagram"]["oneOf"]
            .as_array()
            .unwrap();
        for (graph, invalid_path, error) in [
            (
                json!({
                    "type":"sequence","id":"delivery","participants":[{"id":"a","label":"Service"}],
                    "messages":[{"id":"loop","from":"a","to":"a","label":"Inspect receipt"}]
                }),
                "/messages/0/from",
                "Unknown endpoint",
            ),
            (
                json!({
                    "type":"state","id":"delivery","states":[{"id":"a","label":"Ready"}],
                    "transitions":[{"id":"loop","from":"a","to":"a"}]
                }),
                "/transitions/0/from",
                "Unknown endpoint",
            ),
        ] {
            let kind = graph["type"].as_str().unwrap();
            let schema = schemas
                .iter()
                .find(|schema| schema["properties"]["type"]["const"] == kind)
                .unwrap();
            assert!(schema["required"]
                .as_array()
                .unwrap()
                .contains(&json!("type")));
            assert_eq!(schema["additionalProperties"], false);
            let version = store::snapshot(&db)?["version"].as_i64().unwrap();
            let request = |value: &Value, op: String| {
                json!({
                    "name":"suggest_diagram","arguments":{"base_version_id":version,"operation_id":op,"diagram":value}
                })
            };
            let mut invalid = graph.clone();
            *invalid.pointer_mut(invalid_path).unwrap() = json!("missing");
            let request_for_preview = preview_request(&db, None, json!({"diagram":invalid}))?;
            let preview_error = diagram_preview::render(
                &db,
                "chat",
                None,
                request_for_preview,
                Path::new("."),
                "run",
            )
            .err()
            .unwrap();
            assert!(preview_error.to_string().contains(error));
            let suggest_error = call(
                &mut db,
                "codex",
                &request(&invalid, format!("{kind}-invalid")),
            )
            .unwrap_err();
            assert!(suggest_error.to_string().contains(error));
            preview_request(&db, None, json!({"diagram":graph}))?;
            let receipt = call(&mut db, "codex", &request(&graph, kind.to_owned()))?;
            store::apply(
                &mut db,
                version,
                &[receipt["proposal_id"].as_i64().unwrap()],
            )?;
            let snapshot = store::snapshot(&db)?;
            let proposed: Value = serde_json::from_str(
                snapshot["fields"]["body"]
                    .as_str()
                    .unwrap()
                    .lines()
                    .find(|line| line.starts_with('{'))
                    .unwrap(),
            )?;
            assert_eq!(proposed, graph);
        }
        Ok(())
    }

    #[test]
    fn timeline_and_chart_suggestions_keep_the_discriminator_and_validate_components() -> Result<()>
    {
        let mut db = store::open(Path::new(":memory:"))?;
        store::create_document(&mut db, "codex", "create", "Rollout", "Intro")?;
        let available = tools(true, false);
        let definitions = available.as_array().unwrap();
        let schema = |name| {
            &definitions
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap()["inputSchema"]["properties"]["diagram"]
        };
        assert_eq!(schema("preview_diagram"), schema("suggest_diagram"));
        let serialized_schema = serde_json::to_string(schema("suggest_diagram"))?;
        assert!(!serialized_schema.contains("\"if\""));
        assert!(!serialized_schema.contains("\"else\""));
        for (diagram, field, invalid_value, error) in [
            (
                json!({"type":"gantt","id":"rollout","sections":[{"id":"release","label":"Release"}],
                "tasks":[{"id":"canary","section":"release","label":"Canary","start":0,"duration":1}]}),
                "/tasks/0/duration",
                json!(0),
                "positive duration",
            ),
            (
                json!({"type":"chart","id":"latency","chart_kind":"line","categories":["Canary"],
                "series":[{"id":"search","label":"Search","values":[125]}]}),
                "/series/0/values",
                json!([]),
                "one finite value per category",
            ),
        ] {
            let kind = diagram["type"].as_str().unwrap();
            let type_schema = schema("suggest_diagram")["oneOf"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["properties"]["type"]["const"] == kind)
                .unwrap();
            assert_eq!(type_schema["additionalProperties"], false);
            assert!(type_schema["required"]
                .as_array()
                .unwrap()
                .contains(&json!("type")));
            preview_request(&db, None, json!({"diagram":diagram}))?;
            let suggestion = |graph: &Value, op: &str| {
                json!({"name":"suggest_diagram","arguments":{
                    "base_version_id":1,"operation_id":op,"diagram":graph
                }})
            };
            let result = call(&mut db, "codex", &suggestion(&diagram, kind))?;
            let snapshot = store::snapshot(&db)?;
            let pending = snapshot["pending"]
                .as_array()
                .unwrap()
                .iter()
                .find(|pending| pending["id"] == result["proposal_id"])
                .unwrap();
            let body = pending["edits"][0]["value"].as_str().unwrap();
            let saved: Value =
                serde_json::from_str(body.lines().find(|line| line.starts_with('{')).unwrap())?;
            assert_eq!(saved["type"], kind);
            assert_eq!(saved["id"], diagram["id"]);
            let mut invalid = diagram;
            *invalid.pointer_mut(field).unwrap() = invalid_value;
            let err = call(&mut db, "codex", &suggestion(&invalid, field)).unwrap_err();
            assert!(err.to_string().contains(error), "{err}");
            invalid["extra"] = json!(true);
            assert!(preview_request(&db, None, json!({"diagram":invalid})).is_err());
        }
        Ok(())
    }

    #[test]
    fn flow_label_edits_preview_and_stage_the_same_single_change() -> Result<()> {
        let listed = tools(true, true);
        let schema = |name| {
            &listed
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap()["inputSchema"]
        };
        let preview = schema("preview_diagram");
        let suggest = schema("suggest_diagram");
        assert_eq!(
            preview["properties"]["label_edit"],
            suggest["properties"]["label_edit"]
        );
        assert_eq!(
            preview["properties"]["label_edit"]["required"],
            json!(["diagram_id", "element_kind", "element_id", "label"])
        );
        assert!(preview["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .any(|variant| variant["required"] == json!(["label_edit", "base_version_id"])));
        let graph = json!({
            "id":"delivery","type":"flow","nodes":[
                {"id":"caller","label":"Caller","kind":"external"},
                {"id":"api","label":"API","position":[-40,100]},
                {"id":"queue","label":"Queue","kind":"queue"}
            ],
            "edges":[
                {"id":"request","from":"caller","to":"api","label":"POST","style":"solid"},
                {"id":"reply","from":"api","to":"caller","label":"Result","style":"dashed"},
                {"id":"other","from":"api","to":"queue","label":"Result"}
            ],
            "groups":[{"id":"cluster","label":"Cluster","nodes":["api","queue"]}],
            "layout":{"main_path":["request","other"],"return_edges":["reply"]}
        });
        let before = format!("Intro.\r\n\r\n```workspace-diagram\r\n{graph}\r\n```  \r\n\r\nEnd.");
        for (kind, id, name) in [
            ("node", "api", "Delivery API"),
            ("edge", "reply", "202 Accepted"),
        ] {
            let mut db = store::open(Path::new(":memory:"))?;
            store::create_document(&mut db, "codex", "create", "Delivery", &before)?;
            let mut expected = graph.clone();
            expected[format!("{kind}s")][1]["label"] = json!(name);
            let mut args = json!({"base_version_id":1,"label_edit":{
                "diagram_id":"delivery","element_kind":kind,"element_id":id,"label":name
            }});
            let original = store::snapshot(&db)?;
            preview_request(&db, Some(store::DEFAULT_DOC), args.clone())?;
            assert_eq!(
                label_candidate(&before, &args["label_edit"], false)?.payload,
                expected.to_string()
            );
            assert_eq!(store::snapshot(&db)?, original);
            args["operation_id"] = json!("rename");
            let mut request = json!({"name":"suggest_diagram","arguments":args});
            let staged = call(&mut db, "codex", &request)?;
            assert_eq!(call(&mut db, "codex", &request)?, staged);
            let queue = crate::review_queue::list(&db)?;
            assert_eq!(queue["changes"].as_array().unwrap().len(), 1);
            assert_eq!(
                queue["changes"][0]["label_target"],
                json!({"diagram_id":"delivery","kind":kind,"element_id":id})
            );
            let picks =
                serde_json::from_value(json!([{"proposal":staged["proposal_id"],"index":0}]))?;
            crate::review_queue::commit(&mut db, 1, "commit", picks)?;
            assert_eq!(
                store::snapshot(&db)?["fields"]["body"],
                before.replace(&graph.to_string(), &expected.to_string())
            );
            assert_eq!(call(&mut db, "codex", &request)?["status"], "applied");
            request["arguments"]["label_edit"]["label"] = json!("Conflicting rename");
            assert!(call(&mut db, "codex", &request)
                .unwrap_err()
                .to_string()
                .contains("Operation ID already used"));
            request["arguments"]["operation_id"] = json!("stale");
            assert!(call(&mut db, "codex", &request)
                .unwrap_err()
                .to_string()
                .contains("version changed"));
            assert!(preview_request(&db, Some(store::DEFAULT_DOC), args)
                .err()
                .unwrap()
                .to_string()
                .contains("version changed"));
            assert_eq!(store::snapshot(&db)?["pending"], json!([]));
        }
        Ok(())
    }

    #[test]
    fn concurrent_rename_requires_a_review_decision() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let graph = json!({"id":"delivery","nodes":[{"id":"api","label":"API"}],"edges":[]});
        let before = format!("```workspace-diagram\n{graph}\n```");
        store::create_document(&mut db, "codex", "create", "Delivery", &before)?;
        let staged = call(
            &mut db,
            "codex",
            &json!({"name":"suggest_diagram","arguments":{
                "base_version_id":1,"operation_id":"rename","label_edit":{
                    "diagram_id":"delivery","element_kind":"node","element_id":"api","label":"Delivery API"
                }
            }}),
        )?;
        let concurrent = before.replace("API", "Gateway");
        let human = store::propose(
            &mut db,
            "You",
            "concurrent",
            1,
            vec![store::Edit {
                target: "body".into(),
                value: json!(concurrent),
            }],
        )?;
        store::apply(&mut db, 1, &[human["proposal_id"].as_i64().unwrap()])?;
        let queue = crate::review_queue::list(&db)?;
        assert_eq!(queue["changes"][0]["status"], "replace");
        let picks = serde_json::from_value(json!([{"proposal":staged["proposal_id"],"index":0}]))?;
        assert!(crate::review_queue::commit(&mut db, 2, "commit", picks).is_err());
        assert_eq!(store::snapshot(&db)?["fields"]["body"], concurrent);
        Ok(())
    }

    #[test]
    fn invalid_diagram_label_arguments_are_actionable_and_atomic() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let graph = json!({"id":"delivery","nodes":[{"id":"api","label":"API"}],"edges":[]});
        let before = format!("```workspace-diagram\n{graph}\n```");
        store::create_document(&mut db, "codex", "create", "Delivery", &before)?;
        let valid = json!({"base_version_id":1,"label_edit":{
            "diagram_id":"delivery","element_kind":"node","element_id":"api","label":"Delivery API"
        }});
        let mut reject = |mut args: Value, expected: &str| -> Result<()> {
            let preview = preview_request(&db, Some(store::DEFAULT_DOC), args.clone())
                .err()
                .unwrap();
            args["operation_id"] = json!("invalid");
            let stage = call(
                &mut db,
                "codex",
                &json!({"name":"suggest_diagram","arguments":args}),
            )
            .unwrap_err();
            assert_eq!(preview.to_string(), stage.to_string());
            assert!(stage.to_string().contains(expected), "{stage}");
            Ok(())
        };
        for field in [
            "base_version_id",
            "label_edit",
            "diagram_id",
            "element_kind",
            "element_id",
            "label",
        ] {
            for missing in [true, false] {
                let mut args = valid.clone();
                let parent = if valid.get(field).is_none() {
                    &mut args["label_edit"]
                } else {
                    &mut args
                };
                if missing {
                    parent.as_object_mut().unwrap().remove(field);
                } else {
                    parent[field] = Value::Null;
                }
                reject(args, field)?;
            }
        }
        for (field, value) in [
            ("element_kind", "arrow"),
            ("element_id", "missing"),
            ("diagram_id", "missing"),
            ("label", ""),
        ] {
            let mut args = valid.clone();
            args["label_edit"][field] = json!(value);
            reject(args, field)?;
        }
        let invalid = json!({"base_version_id":1,"operations":{"diagram_id":"delivery","edits":[
            {"op":"add_node","id":"temp","label":"Temporary"},{"op":"update_edge","id":"reply","label":"Response"}
        ]}});
        reject(invalid.clone(), "update_edge")?;
        reject(invalid, "label_edit")?;
        let mut null = valid.clone();
        null["operation_id"] = Value::Null;
        for args in [valid, null] {
            assert!(call(
                &mut db,
                "codex",
                &json!({"name":"suggest_diagram","arguments":args})
            )
            .unwrap_err()
            .to_string()
            .contains("operation_id"));
        }
        assert_eq!(store::snapshot(&db)?["pending"], json!([]));
        assert_eq!(store::snapshot(&db)?["fields"]["body"], before);
        Ok(())
    }

    #[test]
    fn diagram_operations_stage_atomically_and_retry_against_the_original_version() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let graph = json!({
            "id":"delivery","title":"Delivery","nodes":[
                {"id":"a","label":"Router","kind":"service","position":[-40,100]},
                {"id":"b","label":"Worker"}
            ],
            "edges":[{"id":"send","from":"a","to":"b","label":"Send"}],
            "groups":[{"id":"cluster","label":"Cluster","nodes":["b"]}],
            "layout":{"main_path":["send"]}
        });
        let before = format!(
            "Intro.\r\n\r\n```workspace-diagram\r\n{graph}\r\n```  \r\n\r\nUnchanged.\n\n```workspace-diagram\n{}\n```",
            json!({"id":"other","nodes":[{"id":"x","label":"Outside"}],"edges":[]})
        );
        store::create_document(&mut db, "codex", "create", "Delivery", &before)?;
        let operations = json!({"diagram_id":"delivery","edits":[
            {"op":"add_node","id":"c","label":"Buffer","kind":"decision","position":[-40,200]},
            {"op":"add_edge","id":"drain","from":"c","to":"b","label":"Drain","style":"dashed"},
            {"op":"reconnect_edge","id":"send","from":"a","to":"c"},
            {"op":"update_group","id":"cluster","nodes":["b","c"]}
        ]});
        let request = |base, op, edits: Value| {
            json!({"name":"suggest_diagram","arguments":{
                "base_version_id":base,"operation_id":op,"operations":edits
            }})
        };
        for (invalid, expected) in [
            (
                json!({"op":"add_node","id":"c","label":"Duplicate"}),
                "duplicate node ID",
            ),
            (
                json!({"op":"add_edge","id":"send","from":"a","to":"c"}),
                "duplicate edge ID",
            ),
            (
                json!({"op":"reconnect_edge","id":"send","from":"a","to":"missing"}),
                "unknown node",
            ),
            (
                json!({"op":"reconnect_edge","id":"missing","from":"a","to":"c"}),
                "Unknown edge missing",
            ),
            (
                json!({"op":"reconnect_edge","id":"send","from":"a","to":"a"}),
                "Main path cannot revisit",
            ),
            (
                json!({"op":"update_group","id":"cluster","nodes":["c","c"]}),
                "repeated",
            ),
            (
                json!({"op":"update_group","id":"missing","label":"No group"}),
                "Unknown group missing",
            ),
            (
                json!({"op":"update_group","id":"cluster","label":null}),
                "invalid type",
            ),
            (
                json!({"op":"add_edge","id":"extra","from":"a","to":"c","typo":true}),
                "unknown field",
            ),
        ] {
            let mut batch = operations.clone();
            batch["edits"].as_array_mut().unwrap().push(invalid);
            let error = call(&mut db, "codex", &request(1, "batch", batch)).unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
        }
        let mut wrong_graph = operations.clone();
        wrong_graph["diagram_id"] = json!("missing");
        assert!(call(&mut db, "codex", &request(1, "batch", wrong_graph)).is_err());
        assert_eq!(store::snapshot(&db)?["pending"], json!([]));
        assert_eq!(store::snapshot(&db)?["fields"]["body"], before);

        let proposal = request(1, "batch", operations.clone());
        let staged = call(&mut db, "codex", &proposal)?;
        assert_eq!(call(&mut db, "codex", &proposal)?, staged);
        let mut changed = operations.clone();
        changed["edits"][0]["label"] = json!("Different buffer");
        assert!(call(&mut db, "codex", &request(1, "batch", changed))
            .unwrap_err()
            .to_string()
            .contains("Operation ID already used"));
        let id = staged["proposal_id"].as_i64().unwrap();
        let queue = crate::review_queue::list(&db)?;
        assert_eq!(queue["changes"].as_array().unwrap().len(), 1);
        assert_eq!(queue["changes"][0]["diagram"], true);
        let picks = serde_json::from_value(json!([{"proposal":id,"index":0}]))?;
        assert_eq!(
            crate::review_queue::commit(&mut db, 1, "commit-batch", picks)?,
            2
        );
        let snapshot = store::snapshot(&db)?;
        let body = snapshot["fields"]["body"].as_str().unwrap();
        let (prefix, suffix) = before.split_once(&graph.to_string()).unwrap();
        let mut expected = graph;
        expected["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"c","label":"Buffer","kind":"decision","position":[-40,200]}));
        expected["edges"][0]["to"] = json!("c");
        expected["edges"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"drain","from":"c","to":"b","label":"Drain","style":"dashed"}));
        expected["groups"][0]["nodes"] = json!(["b", "c"]);
        let revised = body
            .strip_prefix(prefix)
            .unwrap()
            .strip_suffix(suffix)
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(revised)?, expected);
        assert_eq!(call(&mut db, "codex", &proposal)?["status"], "applied");
        assert!(
            call(&mut db, "codex", &request(1, "stale", operations.clone()))
                .unwrap_err()
                .to_string()
                .contains("document version changed")
        );
        assert!(
            call(&mut db, "codex", &request(2, "duplicate-ids", operations))
                .unwrap_err()
                .to_string()
                .contains("duplicate node ID")
        );
        assert_eq!(store::snapshot(&db)?["pending"], json!([]));
        Ok(())
    }

    #[test]
    fn er_and_class_suggestions_validate_and_replace_the_same_diagram() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/er-class.json"))?;
        let listed = tools(true, true);
        let variants = listed
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "preview_diagram")
            .unwrap()["inputSchema"]["properties"]["diagram"]["oneOf"]
            .as_array()
            .unwrap();
        let created = call(
            &mut db,
            "codex",
            &json!({"name":"create_document","arguments":{
                "title":"Billing","markdown":"Billing design.","operation_id":"create"
            }}),
        )?;
        let mut head = created["version"].as_i64().unwrap();
        for (kind, key) in [("er", "entities"), ("class", "classes")] {
            let schema = variants
                .iter()
                .find(|schema| schema["properties"]["type"]["const"] == kind)
                .unwrap();
            assert!(schema["required"]
                .as_array()
                .unwrap()
                .contains(&json!("type")));
            assert_eq!(schema["properties"][key]["maxItems"], 16);
            assert_eq!(schema["properties"]["relations"]["maxItems"], 32);
            assert_eq!(
                schema["properties"]["relations"]["items"]["additionalProperties"],
                false
            );

            let mut graph = fixture[kind].clone();
            let invalid = |graph: &Value| {
                json!({"name":"suggest_diagram","arguments":{
                    "base_version_id":head,"diagram":graph,"operation_id":"invalid"
                }})
            };
            graph["relations"][0]["to"] = json!("missing");
            assert!(call(&mut db, "codex", &invalid(&graph)).is_err());
            graph = fixture[kind].clone();
            graph.as_object_mut().unwrap().remove("type");
            assert!(call(&mut db, "codex", &invalid(&graph)).is_err());

            graph = fixture[kind].clone();
            for title in ["Original", "Revised"] {
                graph["title"] = json!(format!("{kind} {title}"));
                assert!(preview_request(&db, None, json!({"diagram":graph})).is_ok());
                let proposal = call(
                    &mut db,
                    "codex",
                    &json!({"name":"suggest_diagram","arguments":{
                        "base_version_id":head,"diagram":graph,"operation_id":format!("{kind}-{title}")
                    }}),
                )?;
                head = store::apply(&mut db, head, &[proposal["proposal_id"].as_i64().unwrap()])?;
            }
            let current = call(&mut db, "codex", &json!({"name":"read_artifact"}))?;
            let body = current["fields"]["body"].as_str().unwrap();
            assert!(body.contains("Billing design."));
            assert!(body.contains(&format!("{kind} Revised")));
            assert!(!body.contains(&format!("{kind} Original")));
            assert_eq!(body.matches(&format!("\"type\":\"{kind}\"")).count(), 1);
            let operations = json!({"name":"suggest_diagram","arguments":{
                "base_version_id":head,"operation_id":"flow-only",
                "operations":{"diagram_id":graph["id"],"edits":[{"op":"add_node","id":"new","label":"New node"}]}
            }});
            assert!(call(&mut db, "codex", &operations).is_err());
        }
        Ok(())
    }

    #[test]
    fn diagram_tools_stage_reviewable_edits_and_publish_comment_replies() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let created = call(
            &mut db,
            "codex",
            &json!({"name":"create_document","arguments":{
                "title":"Delivery","markdown":"Two dispatch paths.","operation_id":"create"
            }}),
        )?;
        assert_eq!(created["version"], 1);
        let diagram = call(
            &mut db,
            "claude",
            &json!({"name":"suggest_diagram","arguments":{
                "base_version_id":1,"operation_id":"diagram",
                "diagram":{"id":"delivery","nodes":[{"id":"a","label":"Router"},{"id":"b","label":"Worker"}],
                    "edges":[{"id":"first","from":"a","to":"b","label":"Send"},{"id":"second","from":"a","to":"b","label":"Send"}]}
            }}),
        )?;
        assert_eq!(
            store::apply(&mut db, 1, &[diagram["proposal_id"].as_i64().unwrap()])?,
            2
        );

        let label = json!({"name":"suggest_diagram","arguments":{
            "base_version_id":2,"operation_id":"rename",
            "label_edit":{"diagram_id":"delivery","element_kind":"edge","element_id":"second","label":"Retry"},
            "comment_replies":[{"comment_id":"diagram-comment","reply":"Renamed this arrow."}]
        }});
        let ambiguous = json!({"name":"suggest_diagram","arguments":{
            "base_version_id":2,"operation_id":"ambiguous", "diagram":{}, "label_edit":{}
        }});
        assert_eq!(
            call(&mut db, "codex", &ambiguous).unwrap_err().to_string(),
            "Pass exactly one of diagram, label_edit, or operations."
        );
        let receipt = call(&mut db, "codex", &label)?;
        assert_eq!(call(&mut db, "codex", &label)?, receipt);
        let proposal = receipt["proposal_id"].as_i64().unwrap();
        let queued = crate::review_queue::list(&db)?;
        let change = &queued["changes"][0];
        assert_eq!(queued["changes"].as_array().unwrap().len(), 1);
        assert_eq!(change["range"], json!([2, 5]));
        let proposed = change["after"].as_str().unwrap().lines().nth(1).unwrap();
        let proposed: Value = serde_json::from_str(proposed)?;
        assert_eq!(proposed["edges"][0]["label"], "Send");
        assert_eq!(proposed["edges"][1]["label"], "Retry");
        assert_eq!(store::snapshot(&db)?["addressed_comments"], json!([]));

        let picks = serde_json::from_value(json!([{"proposal":proposal,"index":0}]))?;
        assert_eq!(
            crate::review_queue::commit(&mut db, 2, "review-rename", picks)?,
            3
        );
        let read = call(&mut db, "codex", &json!({"name":"read_artifact"}))?;
        assert_eq!(
            read["addressed_comments"],
            json!([{
                "comment_id":"diagram-comment","version":3,"reply":"Renamed this arrow.","author":"codex",
                "author_kind":"agent","source":"proposal"
            }])
        );
        assert_eq!(call(&mut db, "codex", &label)?["status"], "applied");

        let mut missing = label;
        missing["arguments"]["label_edit"]["element_id"] = json!("unknown");
        assert!(call(&mut db, "codex", &missing)
            .unwrap_err()
            .to_string()
            .contains("Unknown edge"));
        Ok(())
    }

    #[test]
    fn patch_document_supports_multi_hunk_edits_review_queue_rebase_replies_and_retries(
    ) -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let before_create = call(
            &mut db,
            "codex",
            &json!({"name":"patch_document","arguments":{
                "base_version_id":1,"operation_id":"too-early",
                "patches":[{"kind":"anchor","find":"x","replace":"y"}]
            }}),
        )
        .unwrap_err()
        .to_string();
        assert!(before_create.contains("Create a document"));

        let initial_body = concat!(
            "# Delivery Spec\n\n",
            "Retry three times before dead-lettering.\n\n",
            "## Architecture\n\n",
            "```workspace-diagram\n",
            r#"{"id":"delivery","nodes":[{"id":"router","label":"Router"},{"id":"worker","label":"Worker"}],"edges":[{"id":"send","from":"router","to":"worker","label":"Send"}]}"#,
            "\n```\n\n",
            "### Router\n\n",
            "Dispatches messages.\n\n",
            "## Rollout\n\n",
            "### Router\n\n",
            "Start with 5% traffic.\n\n",
            "## Risks\n\n",
            "Queue growth.\n"
        );
        let created = call(
            &mut db,
            "codex",
            &json!({"name":"create_document","arguments":{
                "title":"Delivery Spec","markdown":initial_body,"operation_id":"create-spec"
            }}),
        )?;
        assert_eq!(created["version"], 1);

        let patch_req = json!({"name":"patch_document","arguments":{
            "base_version_id":1,
            "operation_id":"targeted-multi-hunk",
            "comment_replies":[{"comment_id":"rev-1","reply":"Updated retry count, rollout, and risks."}],
            "patches":[
                {"kind":"anchor","find":"Retry three times","replace":"Retry five times"},
                {"kind":"section","heading":"Rollout > Router","mode":"replace_body","content":"Start with 10% canary traffic."},
                {"kind":"section","heading":"Risks","mode":"append","content":"Alert when queue depth exceeds 1,000."},
                {"kind":"line_range","start_line":11,"end_line":11,"mode":"replace","content":"Dispatches signed messages."}
            ]
        }});
        let receipt = call(&mut db, "codex", &patch_req)?;
        assert_eq!(receipt["status"], "pending");
        assert_eq!(receipt["base_version_id"], 1);
        // Idempotent retry while pending returns the exact same receipt.
        assert_eq!(call(&mut db, "codex", &patch_req)?, receipt);

        // Reusing operation_id with different edits fails.
        let mut changed_op = patch_req.clone();
        changed_op["arguments"]["patches"] =
            json!([{"kind":"anchor","find":"Retry three times","replace":"Retry nine times"}]);
        assert!(call(&mut db, "codex", &changed_op)
            .unwrap_err()
            .to_string()
            .contains("Operation ID already used"));

        // Verify review_queue produces 4 discrete, readable hunks and keeps the diagram untouched.
        let queued = crate::review_queue::list(&db)?;
        let hunks = queued["changes"].as_array().unwrap();
        assert_eq!(hunks.len(), 4);
        assert!(hunks.iter().all(|h| h["status"] == "ready"));
        assert!(hunks[0]["after"]
            .as_str()
            .unwrap()
            .contains("Retry five times"));

        // Stage a competing non-overlapping edit from another author and commit it first.
        let other = call(
            &mut db,
            "claude",
            &json!({"name":"patch_document","arguments":{
                "base_version_id":1,
                "operation_id":"claude-intro",
                "patches":[{"kind":"line_range","start_line":1,"mode":"insert_after","content":"Status: Draft"}]
            }}),
        )?;
        let other_id = other["proposal_id"].as_i64().unwrap();
        assert_eq!(
            crate::review_queue::commit(
                &mut db,
                1,
                "commit-claude",
                serde_json::from_value(json!([{"proposal":other_id,"index":0}]))?
            )?,
            2
        );

        // All 4 hunks of the multi-hunk patch cleanly rebase onto version 2!
        let rebased = crate::review_queue::list(&db)?;
        let rebased_hunks = rebased["changes"].as_array().unwrap();
        assert_eq!(rebased_hunks.len(), 4);
        assert!(rebased_hunks.iter().all(|h| h["status"] == "ready"));

        // Selectively commit 2 hunks first, then commit the remaining 2 hunks.
        let proposal_id = receipt["proposal_id"].as_i64().unwrap();
        assert_eq!(
            crate::review_queue::commit(
                &mut db,
                2,
                "commit-half",
                serde_json::from_value(json!([
                    {"proposal":proposal_id,"index":0},
                    {"proposal":proposal_id,"index":1}
                ]))?
            )?,
            3
        );
        // Comment reply is not published until the remaining hunks are also committed.
        assert_eq!(store::snapshot(&db)?["addressed_comments"], json!([]));

        let remainder = crate::review_queue::list(&db)?;
        let rem_hunks = remainder["changes"].as_array().unwrap();
        assert_eq!(rem_hunks.len(), 2);
        let rem_proposal = rem_hunks[0]["proposal"].as_i64().unwrap();
        assert_eq!(
            crate::review_queue::commit(
                &mut db,
                3,
                "commit-rest",
                serde_json::from_value(json!([
                    {"proposal":rem_proposal,"index":0},
                    {"proposal":rem_proposal,"index":1}
                ]))?
            )?,
            4
        );

        let final_doc = call(&mut db, "codex", &json!({"name":"read_artifact"}))?;
        let final_body = final_doc["fields"]["body"].as_str().unwrap();
        assert!(final_body.contains("Status: Draft"));
        assert!(final_body.contains("Retry five times before dead-lettering."));
        assert!(final_body.contains("Dispatches signed messages."));
        assert!(final_body.contains("Start with 10% canary traffic."));
        assert!(final_body.contains("Alert when queue depth exceeds 1,000."));
        assert!(final_body.contains("\"id\":\"delivery\""));
        assert_eq!(
            final_doc["addressed_comments"],
            json!([{
                "comment_id":"rev-1","version":4,"reply":"Updated retry count, rollout, and risks.","author":"codex",
                "author_kind":"agent","source":"proposal"
            }])
        );

        // Idempotent retry after commit returns applied status.
        assert_eq!(call(&mut db, "codex", &patch_req)?["status"], "applied");

        // Stale anchor against version 4 fails cleanly with an actionable error.
        let stale = call(
            &mut db,
            "codex",
            &json!({"name":"patch_document","arguments":{
                "base_version_id":4,
                "operation_id":"stale-anchor",
                "patches":[{"kind":"anchor","find":"Retry three times","replace":"Retry six times"}]
            }}),
        )
        .unwrap_err()
        .to_string();
        assert!(stale.contains("Anchor text not found"));
        Ok(())
    }

    #[test]
    fn patch_document_supports_draft_chaining_and_retires_ancestors_on_commit() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let draft_body = "# Plan\n\n## Goals\n\nShip v1.\n\n## Timeline\n\nWeek 1.\n";
        let initial = store::create_legacy_document_draft(
            &mut db,
            store::DEFAULT_DOC,
            "codex",
            "draft-0",
            "Plan",
            draft_body,
        )?["proposal_id"]
            .as_i64()
            .unwrap();

        let first_req = json!({"name":"patch_document","arguments":{
            "base_version_id":1,
            "base_proposal_id":initial,
            "operation_id":"draft-1",
            "comment_replies":[{"comment_id":"c-1","reply":"First draft refinement."}],
            "patches":[{"kind":"section","heading":"Goals","mode":"replace_body","content":"Ship v1 with observability."}]
        }});
        let first = call(&mut db, "codex", &first_req)?;
        assert_eq!(call(&mut db, "codex", &first_req)?, first);
        let first_id = first["proposal_id"].as_i64().unwrap();

        let second_req = json!({"name":"patch_document","arguments":{
            "base_version_id":1,
            "base_proposal_id":first_id,
            "operation_id":"draft-2",
            "comment_replies":[{"comment_id":"c-2","reply":"Updated timeline."}],
            "patches":[{"kind":"anchor","find":"Week 1.","replace":"Weeks 1–2."}]
        }});
        let second = call(&mut db, "codex", &second_req)?;
        let second_id = second["proposal_id"].as_i64().unwrap();

        let queue = crate::review_queue::list(&db)?;
        let body_row = queue["changes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["proposal"] == second_id && row["target"] == "body")
            .unwrap();
        assert_eq!(body_row["draft_parent"], first_id);
        assert_eq!(body_row["draft_diff"].as_array().unwrap().len(), 1);
        assert_eq!(body_row["draft_diff"][0]["before"], "Week 1.\n");
        assert_eq!(body_row["draft_diff"][0]["after"], "Weeks 1–2.\n");

        assert_eq!(
            crate::review_queue::commit(
                &mut db,
                1,
                "commit-draft",
                serde_json::from_value(json!([
                    {"proposal":second_id,"index":0},
                    {"proposal":second_id,"index":1}
                ]))?
            )?,
            2
        );
        let state = store::snapshot(&db)?;
        assert_eq!(state["fields"]["title"], "Plan");
        assert!(state["fields"]["body"]
            .as_str()
            .unwrap()
            .contains("Ship v1 with observability."));
        assert!(state["fields"]["body"]
            .as_str()
            .unwrap()
            .contains("Weeks 1–2."));
        assert_eq!(state["pending"], json!([]));
        assert_eq!(state["addressed_comments"][0]["comment_id"], "c-2");
        assert_eq!(call(&mut db, "codex", &second_req)?["status"], "applied");

        // Rejecting a new draft edit after commit with a new operation_id.
        let mut stale_draft = second_req;
        stale_draft["arguments"]["operation_id"] = json!("draft-3-stale");
        assert!(call(&mut db, "codex", &stale_draft)
            .unwrap_err()
            .to_string()
            .contains("draft changed"));
        Ok(())
    }

    #[test]
    fn patch_document_rejects_legacy_artifact_and_invalid_diagrams() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let legacy = call(
            &mut db,
            "codex",
            &json!({"name":"suggest_changes","arguments":{
                "artifact_id":legacy_artifact::ID,"base_version_id":null,"operation_id":"legacy-init",
                "edits":[{"target":"router","value":"API router"}]
            }}),
        )?;
        assert_eq!(
            store::apply(&mut db, 1, &[legacy["proposal_id"].as_i64().unwrap()])?,
            2
        );
        let err = call(
            &mut db,
            "codex",
            &json!({"name":"patch_document","arguments":{
                "base_version_id":2,"operation_id":"patch-legacy",
                "patches":[{"kind":"anchor","find":"router","replace":"gateway"}]
            }}),
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("Markdown document"));

        // Diagram validation on a real Markdown document.
        let mut db2 = store::open(Path::new(":memory:"))?;
        call(
            &mut db2,
            "codex",
            &json!({"name":"create_document","arguments":{
                "title":"Flow","markdown":"Intro.\n","operation_id":"doc"
            }}),
        )?;
        let bad_diagram = call(
            &mut db2,
            "codex",
            &json!({"name":"patch_document","arguments":{
                "base_version_id":1,"operation_id":"bad-graph",
                "patches":[{"kind":"line_range","start_line":1,"mode":"insert_after",
                    "content":"\n```workspace-diagram\n{\"id\":\"broken\",\"nodes\":[],\"edges\":[]}\n```"}]
            }}),
        )
        .unwrap_err()
        .to_string();
        assert!(bad_diagram.contains("needs 1–24 nodes"));
        assert_eq!(store::snapshot(&db2)?["pending"], json!([]));
        Ok(())
    }
}
