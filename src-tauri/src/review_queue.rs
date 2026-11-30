use anyhow::{bail, ensure, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Range,
};

use crate::{
    diagram::{self, ElementChange},
    store::Edit,
};

#[derive(Clone)]
struct Change {
    target: String,
    range: Range<usize>,
    proposed_start: usize,
    before: Value,
    after: Value,
    element: Option<ElementChange>,
    boundary: Boundary,
    join_previous: Option<&'static str>,
}

struct Proposal {
    id: i64,
    author: String,
    base: i64,
    original: Value,
    changes: Vec<Change>,
}

type LineEdit<'a> = (Range<usize>, Vec<&'a str>);

pub(crate) fn line_edits<'a>(before: &[&'a str], after: &[&'a str]) -> Vec<LineEdit<'a>> {
    let prefix = before.iter().zip(after).take_while(|(a, b)| a == b).count();
    let suffix = before[prefix..]
        .iter()
        .rev()
        .zip(after[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let old = &before[prefix..before.len() - suffix];
    let new = &after[prefix..after.len() - suffix];
    if old.is_empty() && new.is_empty() {
        return vec![];
    }
    let width = new.len() + 1;
    // Bound memory and time when a proposal replaces a very large section.
    if old.is_empty() || new.is_empty() {
        return vec![(prefix..prefix + old.len(), new.to_vec())];
    }
    if (old.len() + 1).saturating_mul(width) > 1_000_000 {
        return myers_line_edits(prefix, old, new)
            .unwrap_or_else(|| vec![(prefix..prefix + old.len(), new.to_vec())]);
    }
    let mut common = vec![0u32; (old.len() + 1) * width];
    for i in (0..old.len()).rev() {
        for j in (0..new.len()).rev() {
            common[i * width + j] = if old[i] == new[j] {
                1 + common[(i + 1) * width + j + 1]
            } else {
                common[(i + 1) * width + j].max(common[i * width + j + 1])
            };
        }
    }
    let mut changes = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < old.len() || j < new.len() {
        if i < old.len() && j < new.len() && old[i] == new[j] {
            i += 1;
            j += 1;
            continue;
        }
        let (start, insert) = (i, j);
        while i < old.len() || j < new.len() {
            if i < old.len() && j < new.len() && old[i] == new[j] {
                break;
            }
            if j == new.len()
                || (i < old.len() && common[(i + 1) * width + j] >= common[i * width + j + 1])
            {
                i += 1;
            } else {
                j += 1;
            }
        }
        changes.push((prefix + start..prefix + i, new[insert..j].to_vec()));
    }
    changes
}

fn myers_step(
    prev: &[i32],
    d: usize,
    k: isize,
    n: usize,
    m: usize,
) -> Option<(bool, usize, usize)> {
    const INVALID: i32 = -1;
    let d_isize = d as isize;
    let prev_offset = (d - 1) as isize;
    let right_x = if k > -d_isize {
        let px = prev[(k - 1 + prev_offset) as usize];
        (px != INVALID && (px as usize) < n).then_some(px as usize + 1)
    } else {
        None
    };
    let down_x = if k < d_isize {
        let px = prev[(k + 1 + prev_offset) as usize];
        if px != INVALID {
            let py = px as isize - (k + 1);
            (py >= 0 && (py as usize) < m).then_some(px as usize)
        } else {
            None
        }
    } else {
        None
    };
    match (right_x, down_x) {
        (None, None) => None,
        (Some(rx), None) => Some((false, rx - 1, (rx as isize - k) as usize)),
        (None, Some(dx)) => Some((true, dx, (dx as isize - (k + 1)) as usize)),
        (Some(rx), Some(dx)) => {
            if rx <= dx {
                Some((true, dx, (dx as isize - (k + 1)) as usize))
            } else {
                Some((false, rx - 1, (rx as isize - k) as usize))
            }
        }
    }
}

fn myers_line_edits<'a>(
    prefix: usize,
    old: &[&'a str],
    new: &[&'a str],
) -> Option<Vec<LineEdit<'a>>> {
    const MAX_D: usize = 1000;
    const INVALID: i32 = -1;
    let n = old.len();
    let m = new.len();
    let max_d = MAX_D.min(n + m);
    let mut trace: Vec<Vec<i32>> = Vec::new();
    let mut found_d = None;

    for d in 0..=max_d {
        let mut curr = vec![INVALID; 2 * d + 1];
        let d_isize = d as isize;
        let mut k = -d_isize;
        while k <= d_isize {
            let start = if d == 0 {
                Some((0usize, 0usize))
            } else {
                myers_step(&trace[d - 1], d, k, n, m).map(|(go_down, px, py)| {
                    if go_down {
                        (px, py + 1)
                    } else {
                        (px + 1, py)
                    }
                })
            };
            if let Some((mut x, mut y)) = start {
                while x < n && y < m && old[x] == new[y] {
                    x += 1;
                    y += 1;
                }
                curr[(k + d_isize) as usize] = x as i32;
                if x == n && y == m {
                    found_d = Some(d);
                    break;
                }
            }
            k += 2;
        }
        trace.push(curr);
        if found_d.is_some() {
            break;
        }
    }

    let final_d = found_d?;
    let mut ops = Vec::with_capacity(final_d);
    let mut x = n;
    let mut y = m;
    for d in (1..=final_d).rev() {
        let k = x as isize - y as isize;
        let (go_down, prev_x, prev_y) = myers_step(&trace[d - 1], d, k, n, m)?;
        let (mid_x, mid_y) = if go_down {
            (prev_x, prev_y + 1)
        } else {
            (prev_x + 1, prev_y)
        };
        while x > mid_x && y > mid_y {
            x -= 1;
            y -= 1;
        }
        ops.push((prev_x, mid_x, prev_y, mid_y));
        x = prev_x;
        y = prev_y;
    }
    ops.reverse();

    let mut changes: Vec<LineEdit<'a>> = Vec::new();
    for (o_start, o_end, n_start, n_end) in ops {
        if let Some((last_range, last_insert)) = changes.last_mut() {
            if last_range.end == prefix + o_start {
                last_range.end = prefix + o_end;
                last_insert.extend_from_slice(&new[n_start..n_end]);
                continue;
            }
        }
        changes.push((
            prefix + o_start..prefix + o_end,
            new[n_start..n_end].to_vec(),
        ));
    }
    Some(changes)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Boundary {
    Prose,
    Diagram,
    BesideDiagram,
}

struct BodyEdit<'a> {
    range: Range<usize>,
    insert: Vec<&'a str>,
    boundary: Boundary,
    join_previous: Option<&'static str>,
}

impl<'a> BodyEdit<'a> {
    fn prose(range: Range<usize>, insert: Vec<&'a str>) -> Self {
        Self {
            range,
            insert,
            boundary: Boundary::Prose,
            join_previous: None,
        }
    }

    fn inserted_lines(&self) -> usize {
        self.insert.iter().map(|unit| line_count(unit)).sum()
    }
}

fn line_ending(text: &str) -> Option<&'static str> {
    if text.ends_with("\r\n") {
        Some("\r\n")
    } else {
        text.ends_with('\n').then_some("\n")
    }
}

fn body_edits<'a>(before: &'a str, after: &'a str, markdown: bool) -> Vec<BodyEdit<'a>> {
    if !markdown {
        return line_edits(
            &before.split_inclusive('\n').collect::<Vec<_>>(),
            &after.split_inclusive('\n').collect::<Vec<_>>(),
        )
        .into_iter()
        .map(|(range, insert)| BodyEdit::prose(range, insert))
        .collect();
    }
    let old = diagram::review_units(before);
    let new = diagram::review_units(after);
    let mut anchors = diagram::review_anchors(&old, &new);
    anchors.push((old.len(), new.len()));
    let old: Vec<_> = old.into_iter().map(|(text, _)| text).collect();
    let new: Vec<_> = new.into_iter().map(|(text, _)| text).collect();

    // A surviving diagram ID is a boundary between prose edits, even when its
    // own content changed. The queue addresses the resulting chunks by line.
    let mut offsets = Vec::with_capacity(old.len() + 1);
    offsets.push(0);
    for unit in &old {
        offsets.push(offsets.last().unwrap() + line_count(unit));
    }
    let mut edits = Vec::new();
    let (mut old_start, mut new_start) = (0, 0);
    for (i, j) in anchors {
        edits.extend(
            line_edits(&old[old_start..i], &new[new_start..j])
                .into_iter()
                .map(|(range, insert)| {
                    let beside_diagram = range.is_empty()
                        && ((range.start == 0 && old_start > 0)
                            || (range.start == i - old_start && i < old.len()));
                    let mut edit = BodyEdit::prose(
                        offsets[old_start + range.start]..offsets[old_start + range.end],
                        insert,
                    );
                    if beside_diagram {
                        edit.boundary = Boundary::BesideDiagram;
                    }
                    edit
                }),
        );
        if i < old.len() {
            let mut replacement = new[j];
            // Adding prose after an unterminated closing fence first ends its
            // last line. Give that separator to the append, not the diagram.
            let join = if i + 1 == old.len() && line_ending(old[i]).is_none() {
                line_ending(replacement)
            } else {
                None
            };
            if let Some(ending) = join {
                replacement = replacement.strip_suffix(ending).unwrap();
            }
            if old[i] != replacement {
                edits.push(BodyEdit {
                    range: offsets[i]..offsets[i + 1],
                    insert: vec![replacement],
                    boundary: Boundary::Diagram,
                    join_previous: None,
                });
            }
            if join.is_some() {
                let end = offsets[i + 1];
                edits.push(BodyEdit {
                    boundary: Boundary::BesideDiagram,
                    join_previous: join,
                    ..BodyEdit::prose(end..end, new[j + 1..].to_vec())
                });
                break;
            }
        }
        old_start = i + 1;
        new_start = j + 1;
    }
    edits
}

fn line_count(text: &str) -> usize {
    text.split_inclusive('\n').count()
}

fn snapshot(db: &Connection, doc_id: &str, id: i64) -> Result<Value> {
    let encoded: String = db.query_row(
        "SELECT doc FROM doc_versions WHERE doc_id = ? AND version = ?",
        params![doc_id, id],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(&encoded)?)
}

fn changes(original: &Value, edits: Vec<Edit>) -> Vec<Change> {
    let mut changes = Vec::new();
    for Edit { target, value } in edits {
        let before = &original[&target];
        if before == &value {
            continue;
        }
        if let (Some(old), Some(new)) = (before.as_str(), value.as_str()) {
            if target == "body" && !old.is_empty() {
                let lines = old.split_inclusive('\n').collect::<Vec<_>>();
                let mut removed = 0;
                let mut added = 0;
                for edit in body_edits(old, new, original.get("title").is_some()) {
                    let proposed_start = edit.range.start - removed + added;
                    removed += edit.range.len();
                    added += edit.inserted_lines();
                    let before = lines[edit.range.clone()].concat();
                    let after = edit.insert.concat();
                    let change = Change {
                        target: target.clone(),
                        before: json!(before),
                        after: json!(after),
                        range: edit.range,
                        proposed_start,
                        element: None,
                        boundary: edit.boundary,
                        join_previous: edit.join_previous,
                    };
                    if let Some(elements) = diagram::element_changes(&before, &after) {
                        let split = elements.len() > 1;
                        let individual = elements
                            .into_iter()
                            .map(|element| {
                                let after = if split {
                                    element.apply(&before)?
                                } else {
                                    after.clone()
                                };
                                Ok(Change {
                                    after: json!(after),
                                    element: Some(element),
                                    ..change.clone()
                                })
                            })
                            .collect::<Result<Vec<_>>>();
                        if let Ok(individual) = individual {
                            changes.extend(individual);
                            continue;
                        }
                    }
                    changes.push(change);
                }
                continue;
            }
        }
        changes.push(Change {
            target,
            range: 0..0,
            proposed_start: 0,
            before: before.clone(),
            after: value,
            element: None,
            boundary: Boundary::Prose,
            join_previous: None,
        });
    }
    changes
}

fn pending(db: &Connection, doc_id: &str) -> Result<Vec<Proposal>> {
    let mut stmt = db.prepare(
        "SELECT id, author, base, edits FROM doc_proposals WHERE doc_id = ? AND committed IS NULL
        AND id NOT IN (SELECT proposal_id FROM doc_dismissed) ORDER BY id",
    )?;
    let rows = stmt.query_map([doc_id], |row| {
        Ok((
            row.get(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut proposals = Vec::new();
    for row in rows {
        let (id, author, base, edits) = row?;
        let original = snapshot(db, doc_id, base)?;
        let changes = changes(&original, serde_json::from_str(&edits)?);
        proposals.push(Proposal {
            id,
            author,
            base,
            original,
            changes,
        });
    }
    Ok(proposals)
}

fn patches_overlap(
    a: &Range<usize>,
    a_boundary: Boundary,
    b: &Range<usize>,
    b_boundary: Boundary,
) -> bool {
    if a.is_empty() || b.is_empty() {
        let (point, other, point_boundary, other_boundary) = if a.is_empty() {
            (a.start, b, a_boundary, b_boundary)
        } else {
            (b.start, a, b_boundary, a_boundary)
        };
        if point_boundary == Boundary::BesideDiagram && other_boundary == Boundary::Diagram {
            other.start < point && point < other.end
        } else {
            other.start <= point && point <= other.end
        }
    } else {
        a.start < b.end && b.start < a.end
    }
}

enum Review {
    Ready(Change),
    Replace(Change),
    Applied(usize),
    Conflict,
}

fn resolve(change: &Change, original: &Value, current: &Value) -> Review {
    let old = &original[&change.target];
    let head = &current[&change.target];
    if old == head {
        return Review::Ready(change.clone());
    }
    let mut resolved = change.clone();
    if let Some(element) = &change.element {
        let Some((range, fence, current_value)) = element.read(head.as_str().unwrap()) else {
            return Review::Conflict;
        };
        if current_value == element.after {
            return Review::Applied(range.start);
        }
        resolved.range = range;
        resolved.before = json!(fence);
        let Ok(after) = element.apply(fence) else {
            return Review::Conflict;
        };
        resolved.after = json!(after);
        resolved
            .element
            .as_mut()
            .unwrap()
            .before
            .clone_from(&current_value);
        return if current_value == element.before {
            Review::Ready(resolved)
        } else {
            Review::Replace(resolved)
        };
    }
    if change.target != "body" || old == "" {
        if head == &change.after {
            return Review::Applied(0);
        }
        resolved.before = head.clone();
        if change.target == "body" {
            resolved.range = 0..head.as_str().unwrap().split_inclusive('\n').count();
        }
        return Review::Replace(resolved);
    }
    let (old, head) = (old.as_str().unwrap(), head.as_str().unwrap());
    let after = head.split_inclusive('\n').collect::<Vec<_>>();
    let mut start = change.range.start;
    let mut len = change.range.len();
    let mut overlaps = false;
    for edit in body_edits(old, head, current.get("title").is_some()) {
        let inserted = edit.inserted_lines();
        let range = edit.range;
        if patches_overlap(&range, edit.boundary, &change.range, change.boundary) {
            // A larger current edit may include text outside this proposal.
            if range.start < change.range.start || range.end > change.range.end {
                return Review::Conflict;
            }
            len = len + inserted - range.len();
            overlaps = true;
        } else if range.end <= change.range.start {
            start = start + inserted - range.len();
        }
    }
    resolved.range = start..start + len;
    if !overlaps {
        if change.boundary == Boundary::Diagram {
            let current_fence = after[resolved.range.clone()].concat();
            if let Some(ending) = line_ending(&current_fence) {
                if current_fence.strip_suffix(ending) == change.before.as_str() {
                    resolved.before = json!(current_fence);
                    resolved.after = json!(format!("{}{ending}", change.after.as_str().unwrap()));
                }
            }
        }
        return Review::Ready(resolved);
    }
    if change.join_previous.is_some()
        && change.after == ""
        && start
            .checked_sub(1)
            .and_then(|index| after.get(index))
            .is_some_and(|line| line.ends_with('\n'))
    {
        return Review::Applied(start);
    }
    resolved.before = json!(after[resolved.range.clone()].concat());
    if resolved.before == resolved.after {
        return Review::Applied(resolved.range.start);
    }
    Review::Replace(resolved)
}

#[allow(dead_code)]
pub fn list(db: &Connection) -> Result<Value> {
    list_doc(db, crate::store::DEFAULT_DOC)
}

pub fn list_doc(db: &Connection, doc_id: &str) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let head: Option<i64> = tx.query_row(
        "SELECT max(version) FROM doc_versions WHERE doc_id = ?",
        [doc_id],
        |row| row.get(0),
    )?;
    let Some(head) = head else {
        return Ok(json!({"head":null,"changes":[]}));
    };
    let current = snapshot(&tx, doc_id, head)?;
    let initial = current["title"] == "" && current["body"] == "";
    let mut rows = Vec::new();
    for proposal in pending(&tx, doc_id)? {
        let draft = if initial {
            crate::store::draft_parent(&tx, proposal.id)?
                .map(|id| {
                    Ok::<_, anyhow::Error>((id, crate::store::draft_fields_in(&tx, doc_id, id)?))
                })
                .transpose()?
        } else {
            None
        };
        for (index, change) in proposal.changes.iter().enumerate() {
            let (status, resolved, start) = match resolve(change, &proposal.original, &current) {
                Review::Ready(edit) => ("ready", Some(edit), change.range.start),
                Review::Replace(edit) => ("replace", Some(edit), change.range.start),
                Review::Applied(start) => ("applied", None, start),
                Review::Conflict => ("conflict", None, change.range.start),
            };
            let mut row = json!({
                "proposal":proposal.id,"index":index,"author":proposal.author,"target":change.target,
                "line":(change.target=="body").then(|| resolved.as_ref().map_or(start, |edit| edit.range.start)+1),
                "proposed_start":(change.target=="body").then_some(change.proposed_start),
                "base_version":proposal.base,
                "label_target":change.element.as_ref().filter(|edit| !edit.is_position()).map(|edit| &edit.target),
                "position_target":change.element.as_ref().filter(|edit| edit.is_position()).map(|edit| &edit.target),
                "diagram":change.boundary == Boundary::Diagram,
                "diagram_adjacent":change.boundary == Boundary::BesideDiagram,
                "range":resolved.as_ref().filter(|_| change.target=="body" && current["body"]!="")
                    .map(|change|[change.range.start,change.range.end]),
                "status":status,
                "initial":initial,
            });
            if status != "applied" {
                row["before"] = resolved.as_ref().unwrap_or(change).before.clone();
                row["after"] = resolved.as_ref().unwrap_or(change).after.clone();
            }
            if let Some((id, fields)) = &draft {
                row["draft_parent"] = json!(id);
                row["draft_before"] = fields[&change.target].clone();
                row["draft_diff"] = json!(changes(
                    fields,
                    vec![Edit {
                        target: change.target.clone(),
                        value: change.after.clone(),
                    }]
                )
                .into_iter()
                .map(|edit| json!({"before":edit.before,"after":edit.after,
                    "start":edit.range.start,"proposed_start":edit.proposed_start}))
                .collect::<Vec<_>>());
            }
            rows.push(row);
        }
    }
    Ok(json!({"head":head,"changes":rows}))
}

fn apply_changes(current: &mut Value, changes: Vec<Change>) -> Result<()> {
    let mut fields = BTreeMap::<String, Vec<Change>>::new();
    for change in changes {
        fields
            .entry(change.target.clone())
            .or_default()
            .push(change);
    }
    for (target, mut changes) in fields {
        if target != "body" || current[&target] == "" {
            ensure!(
                changes.len() == 1,
                "Accepted changes overlap on {target}. Select one change."
            );
            current[&target] = changes.pop().unwrap().after;
            continue;
        }
        // Reverse application replaces a fence before inserting at its start.
        changes.sort_by_key(|change| (change.range.start, !change.range.is_empty()));
        for (i, change) in changes.iter().enumerate() {
            for other in &changes[i + 1..] {
                if other.range.start > change.range.end {
                    break;
                }
                if let (Some(a), Some(b)) = (&change.element, &other.element) {
                    if !a.overlaps(b) {
                        continue;
                    }
                }
                ensure!(
                    !patches_overlap(&change.range, change.boundary, &other.range, other.boundary),
                    "Accepted text changes overlap. Select one change in that section."
                );
            }
        }
        let mut lines = current[&target]
            .as_str()
            .unwrap()
            .split_inclusive('\n')
            .map(str::to_owned)
            .collect::<Vec<_>>();
        for change in changes.into_iter().rev() {
            let current_text = lines.get(change.range.clone()).map(|text| text.concat());
            let stale = "The text changed while you were reviewing. Review the current version before committing.";
            let current_text = current_text.ok_or_else(|| anyhow::anyhow!(stale))?;
            let after = if change.before == current_text {
                change.after.as_str().unwrap().to_owned()
            } else if let Some(element) = change.element {
                ensure!(
                    element
                        .read(&current_text)
                        .is_some_and(|(_, _, current_value)| current_value == element.before),
                    "{stale}"
                );
                element.apply(&current_text)?
            } else {
                bail!("{stale}");
            };
            let after = if let Some(ending) = change.join_previous.filter(|_| {
                change
                    .range
                    .start
                    .checked_sub(1)
                    .and_then(|index| lines.get(index))
                    .is_some_and(|line| !line.ends_with('\n'))
            }) {
                format!("{ending}{after}")
            } else {
                after
            };
            lines.splice(change.range, after.split_inclusive('\n').map(str::to_owned));
        }
        current[&target] = json!(lines.concat());
    }
    Ok(())
}

pub fn compare_versions(db: &Connection, doc_id: &str, from: i64, to: i64) -> Result<Value> {
    let before = crate::store::committed_version_in(db, doc_id, from)?;
    let after = crate::store::committed_version_in(db, doc_id, to)?;
    let edits = after["fields"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(target, _)| target.as_str() != "repo_markdown")
        .map(|(target, value)| Edit {
            target: target.clone(),
            value: value.clone(),
        })
        .collect();
    let differences = changes(&before["fields"], edits)
        .into_iter()
        .map(|change| json!({
            "target":change.target,"line":change.range.start+1,"before":change.before,"after":change.after,
        }))
        .collect::<Vec<_>>();
    Ok(json!({"from":from,"to":to,"changes":differences}))
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub struct Pick {
    proposal: i64,
    index: usize,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    replace: bool,
}

#[allow(dead_code)]
pub fn commit(db: &mut Connection, head: i64, operation: &str, picks: Vec<Pick>) -> Result<i64> {
    commit_doc(db, crate::store::DEFAULT_DOC, head, operation, picks, None)
}

pub fn commit_doc(
    db: &mut Connection,
    doc_id: &str,
    head: i64,
    operation: &str,
    picks: Vec<Pick>,
    revision_note: Option<&str>,
) -> Result<i64> {
    ensure!(!picks.is_empty(), "Accept at least one change.");
    ensure!(
        !operation.is_empty() && operation.len() <= 200,
        "Supply a commit operation ID."
    );
    let note = revision_note.map(str::trim).filter(|note| !note.is_empty());
    ensure!(
        note.is_none_or(|note| note.chars().count() <= 500 && !note.contains('\0')),
        "Use a revision note of up to 500 characters."
    );
    let encoded = if let Some(note) = note {
        json!({"picks":picks,"note":note}).to_string()
    } else {
        serde_json::to_string(&picks)?
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some((base, edits, version)) = tx
        .query_row(
            "SELECT base, picks, version FROM doc_review_commits WHERE doc_id = ? AND operation = ?",
            params![doc_id, operation],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?
    {
        ensure!(
            base == head && edits == encoded,
            "Commit operation ID already used."
        );
        return Ok(version);
    }
    let current: i64 = tx.query_row(
        "SELECT max(version) FROM doc_versions WHERE doc_id = ?",
        [doc_id],
        |row| row.get(0),
    )?;
    ensure!(
        current == head,
        "The document version changed. Review the current diff before committing."
    );
    let mut document = snapshot(&tx, doc_id, head)?;
    let mut selected = BTreeMap::new();
    for pick in picks {
        ensure!(
            selected
                .insert((pick.proposal, pick.index), pick.replace)
                .is_none(),
            "A change was selected more than once."
        );
    }
    let mut applying = Vec::new();
    let mut remainder = Vec::new();
    for proposal in pending(&tx, doc_id)? {
        let mut touched = false;
        let mut rest = Vec::new();
        for (index, change) in proposal.changes.into_iter().enumerate() {
            if let Some(replace) = selected.remove(&(proposal.id, index)) {
                touched = true;
                let change = match resolve(&change, &proposal.original, &document) {
                    Review::Ready(change) if !replace => change,
                    Review::Replace(change) if replace => change,
                    _ => bail!("This diff changed. Review the current changes before committing."),
                };
                applying.push(change);
            } else {
                rest.push(change);
            }
        }
        if touched {
            remainder.push((
                proposal.id,
                proposal.author,
                proposal.base,
                proposal.original,
                rest,
            ));
        }
    }
    ensure!(
        selected.is_empty(),
        "Some selected changes are no longer pending."
    );
    apply_changes(&mut document, applying)?;
    crate::store::validate_document(&document)?;
    let version = head + 1;
    tx.execute(
        "INSERT INTO doc_versions(doc_id, version, doc, is_repo_revision) VALUES (?, ?, ?, 0)",
        params![doc_id, version, document.to_string()],
    )?;
    if let Some(note) = note {
        tx.execute(
            "INSERT INTO doc_revision_notes(doc_id, version, note) VALUES (?, ?, ?)",
            params![doc_id, version, note],
        )?;
    }
    for (id, author, base, original, rest) in remainder {
        tx.execute(
            "UPDATE doc_proposals SET committed = ? WHERE id = ?",
            params![version, id],
        )?;
        retain_unreviewed(
            &tx,
            doc_id,
            version,
            PendingRemainder {
                id,
                author,
                base,
                original,
                changes: rest,
            },
        )?;
    }
    tx.execute(
        "INSERT INTO doc_review_commits(doc_id, operation, base, picks, version) VALUES (?, ?, ?, ?, ?)",
        params![doc_id, operation, head, encoded, version],
    )?;
    crate::store::touch_document(&tx, doc_id, document["title"].as_str())?;
    tx.commit()?;
    Ok(version)
}

struct PendingRemainder {
    id: i64,
    author: String,
    base: i64,
    original: Value,
    changes: Vec<Change>,
}

fn retain_unreviewed(
    tx: &Transaction,
    doc_id: &str,
    version: i64,
    remainder: PendingRemainder,
) -> Result<()> {
    let PendingRemainder {
        id,
        author,
        base,
        original,
        changes,
    } = remainder;
    if changes.is_empty() {
        crate::store::publish_replies(tx, id, version)?;
        crate::store::retire_draft_parents(tx, id)?;
        return Ok(());
    }
    let targets = changes
        .iter()
        .map(|change| change.target.clone())
        .collect::<BTreeSet<_>>();
    let latest = snapshot(tx, doc_id, version)?;
    if changes
        .iter()
        .all(|change| matches!(resolve(change, &original, &latest), Review::Applied(_)))
    {
        crate::store::publish_replies(tx, id, version)?;
        crate::store::retire_draft_parents(tx, id)?;
        return Ok(());
    }
    let rebased = changes
        .iter()
        .map(|change| match resolve(change, &original, &latest) {
            Review::Ready(change) => Some(change),
            _ => None,
        })
        .collect::<Option<Vec<_>>>();
    // Keep conflicting leftovers intact so the queue can explain the overlap.
    let (base, mut fields, changes) = match rebased {
        Some(changes) => (version, latest, changes),
        None => (base, original, changes),
    };
    apply_changes(&mut fields, changes)?;
    let edits = targets
        .into_iter()
        .map(|target| Edit {
            value: fields[&target].clone(),
            target,
        })
        .collect::<Vec<_>>();
    tx.execute(
        "INSERT INTO doc_proposals(doc_id, author, op, base, edits) VALUES (?, ?, ?, ?, ?)",
        params![
            doc_id,
            author,
            format!("workspace-review-remainder:{id}:{version}"),
            base,
            serde_json::to_string(&edits)?
        ],
    )?;
    tx.execute(
        "INSERT INTO doc_proposal_replies(proposal_id, comment_id, reply)
         SELECT ?, comment_id, reply FROM doc_proposal_replies WHERE proposal_id = ?",
        params![tx.last_insert_rowid(), id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    fn edit(target: &str, value: &str) -> Edit {
        Edit {
            target: target.to_owned(),
            value: json!(value),
        }
    }

    #[test]
    fn revision_notes_are_optional_scoped_and_idempotent_and_versions_compare() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let creation = store::create_document(&mut db, "You", "new", "Delivery", "Keep.\nOld.\n")?;
        let original = creation["proposal_id"].as_i64().unwrap();
        store::apply(&mut db, 1, &[original])?;
        let receipt = store::propose(
            &mut db,
            "You",
            "revise",
            2,
            vec![edit("body", "Keep.\nNew.\n")],
        )?;
        let pick = Pick {
            proposal: receipt["proposal_id"].as_i64().unwrap(),
            index: 0,
            replace: false,
        };
        let note = Some("  Set the rollout window.  ");
        assert_eq!(
            commit_doc(&mut db, store::DEFAULT_DOC, 2, "note", vec![pick], note)?,
            3
        );
        assert_eq!(
            commit_doc(&mut db, store::DEFAULT_DOC, 2, "note", vec![pick], note)?,
            3
        );
        assert!(commit_doc(
            &mut db,
            store::DEFAULT_DOC,
            2,
            "note",
            vec![pick],
            Some("Different")
        )
        .is_err());
        assert_eq!(
            store::version_history_in(&db, store::DEFAULT_DOC)?,
            json!([{"version":3,"note":"Set the rollout window."},{"version":2,"note":null}])
        );
        assert_eq!(store::version_history_in(&db, "unrelated")?, json!([]));
        assert!(compare_versions(&db, "unrelated", 2, 3).is_err());
        assert_eq!(
            compare_versions(&db, store::DEFAULT_DOC, 2, 3)?["changes"],
            json!([{"target":"body","line":2,"before":"Old.\n","after":"New.\n"}])
        );
        assert_eq!(
            compare_versions(&db, store::DEFAULT_DOC, 3, 2)?["changes"],
            json!([{"target":"body","line":2,"before":"New.\n","after":"Old.\n"}])
        );
        Ok(())
    }

    #[test]
    fn partial_review_leaves_other_hunks_pending_and_commit_is_idempotent() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let receipt =
            store::create_document(&mut db, "codex", "create", "Delivery", "one\nkeep\nthree\n")?;
        let id = receipt["proposal_id"].as_i64().unwrap();
        assert_eq!(store::apply(&mut db, 1, &[id])?, 2);
        let receipt = store::propose(
            &mut db,
            "codex",
            "two-edits",
            2,
            vec![edit("body", "first\nkeep\nthird\n")],
        )?;
        let id = receipt["proposal_id"].as_i64().unwrap();
        assert_eq!(list(&db)?["changes"].as_array().unwrap().len(), 2);
        let picks = vec![Pick {
            proposal: id,
            index: 0,
            replace: false,
        }];
        assert_eq!(commit(&mut db, 2, "commit-first", picks.clone())?, 3);
        assert_eq!(commit(&mut db, 2, "commit-first", picks)?, 3);
        assert_eq!(
            snapshot(&db, store::DEFAULT_DOC, 3)?["body"],
            "first\nkeep\nthree\n"
        );
        let pending = list(&db)?;
        let remainder = pending["changes"].as_array().unwrap();
        assert_eq!(remainder.len(), 1);
        assert_eq!(remainder[0]["after"], "third\n");
        let after_partial = store::snapshot(&db)?;
        assert_eq!(after_partial["pending"][0]["base"], 3);
        assert_eq!(
            after_partial["pending"][0]["edits"][0]["value"],
            "first\nkeep\nthird\n"
        );
        let proposal = remainder[0]["proposal"].as_i64().unwrap();
        assert_eq!(
            commit(
                &mut db,
                3,
                "commit-rest",
                vec![Pick {
                    proposal,
                    index: 0,
                    replace: false
                }]
            )?,
            4
        );
        assert_eq!(
            snapshot(&db, store::DEFAULT_DOC, 4)?["body"],
            "first\nkeep\nthird\n"
        );
        assert_eq!(store::committed_versions(&db)?, vec![4, 3, 2]);
        Ok(())
    }

    const REVIEW_FENCE: &str = concat!(
        "```workspace-diagram\n",
        r#"{"id":"flow","nodes":[{"id":"a","label":"Start"},{"id":"b","label":"Finish"}],"edges":[{"id":"next","from":"a","to":"b"}]}"#,
        "\n```"
    );

    fn stage_body(db: &mut Connection, statements: (&str, &str, &str)) -> Result<Pick> {
        let (author, name, body) = statements;
        let proposal = store::propose(db, author, name, 2, vec![edit("body", body)])?;
        Ok(Pick {
            proposal: proposal["proposal_id"].as_i64().unwrap(),
            index: 0,
            replace: false,
        })
    }

    #[test]
    fn diagram_move_and_adjacent_prose_apply_or_rebase_in_both_orders() -> Result<()> {
        for (ending, separator) in [("", "\n"), ("\n", "\n"), ("\r\n", "\r\n")] {
            for prose_first in [false, true] {
                for individually in [false, true] {
                    let fence = REVIEW_FENCE.replace('\n', separator);
                    let original =
                        "Unrelated intro — keep.\n\n".replace('\n', separator) + &fence + ending;
                    let moved = original.replace(
                        r#""label":"Start""#,
                        r#""label":"Start","position":[145,85]"#,
                    );
                    let section = format!(
                        "{separator}## Rollout validation{separator}{separator}Watch completion.{separator}"
                    );
                    let join = if ending.is_empty() { separator } else { "" };
                    let prose = format!("{original}{join}{section}");
                    let expected = format!("{moved}{join}{section}");
                    let mut db = store::open(Path::new(":memory:"))?;
                    let draft =
                        store::create_document(&mut db, "codex", "new", "Delivery", &original)?;
                    store::apply(&mut db, 1, &[draft["proposal_id"].as_i64().unwrap()])?;
                    let variants = [
                        ("You", "move", moved.as_str()),
                        ("codex", "prose", prose.as_str()),
                    ];
                    let [first, second] = if prose_first {
                        [variants[1], variants[0]]
                    } else {
                        variants
                    };
                    let first = stage_body(&mut db, first)?;
                    let second = stage_body(&mut db, second)?;
                    let listed = list(&db)?;
                    let changes = listed["changes"].as_array().unwrap();
                    assert_eq!(changes.len(), 2, "{listed}");
                    assert!(changes.iter().all(|change| change["status"] == "ready"));
                    let prose = changes
                        .iter()
                        .find(|change| change["author"] == "codex")
                        .unwrap();
                    assert_eq!(prose["after"], section);
                    assert_eq!(prose["diagram"], false);
                    assert_eq!(prose["diagram_adjacent"], true);
                    let node = changes
                        .iter()
                        .find(|change| change["author"] == "You")
                        .unwrap();
                    assert_eq!(node["position_target"]["element_id"], "a");
                    assert_eq!(node["diagram"], true);
                    let version = if individually {
                        assert_eq!(commit(&mut db, 2, "one", vec![first])?, 3);
                        assert_eq!(list(&db)?["changes"][0]["status"], "ready");
                        commit(&mut db, 3, "other", vec![second])?
                    } else {
                        commit(&mut db, 2, "together", vec![first, second])?
                    };
                    assert_eq!(
                        snapshot(&db, store::DEFAULT_DOC, version)?["body"],
                        expected
                    );
                    assert!(list(&db)?["changes"].as_array().unwrap().is_empty());
                }
            }
        }
        Ok(())
    }

    #[test]
    fn a_diagram_replacement_and_prose_at_its_start_commit_without_order_dependence() -> Result<()>
    {
        let original = format!("{REVIEW_FENCE}\n");
        let graph = original.replace(
            r#""edges":[{"id":"next","from":"a","to":"b"}]"#,
            r#""edges":[]"#,
        );
        let intro = "## New introduction\n\n";
        for prose_first in [false, true] {
            let mut db = store::open(Path::new(":memory:"))?;
            let draft = store::create_document(&mut db, "codex", "new", "Delivery", &original)?;
            store::apply(&mut db, 1, &[draft["proposal_id"].as_i64().unwrap()])?;
            let with_intro = format!("{intro}{original}");
            let variants = [
                ("You", "graph", graph.as_str()),
                ("codex", "intro", with_intro.as_str()),
            ];
            let [first, second] = if prose_first {
                [variants[1], variants[0]]
            } else {
                variants
            };
            let first = stage_body(&mut db, first)?;
            let second = stage_body(&mut db, second)?;
            assert_eq!(commit(&mut db, 2, "together", vec![first, second])?, 3);
            assert_eq!(
                snapshot(&db, store::DEFAULT_DOC, 3)?["body"],
                format!("{intro}{graph}")
            );
        }
        Ok(())
    }

    #[test]
    fn competing_positions_and_same_boundary_prose_still_require_a_choice() -> Result<()> {
        let original = REVIEW_FENCE;
        let mut db = store::open(Path::new(":memory:"))?;
        let draft = store::create_document(&mut db, "codex", "new", "Delivery", original)?;
        store::apply(&mut db, 1, &[draft["proposal_id"].as_i64().unwrap()])?;
        let first_move = original.replace(
            r#""label":"Start""#,
            r#""label":"Start","position":[120,35]"#,
        );
        let second_move = original.replace(
            r#""label":"Start""#,
            r#""label":"Start","position":[200,95]"#,
        );
        let first = stage_body(&mut db, ("You", "first-move", first_move.as_str()))?;
        let second = stage_body(&mut db, ("codex", "second-move", second_move.as_str()))?;
        assert!(commit(&mut db, 2, "overlapping-moves", vec![first, second]).is_err());
        let wrapped = format!("````md\n{original}\n````");
        let wraps_graph = stage_body(&mut db, ("codex", "wraps", wrapped.as_str()))?;
        assert!(commit(&mut db, 2, "wraps-graph", vec![first, wraps_graph]).is_err());
        store::dismiss(&db, wraps_graph.proposal)?;
        let first_prose = format!("{original}\n\nFirst section.\n");
        let second_prose = format!("{original}\n\nSecond section.\n");
        let first_prose_pick = stage_body(&mut db, ("You", "first-prose", first_prose.as_str()))?;
        let second_prose_pick =
            stage_body(&mut db, ("codex", "second-prose", second_prose.as_str()))?;
        assert!(commit(
            &mut db,
            2,
            "overlapping-prose",
            vec![first_prose_pick, second_prose_pick]
        )
        .is_err());
        assert_eq!(
            commit(&mut db, 2, "first-prose", vec![first_prose_pick])?,
            3
        );
        let listed = list(&db)?;
        assert_eq!(
            listed["changes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|change| change["proposal"] == second_prose_pick.proposal)
                .unwrap()["status"],
            "replace"
        );
        let replacement = Pick {
            replace: true,
            ..second_prose_pick
        };
        assert_eq!(commit(&mut db, 3, "replace-prose", vec![replacement])?, 4);
        assert_eq!(snapshot(&db, store::DEFAULT_DOC, 4)?["body"], second_prose);
        assert_eq!(list(&db)?["changes"].as_array().unwrap().len(), 2);
        Ok(())
    }

    #[test]
    fn diagrams_are_atomic_and_duplicate_projected_ids_roll_back() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let body = "Intro.\n\nMiddle.\n\nEnd.\n";
        let graph = "```workspace-diagram\n{\"id\":\"flow\",\"nodes\":[{\"id\":\"a\",\"label\":\"Start\"}],\"edges\":[]}\n```\n";
        let created = store::create_document(&mut db, "codex", "create", "Delivery", body)?;
        store::apply(&mut db, 1, &[created["proposal_id"].as_i64().unwrap()])?;
        let first = store::propose(
            &mut db,
            "codex",
            "first",
            2,
            vec![edit(
                "body",
                &format!("Intro.\n\n{graph}\nMiddle.\n\nFinish.\n"),
            )],
        )?;
        let second = store::propose(
            &mut db,
            "claude",
            "second",
            2,
            vec![edit("body", &format!("{body}\n{graph}"))],
        )?;
        let pick_first = Pick {
            proposal: first["proposal_id"].as_i64().unwrap(),
            index: 0,
            replace: false,
        };
        let pick_second = Pick {
            proposal: second["proposal_id"].as_i64().unwrap(),
            index: 0,
            replace: false,
        };
        let queued = list(&db)?;
        assert_eq!(queued["changes"].as_array().unwrap().len(), 3);
        assert_eq!(queued["changes"][0]["after"], format!("{graph}\n"));
        assert_eq!(queued["changes"][1]["proposed_start"], 8);
        let error = commit(&mut db, 2, "both", vec![pick_first, pick_second]).unwrap_err();
        assert!(error.to_string().contains("Duplicate workspace-diagram ID"));
        assert_eq!(list(&db)?, queued);
        assert_eq!(store::committed_versions(&db)?, vec![2]);

        assert_eq!(commit(&mut db, 2, "first-only", vec![pick_first])?, 3);
        assert_eq!(
            snapshot(&db, store::DEFAULT_DOC, 3)?["body"],
            format!("Intro.\n\n{graph}\nMiddle.\n\nEnd.\n")
        );
        assert!(list(&db)?["changes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["after"] == "Finish.\n"));
        Ok(())
    }

    #[test]
    fn legacy_first_draft_accepts_original_title_and_revised_body_together() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let created =
            store::create_document(&mut db, "codex", "start", "Delivery", "Original body.")?;
        let updated = store::propose_with_replies(
            &mut db,
            "codex",
            "revise",
            1,
            vec![edit("body", "Revised body.")],
            serde_json::from_value(json!([
                {"comment_id":"first-feedback","reply":"Used the revised body."}
            ]))?,
        )?;
        let picks = serde_json::from_value(json!([
            {"proposal":created["proposal_id"],"index":0},
            {"proposal":updated["proposal_id"],"index":0}
        ]))?;
        assert_eq!(commit(&mut db, 1, "mixed", picks)?, 2);
        let state = store::snapshot(&db)?;
        assert_eq!(
            state["fields"],
            json!({"title":"Delivery","body":"Revised body."})
        );
        assert_eq!(
            state["addressed_comments"][0]["comment_id"],
            "first-feedback"
        );
        let retained = list(&db)?;
        assert_eq!(retained["changes"][0]["status"], "replace");
        assert_eq!(retained["changes"][0]["after"], "Original body.");
        Ok(())
    }

    #[test]
    fn overlapping_proposals_do_not_overwrite_or_advance_history() -> Result<()> {
        let mut db = store::open(Path::new(":memory:"))?;
        let receipt =
            store::create_document(&mut db, "codex", "create", "Delivery", "one\nkeep\nthree\n")?;
        store::apply(&mut db, 1, &[receipt["proposal_id"].as_i64().unwrap()])?;
        let left = store::propose(
            &mut db,
            "codex",
            "left",
            2,
            vec![edit("body", "first\nkeep\nthree\n")],
        )?;
        let right = store::propose(
            &mut db,
            "claude",
            "right",
            2,
            vec![edit("body", "initial\nkeep\nthree\n")],
        )?;
        let picks = [left, right]
            .iter()
            .map(|receipt| Pick {
                proposal: receipt["proposal_id"].as_i64().unwrap(),
                index: 0,
                replace: false,
            })
            .collect();
        assert!(commit(&mut db, 2, "overlap", picks).is_err());
        assert_eq!(store::committed_versions(&db)?, vec![2]);
        assert_eq!(list(&db)?["changes"].as_array().unwrap().len(), 2);
        Ok(())
    }

    #[test]
    fn stale_replacement_requires_an_explicit_choice_and_cannot_replace_nearby_text() -> Result<()>
    {
        let mut db = store::open(Path::new(":memory:"))?;
        let receipt = store::create_document(
            &mut db,
            "codex",
            "create",
            "Delivery",
            "one\ntwo\nkeep\nthree\n",
        )?;
        store::apply(&mut db, 1, &[receipt["proposal_id"].as_i64().unwrap()])?;
        let older = store::propose(
            &mut db,
            "codex",
            "older",
            2,
            vec![edit("body", "first\ntwo\nkeep\nthird\n")],
        )?;
        let newer = store::propose(
            &mut db,
            "claude",
            "newer",
            2,
            vec![edit("body", "combined\nkeep\ncurrent\n")],
        )?;
        store::apply(&mut db, 2, &[newer["proposal_id"].as_i64().unwrap()])?;
        let proposal = older["proposal_id"].as_i64().unwrap();
        let queue = list(&db)?;
        assert_eq!(queue["changes"][0]["status"], "conflict");
        assert_eq!(queue["changes"][1]["status"], "replace");
        assert!(commit(
            &mut db,
            3,
            "no-explicit-choice",
            vec![Pick {
                proposal,
                index: 1,
                replace: false
            }]
        )
        .is_err());
        assert!(commit(
            &mut db,
            3,
            "would-replace-nearby",
            vec![Pick {
                proposal,
                index: 0,
                replace: true
            }]
        )
        .is_err());
        assert_eq!(store::committed_versions(&db)?, vec![3, 2]);
        Ok(())
    }

    #[test]
    fn large_document_multi_hunk_patch_stays_granular_and_selectively_committable() -> Result<()> {
        let mut lines = Vec::with_capacity(1400);
        lines.push("# Large Spec\n".to_owned());
        for i in 2..=1400 {
            lines.push(format!("Line {i} original content.\n"));
        }
        let base_body = lines.concat();
        let mut updated_lines = lines.clone();
        updated_lines[4] = "Line 5 revised by patch.\n".to_owned();
        updated_lines[1394] = "Line 1395 revised by patch.\n".to_owned();
        let patched_body = updated_lines.concat();

        let mut db = store::open(Path::new(":memory:"))?;
        let created = store::create_document(&mut db, "codex", "create", "Large", &base_body)?;
        assert_eq!(
            store::apply(&mut db, 1, &[created["proposal_id"].as_i64().unwrap()])?,
            2
        );
        let proposal = store::propose(
            &mut db,
            "codex",
            "large-patch",
            2,
            vec![edit("body", &patched_body)],
        )?["proposal_id"]
            .as_i64()
            .unwrap();

        let queued = list(&db)?;
        let hunks = queued["changes"].as_array().unwrap();
        assert_eq!(hunks.len(), 2);
        assert_eq!(hunks[0]["line"], 5);
        assert_eq!(hunks[0]["before"], "Line 5 original content.\n");
        assert_eq!(hunks[0]["after"], "Line 5 revised by patch.\n");
        assert_eq!(hunks[1]["line"], 1395);
        assert_eq!(hunks[1]["before"], "Line 1395 original content.\n");
        assert_eq!(hunks[1]["after"], "Line 1395 revised by patch.\n");

        // Selective commit of hunk 0 leaves hunk 1 cleanly rebased.
        assert_eq!(
            commit(
                &mut db,
                2,
                "commit-first-large-hunk",
                vec![Pick {
                    proposal,
                    index: 0,
                    replace: false,
                }]
            )?,
            3
        );
        let v3 = snapshot(&db, crate::store::DEFAULT_DOC, 3)?;
        assert!(v3["body"]
            .as_str()
            .unwrap()
            .contains("Line 5 revised by patch.\n"));
        assert!(v3["body"]
            .as_str()
            .unwrap()
            .contains("Line 1395 original content.\n"));

        let remaining = list(&db)?;
        let rem_hunks = remaining["changes"].as_array().unwrap();
        assert_eq!(rem_hunks.len(), 1);
        assert_eq!(rem_hunks[0]["status"], "ready");
        assert_eq!(rem_hunks[0]["line"], 1395);
        assert_eq!(rem_hunks[0]["after"], "Line 1395 revised by patch.\n");
        Ok(())
    }

    #[test]
    fn myers_line_edits_reconstructs_target_across_varied_cases() {
        let cases: &[(&[&str], &[&str])] = &[
            (&["a\n", "b\n", "c\n"], &["x\n", "b\n", "y\n"]),
            (&["a\n", "b\n"], &["x\n", "y\n", "z\n", "a\n", "b\n"]),
            (&["a\n", "b\n", "c\n", "d\n"], &["b\n", "c\n"]),
            (
                &["k\n", "a\n", "k\n", "k\n", "b\n", "k\n"],
                &["k\n", "A\n", "k\n", "X\n", "k\n", "k\n"],
            ),
            (
                &["same\n", "same\n", "same\n"],
                &["same\n", "diff\n", "same\n"],
            ),
        ];
        for (old, new) in cases {
            let edits = myers_line_edits(0, old, new).expect("small diff should succeed");
            let mut result: Vec<&str> = old.to_vec();
            for (range, insert) in edits.into_iter().rev() {
                result.splice(range, insert);
            }
            assert_eq!(result.as_slice(), *new);
        }
    }

    use std::path::Path;
}
