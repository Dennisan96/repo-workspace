use serde_json::{json, Value};

// Archived boards predate Markdown titles and share the old creation sentinel.
pub const ID: &str = "event-delivery";
pub const TITLE: &str = "Event delivery";

pub(super) fn artifact_id(fields: &Value) -> &'static str {
    if fields.get("title").is_some() {
        "document"
    } else {
        ID
    }
}

pub(super) fn is_empty_baseline(fields: &Value) -> bool {
    *fields == template() || *fields == json!({"title":"","body":""})
}

pub(super) fn template() -> Value {
    json!({"body":"The router sends each event to its delivery worker. Email and webhook deliveries follow separate paths.",
        "router":"Event router","email":"Email worker","webhook":"Webhook worker","email_path":"Email events","webhook_path":"Webhook events",
        "router_pos":[85,135],"email_pos":[440,65],"webhook_pos":[440,208]})
}
