use anyhow::{bail, ensure, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    time::Duration,
};

pub const ARTIFACT: &str = "event-delivery";
pub fn connect(path: &Path) -> Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(3))?;
    Ok(db)
}
pub fn open(path: &Path) -> Result<Connection> {
    let db = connect(path)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS versions(id INTEGER PRIMARY KEY, doc TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS proposals(id INTEGER PRIMARY KEY, author TEXT, op TEXT, base INTEGER, edits TEXT, committed INTEGER, UNIQUE(author,op));
        CREATE TABLE IF NOT EXISTS dismissed(proposal_id INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS proposal_drafts(proposal_id INTEGER PRIMARY KEY, draft_id INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS proposal_replacements(proposal_id INTEGER PRIMARY KEY, previous_id INTEGER NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS review_commits(operation TEXT PRIMARY KEY, base INTEGER NOT NULL, picks TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS proposal_replies(proposal_id INTEGER NOT NULL, comment_id TEXT NOT NULL, reply TEXT NOT NULL, version INTEGER, PRIMARY KEY(proposal_id,comment_id));
        CREATE TABLE IF NOT EXISTS code_evidence(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS resolved_comments(comment_id TEXT PRIMARY KEY, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS reopened_comments(comment_id TEXT PRIMARY KEY, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS repo_markdown_binding(slot INTEGER PRIMARY KEY CHECK(slot=1), path TEXT NOT NULL, expected TEXT, format TEXT);
        CREATE TABLE IF NOT EXISTS repo_markdown_revisions(version INTEGER PRIMARY KEY);")?;
    Ok(db)
}

fn delivery_template() -> Value {
    json!({"body":"The router sends each event to its delivery worker. Email and webhook deliveries follow separate paths.",
        "router":"Event router","email":"Email worker","webhook":"Webhook worker","email_path":"Email events","webhook_path":"Webhook events",
        "router_pos":[85,135],"email_pos":[440,65],"webhook_pos":[440,208]})
}

fn version(db: &Connection, id: i64) -> Result<Value> {
    Ok(serde_json::from_str(&db.query_row(
        "SELECT doc FROM versions WHERE id=?",
        [id],
        |r| r.get::<_, String>(0),
    )?)?)
}
// Opening repository Markdown and applying proposals create visible revisions. Draft creation
// can leave baseline rows with no committed proposal, even in older stores.
pub fn committed_versions(db: &Connection) -> Result<Vec<i64>> {
    let mut stmt = db.prepare(
        "SELECT id FROM versions WHERE id IN (
            SELECT committed FROM proposals WHERE committed IS NOT NULL
            UNION SELECT version FROM repo_markdown_revisions
        ) ORDER BY id DESC",
    )?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn committed_version(db: &Connection, id: i64) -> Result<Value> {
    let fields: Option<String> = db
        .query_row(
            "SELECT doc FROM versions WHERE id=? AND EXISTS (
                SELECT 1 FROM proposals WHERE committed=?
                UNION SELECT 1 FROM repo_markdown_revisions WHERE version=versions.id
            )",
            [id, id],
            |row| row.get(0),
        )
        .optional()?;
    let fields = fields.ok_or_else(|| anyhow::anyhow!("Version {id} is unavailable"))?;
    let fields: Value = serde_json::from_str(&fields)?;
    let artifact = if fields.get("title").is_some() {
        "document"
    } else {
        ARTIFACT
    };
    Ok(json!({"version":id,"artifact_id":artifact,"fields":fields}))
}

pub fn revision_for_copy(db: &Connection, id: i64) -> Result<Value> {
    let mut revision = committed_version(db, id)?;
    let mut source = Sha256::new();
    if let Some(name) = db.path().and_then(|path| Path::new(path).file_name()) {
        source.update(name.as_encoded_bytes());
    }
    source.update([0]);
    source.update(serde_json::to_vec(&revision)?);
    revision["source_id"] = json!(format!("{:x}", source.finalize())[..16]);
    Ok(revision)
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Edit {
    pub target: String,
    pub value: Value,
}

#[derive(Deserialize, PartialEq, Eq)]
pub struct CommentReply {
    comment_id: String,
    reply: String,
}

fn valid_comment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub fn resolve_comment(db: &Connection, comment_id: &str, version: i64) -> Result<()> {
    ensure!(valid_comment_id(comment_id), "Invalid comment ID");
    let count = db.execute(
        "INSERT OR IGNORE INTO resolved_comments SELECT ?, id FROM versions
         WHERE id=? AND id=(SELECT max(id) FROM versions)",
        params![comment_id, version],
    )?;
    if count == 0 {
        let resolved: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM resolved_comments WHERE comment_id=?)",
            [comment_id],
            |row| row.get(0),
        )?;
        ensure!(
            resolved,
            "The document version changed. Review it before resolving this comment."
        );
    }
    Ok(())
}

pub fn reopen_comment(db: &mut Connection, comment_id: &str, resolved_version: i64) -> Result<()> {
    ensure!(valid_comment_id(comment_id), "Invalid comment ID");
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let removed = tx.execute(
        "DELETE FROM resolved_comments WHERE comment_id=? AND version=?",
        params![comment_id, resolved_version],
    )?;
    if removed == 0 {
        let still_resolved: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM resolved_comments WHERE comment_id=?)",
            [comment_id],
            |row| row.get(0),
        )?;
        ensure!(
            !still_resolved,
            "This comment changed. Refresh and try again."
        );
    } else {
        tx.execute(
            "INSERT OR REPLACE INTO reopened_comments
             SELECT ?, max(id) FROM versions",
            [comment_id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn reopened_comments(db: &Connection) -> Result<Value> {
    let mut stmt =
        db.prepare("SELECT comment_id,version FROM reopened_comments ORDER BY comment_id")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    let comments = rows.collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    Ok(json!(comments))
}

fn addressed_comments(db: &Connection) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT comment_id,version,reply,author FROM proposal_replies JOIN proposals ON proposals.id=proposal_replies.proposal_id WHERE version IS NOT NULL
         UNION ALL SELECT comment_id,version,NULL,NULL FROM resolved_comments ORDER BY version",
    )?;
    let replies = stmt.query_map([], |row| {
        Ok(
            json!({"comment_id":row.get::<_,String>(0)?, "version":row.get::<_,i64>(1)?,
          "reply":row.get::<_,Option<String>>(2)?, "author":row.get::<_,Option<String>>(3)?}),
        )
    })?;
    Ok(replies.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn publish_replies(db: &Connection, proposal: i64, version: i64) -> Result<()> {
    db.execute(
        "UPDATE proposal_replies SET version=? WHERE proposal_id=?",
        params![version, proposal],
    )?;
    Ok(())
}
pub fn can_create_artifact(db: &Connection) -> Result<bool> {
    let active = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM proposals WHERE committed IS NOT NULL
         OR id NOT IN (SELECT proposal_id FROM dismissed))",
        [],
        |r| r.get::<_, bool>(0),
    )?;
    if active {
        return Ok(false);
    }
    let latest: Option<String> = db
        .query_row(
            "SELECT doc FROM versions ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let fields: Option<Value> = latest
        .map(|latest| serde_json::from_str(&latest))
        .transpose()?;
    Ok(fields.is_none_or(|fields| {
        fields == delivery_template() || fields == json!({"title":"","body":""})
    }))
}

pub fn snapshot(db: &Connection) -> Result<Value> {
    snapshot_with_draft(db, false)
}

// Older builds inserted the delivery template when a folder was picked. A saved
// local editor draft can still refer to that baseline even without a proposal.
pub fn snapshot_with_draft(db: &Connection, has_local_draft: bool) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let latest: Option<(i64, String)> = tx
        .query_row(
            "SELECT id,doc FROM versions ORDER BY id DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((head, doc)) = latest else {
        return Ok(Value::Null);
    };
    let mut stmt = tx.prepare(
        "SELECT id,author,base,edits FROM proposals WHERE committed IS NULL AND id NOT IN (SELECT proposal_id FROM dismissed) ORDER BY id",
    )?;
    let mut pending = vec![];
    for row in stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?,
        ))
    })? {
        let (id, author, base, edits) = row?;
        pending.push(json!({"id":id,"author":author,"base":base,"edits":serde_json::from_str::<Value>(&edits)?}));
    }
    let fields: Value = serde_json::from_str(&doc)?;
    let generic = fields.get("title").is_some();
    let baseline = (fields == delivery_template() || fields == json!({"title":"","body":""}))
        && (head == 1
            || !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM proposals WHERE committed IS NOT NULL)",
                [],
                |r| r.get::<_, bool>(0),
            )?);
    if !has_local_draft && baseline && pending.is_empty() {
        return Ok(Value::Null);
    }
    let initial = if !baseline {
        None
    } else {
        let complete = pending.iter().find(|p| {
            let edits = p["edits"].as_array().unwrap();
            ["title", "body"]
                .into_iter()
                .all(|key| edits.iter().any(|edit| edit["target"] == key))
        });
        complete.or_else(|| pending.first()).map(|p| &p["id"])
    };
    Ok(
        json!({"artifact_id":if generic {"document"} else {ARTIFACT},"version":head,"fields":fields,"pending":pending,"initial_proposal_id":initial,
            "addressed_comments":addressed_comments(&tx)?,"reopened_comments":reopened_comments(&tx)?}),
    )
}
pub fn draft_parent(db: &Connection, id: i64) -> Result<Option<i64>> {
    Ok(db
        .query_row(
            "SELECT draft_id FROM proposal_drafts WHERE proposal_id=?",
            [id],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn draft_fields(db: &Connection, id: i64) -> Result<Value> {
    let edits: String = db
        .query_row("SELECT edits FROM proposals WHERE id=?", [id], |row| {
            row.get(0)
        })
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("The draft is unavailable."))?;
    let mut fields = json!({});
    for edit in serde_json::from_str::<Vec<Edit>>(&edits)? {
        fields[edit.target] = edit.value;
    }
    ensure!(
        fields["title"].as_str().is_some() && fields["body"].as_str().is_some(),
        "Choose a draft that has both a title and a body."
    );
    Ok(fields)
}

// The stored draft ID is also consulted on retries after the first version is committed.
pub fn edit_draft(
    db: &Connection,
    author: &str,
    op: &str,
    base: i64,
    requested: Option<i64>,
) -> Result<Option<(i64, Value)>> {
    let existing = db
        .query_row(
            "SELECT id FROM proposals WHERE author=? AND op=?",
            params![author, op],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    let id = if let Some(id) = existing {
        let previous = draft_parent(db, id)?;
        ensure!(
            requested.is_none() || requested == previous,
            "Operation ID already used for a different draft."
        );
        previous
    } else if let Some(id) = requested {
        Some(id)
    } else {
        let document = snapshot(db)?;
        document["initial_proposal_id"]
            .as_i64()
            .filter(|_| document["artifact_id"] == "document" && document["version"] == base)
    };
    id.map(|id| Ok((id, draft_fields(db, id)?))).transpose()
}

pub fn retire_draft_parents(db: &Connection, proposal: i64) -> Result<()> {
    let mut child = proposal;
    while let Some(parent) = draft_parent(db, child)? {
        db.execute("INSERT OR IGNORE INTO dismissed SELECT id FROM proposals WHERE id=? AND committed IS NULL", [parent])?;
        child = parent;
    }
    Ok(())
}

#[derive(Default)]
struct ProposalLinks {
    replaces: Option<i64>,
    draft: Option<i64>,
}

pub fn propose_draft(
    db: &mut Connection,
    author: &str,
    op: &str,
    base: i64,
    draft: i64,
    mut fields: Value,
    edits: Vec<Edit>,
    replies: Vec<CommentReply>,
) -> Result<Value> {
    ensure!(
        base > 0 && (1..=2).contains(&edits.len()),
        "Supply a draft version and a title or body edit."
    );
    let mut seen = HashSet::new();
    for edit in edits {
        ensure!(
            matches!(edit.target.as_str(), "title" | "body") && seen.insert(edit.target.clone()),
            "Unknown or repeated draft field {}",
            edit.target
        );
        fields[edit.target] = edit.value;
    }
    let edits = ["title", "body"]
        .into_iter()
        .map(|target| Edit {
            target: target.into(),
            value: fields[target].clone(),
        })
        .collect();
    propose_with_template(
        db,
        author,
        op,
        base,
        edits,
        replies,
        delivery_template(),
        ProposalLinks {
            draft: Some(draft),
            ..Default::default()
        },
    )
}

pub fn propose(
    db: &mut Connection,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
) -> Result<Value> {
    propose_with_replies(db, author, op, base, edits, Vec::new())
}
pub fn propose_with_replies(
    db: &mut Connection,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    replies: Vec<CommentReply>,
) -> Result<Value> {
    propose_with_template(
        db,
        author,
        op,
        base,
        edits,
        replies,
        delivery_template(),
        ProposalLinks::default(),
    )
}
pub fn replace_suggestion(
    db: &mut Connection,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    previous_id: i64,
) -> Result<Value> {
    let draft = draft_parent(db, previous_id)?;
    propose_with_template(
        db,
        "You",
        op,
        base,
        edits,
        Vec::new(),
        delivery_template(),
        ProposalLinks {
            replaces: Some(previous_id),
            draft,
        },
    )
}
pub fn create_document(
    db: &mut Connection,
    author: &str,
    op: &str,
    title: &str,
    markdown: &str,
) -> Result<Value> {
    propose_with_template(
        db,
        author,
        op,
        0,
        vec![
            Edit {
                target: "title".into(),
                value: json!(title),
            },
            Edit {
                target: "body".into(),
                value: json!(markdown),
            },
        ],
        Vec::new(),
        json!({"title":"","body":""}),
        ProposalLinks::default(),
    )
}
fn propose_with_template(
    db: &mut Connection,
    author: &str,
    op: &str,
    base: i64,
    edits: Vec<Edit>,
    mut replies: Vec<CommentReply>,
    template: Value,
    links: ProposalLinks,
) -> Result<Value> {
    let ProposalLinks { replaces, draft } = links;
    ensure!(
        !op.is_empty() && op.len() <= 200 && (1..=16).contains(&edits.len()),
        "Supply an operation ID and 1–16 edits"
    );
    replies.sort_by(|a, b| a.comment_id.cmp(&b.comment_id));
    ensure!(
        replies.len() <= 16
            && replies
                .iter()
                .all(|reply| valid_comment_id(&reply.comment_id)
                    && !reply.reply.trim().is_empty()
                    && reply.reply.len() <= 4000)
            && replies
                .windows(2)
                .all(|pair| pair[0].comment_id != pair[1].comment_id),
        "Supply at most 16 distinct comment IDs and a nonempty reply of up to 4000 bytes for each."
    );
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // A null base from MCP is mapped to zero only for an explicit creation.
    let base = if base == 0 {
        if let Some(previous) = tx
            .query_row(
                "SELECT base FROM proposals WHERE author=? AND op=?",
                params![author, op],
                |r| r.get(0),
            )
            .optional()?
        {
            previous
        } else {
            ensure!(can_create_artifact(&tx)?, "An artifact already exists. Read it and suggest edits against its current version.");
            let latest: Option<(i64, String)> = tx
                .query_row(
                    "SELECT id,doc FROM versions ORDER BY id DESC LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            match latest {
                Some((id, doc)) if serde_json::from_str::<Value>(&doc)? == template => id,
                _ => {
                    tx.execute(
                        "INSERT INTO versions(doc) VALUES(?)",
                        [template.to_string()],
                    )?;
                    tx.last_insert_rowid()
                }
            }
        }
    } else {
        base
    };
    let doc = version(&tx, base)?;
    let mut seen = HashSet::new();
    for e in &edits {
        ensure!(seen.insert(&e.target), "Repeated field {}", e.target);
        ensure!(e.target != "repo_markdown", "Unknown field {}", e.target);
        let Some(old) = doc.get(&e.target) else {
            bail!("Unknown field {}", e.target)
        };
        if old.is_string() {
            let limit = if e.target == "title" {
                512
            } else if doc.get("title").is_some() {
                512_000
            } else {
                16_000
            };
            ensure!(
                e.value.as_str().is_some_and(|s| s.len() <= limit
                    && (!s.trim().is_empty()
                        || (e.target == "body" && doc["repo_markdown"] == true))),
                "Expected text up to {limit} bytes"
            );
            if e.target == "body" && doc.get("title").is_some() {
                crate::diagram::validate_body(e.value.as_str().unwrap())?;
            }
        } else {
            let p = e
                .value
                .as_array()
                .filter(|a| a.len() == 2)
                .ok_or_else(|| anyhow::anyhow!("Expected [x,y]"))?;
            ensure!(
                p[0].as_i64().is_some_and(|x| (75..=485).contains(&x))
                    && p[1].as_i64().is_some_and(|y| (25..=245).contains(&y)),
                "Position outside canvas"
            );
        }
    }
    let encoded = serde_json::to_string(&edits)?;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO proposals(author,op,base,edits) VALUES(?,?,?,?)",
        params![author, op, base, encoded],
    )?;
    let (id, b, e, v): (i64, i64, String, Option<i64>) = tx.query_row(
        "SELECT id,base,edits,committed FROM proposals WHERE author=? AND op=?",
        params![author, op],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    ensure!(
        b == base && e == encoded,
        "Operation ID already used for different edits"
    );
    if inserted == 1 {
        if let Some(draft) = draft {
            let active: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM proposals WHERE id=? AND id<>? AND base=? AND committed IS NULL
                    AND id NOT IN (SELECT proposal_id FROM dismissed))
                    AND ?=(SELECT max(id) FROM versions)",
                params![draft,id,base,base], |row| row.get(0),
            )?;
            ensure!(active && doc["title"]=="" && doc["body"]=="",
                "The draft changed. Read the document and review the current version before proposing another edit.");
            tx.execute(
                "INSERT INTO proposal_drafts VALUES (?,?)",
                params![id, draft],
            )?;
        }
        if let Some(previous_id) = replaces {
            let changed = tx.execute(
                "INSERT OR IGNORE INTO dismissed SELECT id FROM proposals
                 WHERE id=? AND id<>? AND author='You' AND base=? AND committed IS NULL",
                params![previous_id, id, base],
            )?;
            ensure!(changed == 1, "Only your pending suggestions can be edited.");
            tx.execute(
                "INSERT INTO proposal_replacements VALUES(?,?)",
                params![id, previous_id],
            )?;
        }
    } else {
        let previous: Option<i64> = tx
            .query_row(
                "SELECT previous_id FROM proposal_replacements WHERE proposal_id=?",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        ensure!(
            previous == replaces && draft_parent(&tx, id)? == draft,
            "Operation ID already used for a different suggestion."
        );
    }
    if inserted == 1 {
        for reply in replies {
            tx.execute(
                "INSERT INTO proposal_replies(proposal_id,comment_id,reply) VALUES(?,?,?)",
                params![id, reply.comment_id, reply.reply],
            )?;
        }
    } else {
        let mut stmt = tx.prepare(
            "SELECT comment_id,reply FROM proposal_replies WHERE proposal_id=? ORDER BY comment_id",
        )?;
        let previous = stmt
            .query_map([id], |row| {
                Ok(CommentReply {
                    comment_id: row.get(0)?,
                    reply: row.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ensure!(
            previous == replies,
            "Operation ID already used for different comment replies"
        );
    }
    let dismissed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM dismissed WHERE proposal_id=?)",
        [id],
        |r| r.get(0),
    )?;
    let status = if v.is_some() {
        "applied"
    } else if dismissed {
        "dismissed"
    } else {
        "pending"
    };
    tx.commit()?;
    Ok(json!({"status":status,"proposal_id":id,"base_version_id":base,"committed_version_id":v}))
}
pub fn dismiss(db: &Connection, id: i64) -> Result<()> {
    let count=db.execute("INSERT OR IGNORE INTO dismissed(proposal_id) SELECT id FROM proposals WHERE id=? AND committed IS NULL",[id])?;
    if count == 0 {
        let already: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM dismissed WHERE proposal_id=?)",
            [id],
            |r| r.get(0),
        )?;
        ensure!(already, "Suggestion is no longer pending");
    }
    Ok(())
}
pub fn validate_document(current: &Value) -> Result<()> {
    let limit = if current.get("title").is_some() {
        512_000
    } else {
        16_000
    };
    ensure!(
        current["body"]
            .as_str()
            .is_some_and(|body| body.len() <= limit
                && (!body.trim().is_empty() || current["repo_markdown"] == true)),
        "Expected nonempty document text up to {limit} bytes."
    );
    if current.get("title").is_some() {
        ensure!(
            current["title"]
                .as_str()
                .is_some_and(|title| !title.trim().is_empty()),
            "Accept the document title before committing."
        );
        crate::diagram::validate_body(current["body"].as_str().unwrap())?;
    }
    Ok(())
}

pub fn apply(db: &mut Connection, head: i64, ids: &[i64]) -> Result<i64> {
    ensure!(!ids.is_empty(), "Select a suggestion");
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current: i64 = tx.query_row("SELECT max(id) FROM versions", [], |r| r.get(0))?;
    if head != current {
        // The parent and immutable proposal set identify an already committed Apply.
        if head > 0 && head < current {
            let mut expected = ids.to_vec();
            expected.sort_unstable();
            let mut stmt = tx.prepare("SELECT id FROM proposals WHERE committed=? ORDER BY id")?;
            let committed = stmt
                .query_map([head + 1], |row| row.get::<_, i64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if committed == expected {
                return Ok(head + 1);
            }
        }
        bail!("Version changed. Review the latest preview.");
    }
    let mut doc = version(&tx, head)?;
    let mut seen = HashSet::new();
    for id in ids {
        let (base, edits): (i64, String) = tx
            .query_row(
                "SELECT base,edits FROM proposals WHERE id=? AND committed IS NULL AND id NOT IN (SELECT proposal_id FROM dismissed)",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| anyhow::anyhow!("Suggestion no longer pending"))?;
        let original = version(&tx, base)?;
        for e in serde_json::from_str::<Vec<Edit>>(&edits)? {
            ensure!(
                seen.insert(e.target.clone()) && doc[&e.target] == original[&e.target],
                "Conflicting changes on {}. Review and select a single current suggestion.",
                e.target
            );
            doc[&e.target] = e.value;
        }
        tx.execute(
            "UPDATE proposals SET committed=? WHERE id=?",
            params![head + 1, id],
        )?;
        publish_replies(&tx, *id, head + 1)?;
        retire_draft_parents(&tx, *id)?;
    }
    validate_document(&doc)?;
    tx.execute(
        "INSERT INTO versions VALUES(?,?)",
        params![head + 1, doc.to_string()],
    )?;
    tx.commit()?;
    Ok(head + 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn stage(db: &mut Connection, author: &str, key: &str, value: Value) -> i64 {
        propose(
            db,
            author,
            key,
            if snapshot(db).unwrap().is_null() {
                0
            } else {
                1
            },
            vec![Edit {
                target: key.into(),
                value,
            }],
        )
        .unwrap()["proposal_id"]
            .as_i64()
            .unwrap()
    }
    #[test]
    fn opening_or_reading_a_chat_does_not_create_an_artifact() {
        let db = open(Path::new(":memory:")).unwrap();
        assert!(snapshot(&db).unwrap().is_null());
        assert!(snapshot_with_draft(&db, true).unwrap().is_null());
        let count: i64 = db
            .query_row("SELECT count(*) FROM versions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn reopening_a_comment_is_retryable_and_checks_the_resolution_version() -> Result<()> {
        let mut db = open(Path::new(":memory:"))?;
        let draft = create_document(&mut db, "You", "new", "Delivery", "Keep a retry log.")?;
        apply(&mut db, 1, &[draft["proposal_id"].as_i64().unwrap()])?;
        resolve_comment(&db, "retry-comment", 2)?;

        assert!(reopen_comment(&mut db, "retry-comment", 1).is_err());
        let resolved = snapshot(&db)?;
        assert_eq!(resolved["addressed_comments"][0]["version"], 2);
        assert_eq!(resolved["reopened_comments"], json!({}));

        reopen_comment(&mut db, "retry-comment", 2)?;
        reopen_comment(&mut db, "retry-comment", 2)?;
        let reopened = snapshot(&db)?;
        assert_eq!(reopened["addressed_comments"], json!([]));
        assert_eq!(reopened["reopened_comments"], json!({"retry-comment":2}));
        assert_eq!(committed_versions(&db)?, vec![2]);
        Ok(())
    }

    #[test]
    fn legacy_sample_is_hidden_but_an_unsaved_draft_or_a_real_edit_survives() {
        let mut db = open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO versions VALUES (1,?)",
            [delivery_template().to_string()],
        )
        .unwrap();
        assert!(snapshot(&db).unwrap().is_null());
        assert_eq!(snapshot_with_draft(&db, true).unwrap()["version"], 1);
        let id = stage(&mut db, "You", "email", json!("New label"));
        assert_eq!(snapshot(&db).unwrap()["initial_proposal_id"], id);
        apply(&mut db, 1, &[id]).unwrap();
        assert_eq!(snapshot(&db).unwrap()["fields"]["email"], "New label");
    }

    #[test]
    fn human_move_and_agent_label_commit_together_and_retry_returns_version() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let a = stage(&mut db, "You", "router_pos", json!([120, 140]));
        let b = stage(&mut db, "codex", "email_path", json!("Queued email"));
        assert_eq!(apply(&mut db, 1, &[a, b]).unwrap(), 2);
        assert_eq!(apply(&mut db, 1, &[b, a]).unwrap(), 2);
        assert!(apply(&mut db, 1, &[b]).is_err());
        let state = snapshot(&db).unwrap();
        assert_eq!(state["fields"]["router_pos"], json!([120, 140]));
        assert_eq!(state["fields"]["email_path"], "Queued email");
        assert_eq!(
            stage(&mut db, "codex", "email_path", json!("Queued email")),
            b
        );
        assert!(state["pending"].as_array().unwrap().is_empty());
    }
    #[test]
    fn document_creation_respects_versions_retries_and_dismissal() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let create = |db: &mut Connection, op: &str| {
            create_document(
                db,
                "codex",
                op,
                "Invoice scanner",
                "## Goals\nExtract totals.",
            )
        };
        let first = create(&mut db, "request-1").unwrap();
        assert_eq!(first, create(&mut db, "request-1").unwrap());
        assert!(create(&mut db, "competing-request").is_err());
        let id = first["proposal_id"].as_i64().unwrap();
        assert_eq!(snapshot(&db).unwrap()["artifact_id"], "document");
        dismiss(&db, id).unwrap();
        assert!(snapshot(&db).unwrap().is_null());
        let diagram = stage(&mut db, "You", "email", json!("Mail worker"));
        dismiss(&db, diagram).unwrap();
        let next = create(&mut db, "request-2").unwrap();
        let head = next["base_version_id"].as_i64().unwrap();
        assert!(head > 1);
        apply(&mut db, head, &[next["proposal_id"].as_i64().unwrap()]).unwrap();
        assert_eq!(snapshot(&db).unwrap()["fields"]["title"], "Invoice scanner");
        assert!(create(&mut db, "overwrite").is_err());
    }
    #[test]
    fn history_returns_only_applied_versions_and_keeps_older_content() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let draft = create_document(&mut db, "codex", "new-document", "Example", "First text")
            .unwrap()["proposal_id"]
            .as_i64()
            .unwrap();
        assert!(committed_versions(&db).unwrap().is_empty());
        assert!(committed_version(&db, 1).is_err());
        assert_eq!(apply(&mut db, 1, &[draft]).unwrap(), 2);
        let changes = propose(
            &mut db,
            "You",
            "revise",
            2,
            vec![Edit {
                target: "body".into(),
                value: json!("Changed text"),
            }],
        )
        .unwrap();
        assert_eq!(committed_versions(&db).unwrap(), vec![2]);
        assert!(committed_version(&db, 3).is_err());
        assert_eq!(
            apply(&mut db, 2, &[changes["proposal_id"].as_i64().unwrap()]).unwrap(),
            3
        );
        assert_eq!(committed_versions(&db).unwrap(), vec![3, 2]);
        assert_eq!(
            committed_version(&db, 2).unwrap()["fields"]["body"],
            "First text"
        );
        assert_eq!(
            committed_version(&db, 3).unwrap()["fields"]["body"],
            "Changed text"
        );
    }

    #[test]
    fn edits_replace_only_pending_human_suggestions_and_are_retryable() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let original = stage(&mut db, "You", "email_path", json!("First proposal"));
        let incoming = stage(
            &mut db,
            "codex",
            "webhook_path",
            json!("Keep this proposal"),
        );
        let edit = || {
            vec![Edit {
                target: "email_path".into(),
                value: json!("Second proposal"),
            }]
        };
        assert!(replace_suggestion(&mut db, "update", 1, edit(), incoming).is_err());

        let updated = replace_suggestion(&mut db, "update", 1, edit(), original).unwrap();
        let id = updated["proposal_id"].as_i64().unwrap();
        assert_ne!(id, original);
        assert_eq!(
            replace_suggestion(&mut db, "update", 1, edit(), original).unwrap(),
            updated
        );
        assert!(replace_suggestion(&mut db, "another-update", 1, edit(), original).is_err());
        assert!(apply(&mut db, 1, &[original]).is_err());
        assert_eq!(apply(&mut db, 1, &[incoming, id]).unwrap(), 2);
        assert!(replace_suggestion(&mut db, "after-commit", 1, edit(), id).is_err());
    }

    #[test]
    fn conflict_rolls_back_whole_batch_and_blocks_stale_overwrite() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let a = stage(&mut db, "You", "email", json!("One"));
        let b = stage(&mut db, "claude", "email", json!("Two"));
        assert!(apply(&mut db, 1, &[a, b]).is_err());
        assert_eq!(
            snapshot(&db).unwrap()["pending"].as_array().unwrap().len(),
            2
        );
        apply(&mut db, 1, &[b]).unwrap();
        assert!(apply(&mut db, 2, &[a]).is_err());
        assert_eq!(snapshot(&db).unwrap()["fields"]["email"], "Two");
        dismiss(&db, a).unwrap();
        dismiss(&db, a).unwrap();
        assert!(dismiss(&db, b).is_err());
        assert_eq!(stage(&mut db, "You", "email", json!("One")), a);
        assert!(snapshot(&db).unwrap()["pending"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(apply(&mut db, 2, &[a]).is_err());
    }
}
