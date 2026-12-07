use crate::{session_management, session_store, store};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

const MAX_IMAGE_BYTES: usize = 3 * 1024 * 1024;
const MAX_DRAFT_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMAGES: usize = 4;

#[derive(Deserialize)]
pub struct Upload {
    pub name: String,
    pub mime: String,
    data: String,
}

pub struct Image {
    pub mime: String,
    pub base64: String,
}

impl Image {
    pub fn data_url(&self) -> String {
        format!("data:{};base64,{}", self.mime, self.base64)
    }
}

pub fn add(db: &mut Connection, session: &str, image: Upload) -> Result<Value> {
    ensure!(
        image.data.len() <= MAX_IMAGE_BYTES.div_ceil(3) * 4,
        "Each image must be 3 MB or smaller."
    );
    let bytes = STANDARD
        .decode(image.data)
        .context("Invalid image upload.")?;
    ensure!(
        bytes.len() <= MAX_IMAGE_BYTES,
        "Each image must be 3 MB or smaller."
    );
    let valid = match image.mime.as_str() {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    ensure!(valid, "Choose a valid PNG, JPEG, or WebP image.");
    let name: String = image
        .name
        .chars()
        .filter(|c| !c.is_control())
        .take(150)
        .collect();
    let name = if name.trim().is_empty() {
        "Image"
    } else {
        name.trim()
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    let (count, size) = tx.query_row(
        "SELECT COUNT(*), coalesce(SUM(length(bytes)),0) FROM session_images
         WHERE session=? AND draft=1",
        [session],
        |row| Ok((row.get::<_, usize>(0)?, row.get::<_, usize>(1)?)),
    )?;
    ensure!(
        count < MAX_IMAGES && size + bytes.len() <= MAX_DRAFT_BYTES,
        "Attach up to 4 images and 8 MB per message."
    );
    tx.execute(
        "INSERT INTO session_images(session,id,name,mime,bytes,draft,added_at)
         VALUES (?,lower(hex(randomblob(16))),?,?,?,1,?)",
        params![session, name, image.mime, bytes, store::now_ms()],
    )?;
    touch_draft(&tx, session)?;
    let draft = session_store::read_session_draft(&tx, session, None)?;
    tx.commit()?;
    Ok(draft)
}

pub fn remove(db: &mut Connection, session: &str, id: &str) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    session_management::require_open(&tx, session)?;
    if tx.execute(
        "DELETE FROM session_images WHERE session=? AND id=? AND draft=1
         AND NOT EXISTS(
            SELECT 1 FROM chat_heads h JOIN turn_runs t ON t.run=h.run
            WHERE h.session=?1 AND json_extract(t.progress,'$.state') IN ('starting','running','awaiting_input')
            AND (
                EXISTS(SELECT 1 FROM json_each(t.progress,'$.userItem.images') i WHERE json_extract(i.value,'$.id')=?2)
                OR EXISTS(SELECT 1 FROM json_each(t.progress,'$.pendingSteer.imageIds') i WHERE i.value=?2)
            )
         )",
        params![session, id],
    )? > 0 {
        touch_draft(&tx, session)?;
    }
    let draft = session_store::read_session_draft(&tx, session, None)?;
    tx.commit()?;
    Ok(draft)
}

pub fn read(db: &Connection, session: &str, id: &str) -> Result<Value> {
    let (_, image) = read_image(db, session, id)?.context("This image is unavailable.")?;
    Ok(json!({"url":image.data_url()}))
}

fn read_image(db: &Connection, session: &str, id: &str) -> Result<Option<(String, Image)>> {
    Ok(db
        .query_row(
            "SELECT name, mime, bytes FROM session_images WHERE session=? AND id=?",
            params![session, id],
            |row| {
                let bytes: Vec<u8> = row.get(2)?;
                Ok((
                    row.get(0)?,
                    Image {
                        mime: row.get(1)?,
                        base64: STANDARD.encode(bytes),
                    },
                ))
            },
        )
        .optional()?)
}

pub fn draft_images(db: &Connection, session: &str) -> Result<Vec<Value>> {
    let mut query=db.prepare(
        "SELECT id,name,mime FROM session_images WHERE session=? AND draft=1 ORDER BY added_at,rowid",
    )?;
    let rows = query.query_map([session], |row| {
        Ok(json!({
            "id":row.get::<_,String>(0)?,
            "name":row.get::<_,String>(1)?,
            "mime":row.get::<_,String>(2)?,
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn submission_images(db: &Connection, session: &str, item: &mut Value) -> Result<Vec<Image>> {
    let Some(raw) = item.get_mut("images") else {
        return Ok(Vec::new());
    };
    let entries = raw.as_array_mut().context("Invalid image attachments.")?;
    ensure!(
        entries.len() <= MAX_IMAGES,
        "Attach up to 4 images per message."
    );
    let mut ids = std::collections::HashSet::new();
    let mut images = Vec::new();
    let mut size = 0;
    for entry in entries {
        let id = entry["id"]
            .as_str()
            .context("Invalid image attachment ID.")?
            .to_owned();
        ensure!(!id.starts_with("out-"), "Choose a composer attachment.");
        ensure!(ids.insert(id.clone()), "The same image was attached twice.");
        let (name, image) = read_image(db, session, &id)?
            .context("An attached image is unavailable. Review the draft.")?;
        size += image.base64.len();
        ensure!(
            size <= MAX_DRAFT_BYTES.div_ceil(3) * 4 + MAX_IMAGES * 3,
            "Attach up to 8 MB per message."
        );
        *entry = json!({"id":id,"name":name,"mime":image.mime});
        images.push(image);
    }
    Ok(images)
}

pub fn require_available(db: &Connection, session: &str, item: &Value) -> Result<()> {
    for image in item["images"].as_array().into_iter().flatten() {
        ensure!(
            image["id"]
                .as_str()
                .is_some_and(|id| !id.starts_with("out-")),
            "Choose a composer attachment."
        );
        let exists = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM session_images WHERE session=? AND id=?)",
            params![session, image["id"].as_str()],
            |row| row.get::<_, bool>(0),
        )?;
        ensure!(exists, "An attached image was removed. Review the draft.");
    }
    Ok(())
}

pub fn set_draft(db: &Connection, session: &str, item: &Value, draft: bool) -> Result<()> {
    let mut changed = 0;
    for image in item["images"].as_array().into_iter().flatten() {
        changed += db.execute(
            "UPDATE session_images SET draft=? WHERE session=? AND id=? AND draft<>? AND id NOT GLOB 'out-*'",
            params![draft, session, image["id"].as_str(), draft],
        )?;
    }
    if changed > 0 {
        touch_draft(db, session)?;
    }
    Ok(())
}

pub fn touch_draft(db: &Connection, session: &str) -> Result<()> {
    db.execute(
        "INSERT INTO session_drafts(session_id,version,updated_at) VALUES (?,lower(hex(randomblob(16))),?)
         ON CONFLICT(session_id) DO UPDATE SET version=excluded.version,updated_at=excluded.updated_at",
        (session,store::now_ms()),
    )?;
    Ok(())
}

pub fn delete_if_unused(db: &Connection, session: &str, item: &Value) -> Result<()> {
    for image in item["images"].as_array().into_iter().flatten() {
        db.execute(
            "DELETE FROM session_images AS image WHERE image.session=? AND image.id=? AND image.draft=0 AND image.id NOT GLOB 'out-*'
             AND NOT EXISTS(
                SELECT 1 FROM session_followups q, json_each(q.submission,'$.userItem.images') i
                WHERE q.session=image.session AND json_extract(i.value,'$.id')=image.id
             )
             AND NOT EXISTS(
                SELECT 1 FROM turn_runs r, json_each(r.progress,'$.userItem.images') i
                WHERE r.session=image.session AND json_extract(i.value,'$.id')=image.id
                  AND (json_extract(r.progress,'$.accepted')=1
                    OR json_extract(r.progress,'$.state') IN ('starting','running','awaiting_input'))
             )
             AND NOT EXISTS(
                SELECT 1 FROM chat_heads h JOIN turn_runs t ON t.run=h.run, json_each(t.progress,'$.pendingSteer.imageIds') i
                WHERE h.session=image.session AND i.value=image.id
                  AND json_extract(t.progress,'$.state') IN ('starting','running','awaiting_input')
             )
             AND NOT EXISTS(
                SELECT 1 FROM chat_records c, json_each(c.data,'$.items') item, json_each(item.value,'$.images') i
                WHERE c.session=image.session AND json_extract(i.value,'$.id')=image.id
             )
             AND NOT EXISTS(
                SELECT 1 FROM chat_items item, json_each(item.data,'$.images') i
                WHERE item.session=image.session AND json_extract(i.value,'$.id')=image.id
             )",
            params![session, image["id"].as_str()],
        )?;
    }
    Ok(())
}
