use crate::{
    diagram_preview::Preview,
    output_images::{self, Validated},
};
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::Value;

pub const REPORT_KEY: &str = "_workspacePreviewReceipt";
const MAX_REPORT: usize = 64 * 1024;

#[derive(Debug, PartialEq)]
pub struct Completion {
    pub call_id: Option<String>,
    pub scoped_call: Option<String>,
    pub receipt: Option<String>,
    // Older providers may return a complete result without passing producer metadata.
    pub fallback_png: Option<String>,
    pub fallback_report: Option<String>,
}

impl Completion {
    pub fn from_content(call_id: Option<&str>, content: &Value) -> Self {
        let mut completion = Self {
            call_id: call_id.map(str::to_owned),
            scoped_call: None,
            receipt: None,
            fallback_png: None,
            fallback_report: None,
        };
        let parts = content.as_array().into_iter().flatten();
        for part in parts {
            if part["type"] == "text" {
                if let Some(text) = part["text"].as_str() {
                    completion.read_report(text);
                }
            } else if part["type"] == "image" && part["mimeType"] == "image/png" {
                if let Some(data) = part["data"].as_str() {
                    // Retain the over-limit status without copying an unbounded payload.
                    completion.fallback_png = Some(
                        data.get(..data.len().min(output_images::MAX_ENCODED + 1))
                            .unwrap_or_default()
                            .to_owned(),
                    );
                }
            }
        }
        if let Some(text) = content.as_str() {
            completion.read_report(text);
        }
        completion
    }

    fn read_report(&mut self, text: &str) {
        if text.len() <= MAX_REPORT {
            if let Ok(mut report) = serde_json::from_str::<Value>(text) {
                if report["diagramId"].is_string() && report["image"].is_object() {
                    let object = report.as_object_mut().expect("diagram report object");
                    self.receipt = object.remove(REPORT_KEY).and_then(|value| {
                        value
                            .as_str()
                            .filter(|token| valid_token(token))
                            .map(str::to_owned)
                    });
                    self.fallback_report = Some(report.to_string());
                    return;
                }
            }
        }
        // The Codex text preview starts with the serialized MCP result, including the
        // report block. Preserve only its opaque receipt and never store that preview.
        if text.starts_with("{\"content\":[") {
            let field = format!("\\\"{REPORT_KEY}\\\":\\\"");
            if let Some((_, suffix)) = text
                .get(..text.len().min(512))
                .unwrap_or(text)
                .split_once(&field)
            {
                self.receipt = suffix
                    .get(..32)
                    .filter(|token| valid_token(token))
                    .map(str::to_owned);
            }
        }
    }
}

pub fn scoped_call(thread: &str, turn: &str, call: &str) -> Option<String> {
    let valid = |id: &str| {
        !id.is_empty()
            && id.len() <= 160
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    };
    (valid(thread) && valid(turn) && valid(call)).then(|| format!("{thread}:{turn}:{call}"))
}

fn valid_token(token: &str) -> bool {
    token.len() == 32
        && token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn stage(
    db: &mut Connection,
    session: &str,
    run: &str,
    call_id: Option<&str>,
    preview: &mut Preview,
) -> Result<()> {
    let call_id =
        call_id.filter(|id| !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control));
    let image = output_images::inline("image/png", &preview.png)
        .map_err(|error| anyhow::anyhow!("Invalid PNG rendered by the diagram tool: {error:?}"))?;
    let report = preview.report.to_string();
    ensure!(
        report.len() <= MAX_REPORT,
        "Diagram preview report exceeds its size limit."
    );
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let active: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_heads h JOIN turn_runs t ON h.run=t.run AND h.session=t.session
         WHERE h.session=? AND h.run=? AND json_extract(t.progress,'$.state') IN ('starting','running','awaiting_input'))",
        params![session, run], |row| row.get(0),
    )?;
    ensure!(active, "The diagram preview's turn has ended.");
    let existing: Option<(String, String, Vec<u8>)> = tx.query_row(
        "SELECT receipt,report,png FROM preview_receipts WHERE session=? AND run=? AND call_id=?",
        params![session, run, call_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?;
    let receipt = if let Some((receipt, report, png)) = existing {
        preview.report = serde_json::from_str(&report)?;
        preview.png = STANDARD.encode(png);
        receipt
    } else {
        let (count, size): (usize, usize) = tx.query_row(
            "SELECT count(*), coalesce(sum(length(png)),0) FROM preview_receipts WHERE session=? AND run=?",
            params![session, run], |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        ensure!(
            count < output_images::MAX_IMAGES
                && size + image.bytes.len() <= output_images::MAX_TURN_BYTES,
            "Turn preview storage limit reached."
        );
        tx.query_row(
            "INSERT INTO preview_receipts(session,run,receipt,call_id,report,png,width,height)
             VALUES (?,?,lower(hex(randomblob(16))),?,?,?,?,?) RETURNING receipt",
            params![
                session,
                run,
                call_id,
                report,
                image.bytes,
                image.width,
                image.height
            ],
            |row| row.get::<_, String>(0),
        )?
    };
    tx.commit()?;
    preview.report[REPORT_KEY] = Value::String(receipt);
    Ok(())
}

pub fn claim(
    db: &Transaction<'_>,
    session: &str,
    run: &str,
    item: &str,
    completion: &Completion,
) -> Result<Option<(String, Validated)>> {
    let result = db
        .query_row(
            "SELECT receipt,report,png,width,height FROM preview_receipts
         WHERE session=?1 AND run=?2 AND (owner IS NULL OR owner=?3)
           AND (call_id=?4 OR (call_id IS NULL AND receipt=?5) OR call_id=?6)
         ORDER BY CASE WHEN call_id=?6 THEN 0 WHEN call_id=?4 THEN 1 ELSE 2 END LIMIT 1",
            params![
                session,
                run,
                item,
                completion.call_id,
                completion.receipt,
                completion.scoped_call
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get(1)?,
                    Validated {
                        mime: "image/png",
                        bytes: row.get(2)?,
                        width: row.get(3)?,
                        height: row.get(4)?,
                    },
                ))
            },
        )
        .optional()?;
    if let Some((receipt, report, image)) = result {
        db.execute(
            "UPDATE preview_receipts SET owner=? WHERE session=? AND run=? AND receipt=?",
            params![item, session, run, receipt],
        )?;
        return Ok(Some((report, image)));
    }
    Ok(None)
}
