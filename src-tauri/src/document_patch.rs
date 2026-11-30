use anyhow::{bail, ensure, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::ops::Range;

const DIAGRAM_OPEN: &str = "```workspace-diagram";
const DIAGRAM_CLOSE: &str = "```";
pub const MAX_PATCHES: usize = 32;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PatchOp {
    Anchor {
        find: String,
        replace: String,
    },
    LineRange {
        start_line: usize,
        #[serde(default)]
        end_line: Option<usize>,
        #[serde(default)]
        mode: LineMode,
        content: String,
    },
    Section {
        heading: String,
        #[serde(default)]
        mode: SectionMode,
        content: String,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineMode {
    #[default]
    Replace,
    InsertBefore,
    InsertAfter,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SectionMode {
    #[default]
    ReplaceBody,
    ReplaceSection,
    Prepend,
    Append,
    InsertBefore,
}

#[derive(Clone, Copy)]
struct LineInfo<'a> {
    number: usize,
    start: usize,
    end: usize,
    raw: &'a str,
    text: &'a str,
}

#[derive(Clone, Copy)]
struct Fence {
    marker: u8,
    length: usize,
}

struct DiagramSpan {
    id: Option<String>,
    bytes: Range<usize>,
    start_line: usize,
    end_line: usize,
}

struct SectionInfo {
    level: usize,
    title: String,
    path: Vec<String>,
    line_number: usize,
    heading_start: usize,
    heading_end: usize,
    heading_has_newline: bool,
    section_end: usize,
    has_following_heading: bool,
}

struct ResolvedPatch {
    index: usize,
    span: Range<usize>,
    replacement: String,
}

pub fn source(body: &str, base_version_id: &Value, base_proposal_id: &Value) -> Value {
    let lines = split_lines(body);
    let outline: Vec<_> = parse_sections(body, &lines)
        .into_iter()
        .map(|section| {
            json!({
                "level": section.level,
                "title": section.title,
                "path": section.path,
                "start_line": section.line_number,
                "end_line": byte_to_line(&lines, section.section_end - 1),
            })
        })
        .collect();
    let numbered: Vec<_> = lines
        .iter()
        .map(|line| json!({ "line": line.number, "text": line.text }))
        .collect();
    json!({
        "base_version_id": base_version_id,
        "base_proposal_id": base_proposal_id,
        "line_count": lines.len(),
        "lines": numbered,
        "outline": outline,
    })
}

pub fn apply_patches(body: &str, patches: &[PatchOp]) -> Result<String> {
    ensure!(
        (1..=MAX_PATCHES).contains(&patches.len()),
        "Supply between 1 and {MAX_PATCHES} patches."
    );
    let eol = detect_eol(body);
    let lines = split_lines(body);
    let diagrams = scan_diagram_spans(body, &lines);
    let sections = parse_sections(body, &lines);

    let mut resolved = Vec::with_capacity(patches.len());
    for (index, op) in patches.iter().enumerate() {
        let (span, replacement) = match op {
            PatchOp::Anchor { find, replace } => resolve_anchor(body, &lines, eol, find, replace)?,
            PatchOp::LineRange {
                start_line,
                end_line,
                mode,
                content,
            } => resolve_line_range(body, &lines, eol, *start_line, *end_line, *mode, content)?,
            PatchOp::Section {
                heading,
                mode,
                content,
            } => resolve_section(body, &sections, eol, heading, *mode, content)?,
        };
        resolved.push(ResolvedPatch {
            index,
            span,
            replacement,
        });
    }

    for (i, left) in resolved.iter().enumerate() {
        for right in &resolved[i + 1..] {
            if spans_overlap(&left.span, &right.span) {
                let (l_start, l_end) = span_line_bounds(&lines, &left.span);
                let (r_start, r_end) = span_line_bounds(&lines, &right.span);
                bail!(
                    "Patches {} and {} overlap (lines {l_start}–{l_end} and lines {r_start}–{r_end}). Combine overlapping edits into a single patch.",
                    left.index + 1,
                    right.index + 1
                );
            }
        }
    }

    for patch in &resolved {
        for diagram in &diagrams {
            if partially_overlaps_diagram(&patch.span, &diagram.bytes) {
                bail!(
                    "Patch {} partially overlaps a workspace-diagram fence (lines {}–{}). Use suggest_diagram to edit diagrams, or target the entire diagram fence.",
                    patch.index + 1,
                    diagram.start_line,
                    diagram.end_line
                );
            }
        }
    }

    let untouched_diagram_ids: Vec<String> = diagrams
        .iter()
        .filter(|diagram| {
            !resolved.iter().any(|patch| {
                !patch.span.is_empty()
                    && patch.span.start <= diagram.bytes.start
                    && diagram.bytes.end <= patch.span.end
            })
        })
        .filter_map(|diagram| diagram.id.clone())
        .collect();

    resolved.sort_by(|a, b| {
        b.span
            .start
            .cmp(&a.span.start)
            .then_with(|| b.span.end.cmp(&a.span.end))
    });

    let mut updated = body.to_owned();
    for patch in resolved {
        updated.replace_range(patch.span, &patch.replacement);
    }

    ensure!(
        updated != body,
        "Patch produced no changes to the document body."
    );

    crate::diagram::validate_body(&updated)?;

    if !untouched_diagram_ids.is_empty() {
        let updated_lines = split_lines(&updated);
        let remaining_ids: Vec<String> = scan_diagram_spans(&updated, &updated_lines)
            .into_iter()
            .filter_map(|diagram| diagram.id)
            .collect();
        for id in untouched_diagram_ids {
            ensure!(
                remaining_ids.iter().any(|candidate| candidate == &id),
                "Patch left an unclosed Markdown code fence that hid existing workspace-diagram '{id}'. Close all code fences before staging."
            );
        }
    }

    Ok(updated)
}

fn detect_eol(body: &str) -> &'static str {
    let crlf = body.matches("\r\n").count();
    let total_lf = body.as_bytes().iter().filter(|&&b| b == b'\n').count();
    if crlf > 0 && crlf * 2 >= total_lf {
        "\r\n"
    } else {
        "\n"
    }
}

fn normalize_eol(text: &str, eol: &str) -> String {
    let lf = text.replace("\r\n", "\n");
    if eol == "\r\n" {
        lf.replace('\n', "\r\n")
    } else {
        lf
    }
}

fn split_lines(body: &str) -> Vec<LineInfo<'_>> {
    let mut lines = Vec::new();
    let mut offset = 0;
    for (idx, raw) in body.split_inclusive('\n').enumerate() {
        let start = offset;
        let end = offset + raw.len();
        offset = end;
        lines.push(LineInfo {
            number: idx + 1,
            start,
            end,
            raw,
            text: raw.trim_end_matches(['\r', '\n']),
        });
    }
    lines
}

fn byte_to_line(lines: &[LineInfo<'_>], byte: usize) -> usize {
    if lines.is_empty() {
        return 1;
    }
    match lines.binary_search_by(|line| {
        if byte < line.start {
            std::cmp::Ordering::Greater
        } else if byte >= line.end {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Equal
        }
    }) {
        Ok(idx) => lines[idx].number,
        Err(_) => lines.last().unwrap().number,
    }
}

fn span_line_bounds(lines: &[LineInfo<'_>], span: &Range<usize>) -> (usize, usize) {
    if lines.is_empty() {
        return (1, 1);
    }
    let start = byte_to_line(lines, span.start);
    let end = if span.is_empty() {
        start
    } else {
        byte_to_line(lines, span.end.saturating_sub(1))
    };
    (start, end)
}

fn spans_overlap(a: &Range<usize>, b: &Range<usize>) -> bool {
    match (a.is_empty(), b.is_empty()) {
        (true, true) => a.start == b.start,
        (true, false) => b.start < a.start && a.start < b.end,
        (false, true) => a.start < b.start && b.start < a.end,
        (false, false) => a.start < b.end && b.start < a.end,
    }
}

fn partially_overlaps_diagram(patch: &Range<usize>, diagram: &Range<usize>) -> bool {
    if patch.is_empty() {
        diagram.start < patch.start && patch.start < diagram.end
    } else {
        let touches = patch.start < diagram.end && diagram.start < patch.end;
        let fully_covers = patch.start <= diagram.start && diagram.end <= patch.end;
        touches && !fully_covers
    }
}

fn fence_at(line: &str) -> Option<(Fence, &str)> {
    let rest = line.trim_start_matches(' ');
    if line.len() - rest.len() >= 4 {
        return None;
    }
    let marker = *rest.as_bytes().first()?;
    if !matches!(marker, b'`' | b'~') {
        return None;
    }
    let length = rest.bytes().take_while(|byte| *byte == marker).count();
    (length >= 3).then(|| (Fence { marker, length }, rest[length..].trim()))
}

fn scan_diagram_spans(body: &str, lines: &[LineInfo<'_>]) -> Vec<DiagramSpan> {
    let mut spans = Vec::new();
    let mut code: Option<Fence> = None;
    let mut i = 0;
    while i < lines.len() {
        let text = lines[i].text.trim_end_matches([' ', '\t']);
        if let Some((fence, info)) = fence_at(text) {
            if let Some(active) = code {
                if fence.marker == active.marker && fence.length >= active.length && info.is_empty()
                {
                    code = None;
                }
                i += 1;
                continue;
            }
            if text == DIAGRAM_OPEN {
                if i + 2 < lines.len()
                    && lines[i + 2].text.trim_end_matches([' ', '\t']) == DIAGRAM_CLOSE
                {
                    let id = serde_json::from_str::<serde_json::Value>(lines[i + 1].text)
                        .ok()
                        .and_then(|value| value["id"].as_str().map(str::to_owned));
                    spans.push(DiagramSpan {
                        id,
                        bytes: lines[i].start..lines[i + 2].end,
                        start_line: lines[i].number,
                        end_line: lines[i + 2].number,
                    });
                    i += 3;
                    continue;
                }
                // Treat malformed diagram fences as regular code fences during scanning;
                // diagram::validate_body handles structural validation.
                code = Some(fence);
                i += 1;
                continue;
            }
            if fence.marker != b'`' || !info.contains('`') {
                code = Some(fence);
            }
        }
        i += 1;
    }
    let _ = body;
    spans
}

fn frontmatter_end_index(lines: &[LineInfo<'_>]) -> usize {
    let Some(first) = lines.first() else {
        return 0;
    };
    let first_text = first
        .text
        .strip_prefix('\u{feff}')
        .unwrap_or(first.text)
        .trim_end_matches([' ', '\t']);
    if first_text != "---" {
        return 0;
    }
    for (idx, line) in lines.iter().enumerate().skip(1) {
        let trimmed = line.text.trim_end_matches([' ', '\t']);
        if trimmed == "---" || trimmed == "..." {
            return idx + 1;
        }
    }
    0
}

fn parse_atx_heading(line_text: &str, is_first_line: bool) -> Option<(usize, String)> {
    let text = if is_first_line {
        line_text.strip_prefix('\u{feff}').unwrap_or(line_text)
    } else {
        line_text
    };
    let rest = text.trim_start_matches(' ');
    if text.len() - rest.len() >= 4 {
        return None;
    }
    let level = rest.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&level) {
        return None;
    }
    let after_hashes = &rest[level..];
    if !after_hashes.is_empty() && !after_hashes.starts_with([' ', '\t']) {
        return None;
    }
    let mut title = after_hashes.trim_matches([' ', '\t']);
    // Strip optional CommonMark closing `#` sequence preceded by whitespace (or all `#`s).
    let without_trailing_hashes = title.trim_end_matches('#');
    if without_trailing_hashes.len() < title.len()
        && (without_trailing_hashes.is_empty()
            || without_trailing_hashes.ends_with([' ', '\t']))
    {
        title = without_trailing_hashes.trim_end_matches([' ', '\t']);
    }
    (!title.is_empty()).then(|| (level, title.to_owned()))
}

fn parse_setext_underline(line_text: &str) -> Option<usize> {
    let rest = line_text.trim_start_matches(' ');
    if line_text.len() - rest.len() >= 4 {
        return None;
    }
    let trimmed = rest.trim_end_matches([' ', '\t']);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().all(|b| b == b'=') {
        Some(1)
    } else if trimmed.bytes().all(|b| b == b'-') {
        Some(2)
    } else {
        None
    }
}

fn can_be_setext_heading_text(line_text: &str, is_first_line: bool) -> bool {
    let text = if is_first_line {
        line_text.strip_prefix('\u{feff}').unwrap_or(line_text)
    } else {
        line_text
    };
    let rest = text.trim_start_matches(' ');
    if text.len() - rest.len() >= 4 {
        return false;
    }
    let trimmed = rest.trim_end_matches([' ', '\t']);
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('>')
        || trimmed.starts_with("- ")
        || trimmed.starts_with("* ")
        || trimmed.starts_with("+ ")
        || trimmed == "-"
        || trimmed == "*"
        || trimmed == "+"
    {
        return false;
    }
    parse_atx_heading(line_text, is_first_line).is_none()
        && fence_at(line_text.trim_end_matches([' ', '\t'])).is_none()
}

fn parse_sections(body: &str, lines: &[LineInfo<'_>]) -> Vec<SectionInfo> {
    let mut raw_headings = Vec::new();
    let mut code: Option<Fence> = None;
    let mut i = frontmatter_end_index(lines);
    while i < lines.len() {
        let trimmed_end = lines[i].text.trim_end_matches([' ', '\t']);
        if let Some((fence, info)) = fence_at(trimmed_end) {
            if let Some(active) = code {
                if fence.marker == active.marker && fence.length >= active.length && info.is_empty()
                {
                    code = None;
                }
                i += 1;
                continue;
            }
            if fence.marker != b'`' || !info.contains('`') {
                code = Some(fence);
                i += 1;
                continue;
            }
        }
        if code.is_some() {
            i += 1;
            continue;
        }
        if let Some((level, title)) = parse_atx_heading(lines[i].text, i == 0) {
            raw_headings.push((
                level,
                title,
                lines[i].number,
                lines[i].start,
                lines[i].end,
                lines[i].raw.ends_with('\n'),
            ));
            i += 1;
            continue;
        }
        if i + 1 < lines.len() && can_be_setext_heading_text(lines[i].text, i == 0) {
            if let Some(level) = parse_setext_underline(lines[i + 1].text) {
                let raw_title = if i == 0 {
                    lines[i].text.strip_prefix('\u{feff}').unwrap_or(lines[i].text)
                } else {
                    lines[i].text
                };
                raw_headings.push((
                    level,
                    raw_title.trim().to_owned(),
                    lines[i].number,
                    lines[i].start,
                    lines[i + 1].end,
                    lines[i + 1].raw.ends_with('\n'),
                ));
                i += 2;
                continue;
            }
        }
        i += 1;
    }

    let mut stack: Vec<(usize, String)> = Vec::new();
    let mut sections = Vec::with_capacity(raw_headings.len());
    for idx in 0..raw_headings.len() {
        let (level, ref title, line_number, heading_start, heading_end, heading_has_newline) =
            raw_headings[idx];
        while stack.last().is_some_and(|(lvl, _)| *lvl >= level) {
            stack.pop();
        }
        stack.push((level, title.clone()));
        let path = stack.iter().map(|(_, t)| t.clone()).collect();
        let next = raw_headings[idx + 1..]
            .iter()
            .find(|(next_level, ..)| *next_level <= level);
        let (section_end, has_following_heading) = match next {
            Some((_, _, _, next_start, _, _)) => (*next_start, true),
            None => (body.len(), false),
        };
        sections.push(SectionInfo {
            level,
            title: title.clone(),
            path,
            line_number,
            heading_start,
            heading_end,
            heading_has_newline,
            section_end,
            has_following_heading,
        });
    }
    sections
}

fn find_all_occurrences(haystack: &str, needle: &str) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut start = 0;
    while start < haystack.len() {
        let Some(offset) = haystack[start..].find(needle) else {
            break;
        };
        let pos = start + offset;
        positions.push(pos);
        // Advance by one UTF-8 char to also detect overlapping matches (e.g. "aa" in "aaa").
        let next_char = haystack[pos..].chars().next().map_or(1, char::len_utf8);
        start = pos + next_char;
    }
    positions
}

fn resolve_anchor(
    body: &str,
    lines: &[LineInfo<'_>],
    eol: &str,
    find: &str,
    replace: &str,
) -> Result<(Range<usize>, String)> {
    ensure!(!find.is_empty(), "Anchor find text cannot be empty.");
    let mut effective_find = find.to_owned();
    let mut matches = find_all_occurrences(body, &effective_find);
    if matches.is_empty() && eol == "\r\n" && find.contains('\n') && !find.contains("\r\n") {
        effective_find = find.replace('\n', "\r\n");
        matches = find_all_occurrences(body, &effective_find);
    }
    if matches.is_empty() {
        bail!(
            "Anchor text not found in the document. Verify the exact text from read_artifact, or use line_range or section."
        );
    }
    if matches.len() > 1 {
        let line_list = matches
            .iter()
            .take(5)
            .map(|&pos| byte_to_line(lines, pos).to_string())
            .collect::<Vec<_>>()
            .join(", ");
        let suffix = if matches.len() > 5 { ", ..." } else { "" };
        bail!(
            "Ambiguous anchor text matched {} locations (lines {line_list}{suffix}). Include more surrounding context in find, or use line_range or section.",
            matches.len()
        );
    }
    let start = matches[0];
    let end = start + effective_find.len();
    let replacement = normalize_eol(replace, eol);
    Ok((start..end, replacement))
}

fn resolve_line_range(
    body: &str,
    lines: &[LineInfo<'_>],
    eol: &str,
    start_line: usize,
    end_line: Option<usize>,
    mode: LineMode,
    content: &str,
) -> Result<(Range<usize>, String)> {
    ensure!(start_line >= 1, "start_line must be at least 1.");
    let line_count = lines.len();
    match mode {
        LineMode::Replace => {
            let end_line = end_line.unwrap_or(start_line);
            ensure!(
                end_line >= start_line,
                "Invalid line range {start_line}..={end_line}: end_line must be greater than or equal to start_line."
            );
            ensure!(
                end_line <= line_count,
                "Line range {start_line}..={end_line} is out of bounds for a document with {line_count} line(s)."
            );
            let start_byte = lines[start_line - 1].start;
            let end_byte = lines[end_line - 1].end;
            let range_had_newline = lines[end_line - 1].raw.ends_with('\n');
            if content.is_empty() {
                return Ok((start_byte..end_byte, String::new()));
            }
            let mut replacement = normalize_eol(content, eol);
            if range_had_newline && !replacement.ends_with('\n') {
                replacement.push_str(eol);
            }
            Ok((start_byte..end_byte, replacement))
        }
        LineMode::InsertBefore => {
            ensure!(
                end_line.is_none() || end_line == Some(start_line),
                "insert_before targets a single line; omit end_line or set it equal to start_line."
            );
            ensure!(!content.is_empty(), "insert_before content cannot be empty.");
            ensure!(
                start_line <= line_count + 1,
                "insert_before start_line {start_line} is out of bounds for a document with {line_count} line(s) (valid range: 1..={}).",
                line_count + 1
            );
            let mut replacement = normalize_eol(content, eol);
            if start_line <= line_count {
                let pos = lines[start_line - 1].start;
                if !replacement.ends_with('\n') {
                    replacement.push_str(eol);
                }
                Ok((pos..pos, replacement))
            } else {
                let pos = body.len();
                let mut out = String::new();
                if !body.is_empty() && !body.ends_with('\n') {
                    out.push_str(eol);
                }
                out.push_str(&replacement);
                if (body.is_empty() || body.ends_with('\n')) && !out.ends_with('\n') {
                    out.push_str(eol);
                }
                Ok((pos..pos, out))
            }
        }
        LineMode::InsertAfter => {
            ensure!(
                end_line.is_none() || end_line == Some(start_line),
                "insert_after targets a single line; omit end_line or set it equal to start_line."
            );
            ensure!(!content.is_empty(), "insert_after content cannot be empty.");
            ensure!(
                start_line <= line_count,
                "insert_after start_line {start_line} is out of bounds for a document with {line_count} line(s)."
            );
            let target = lines[start_line - 1];
            let pos = target.end;
            let replacement = normalize_eol(content, eol);
            let mut out = String::new();
            if target.raw.ends_with('\n') {
                out.push_str(&replacement);
                if !out.ends_with('\n') {
                    out.push_str(eol);
                }
            } else {
                out.push_str(eol);
                out.push_str(&replacement);
            }
            Ok((pos..pos, out))
        }
    }
}

fn parse_query_segment(raw: &str) -> (Option<usize>, String) {
    let trimmed = raw.trim();
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hashes) {
        let rest = &trimmed[hashes..];
        if rest.starts_with([' ', '\t']) {
            let mut title = rest.trim_matches([' ', '\t']);
            let without_trailing = title.trim_end_matches('#');
            if without_trailing.len() < title.len()
                && (without_trailing.is_empty() || without_trailing.ends_with([' ', '\t']))
            {
                title = without_trailing.trim_end_matches([' ', '\t']);
            }
            if !title.is_empty() {
                return (Some(hashes), title.to_owned());
            }
        }
    }
    (None, trimmed.to_owned())
}

fn segment_matches(
    section_level: Option<usize>,
    section_title: &str,
    query: &(Option<usize>, String),
    case_insensitive: bool,
) -> bool {
    if let (Some(expected_level), Some(actual_level)) = (query.0, section_level) {
        if expected_level != actual_level {
            return false;
        }
    }
    if case_insensitive {
        section_title.eq_ignore_ascii_case(&query.1)
    } else {
        section_title == query.1
    }
}

fn match_sections<'a>(
    sections: &'a [SectionInfo],
    query: &str,
) -> Result<&'a SectionInfo> {
    let trimmed = query.trim();
    ensure!(!trimmed.is_empty(), "Section heading cannot be empty.");

    let single = parse_query_segment(trimmed);
    let find_single = |case_insensitive: bool| -> Vec<&'a SectionInfo> {
        sections
            .iter()
            .filter(|section| {
                segment_matches(Some(section.level), &section.title, &single, case_insensitive)
            })
            .collect()
    };

    let mut matches = find_single(false);
    if matches.is_empty() && !trimmed.contains('>') {
        matches = find_single(true);
    }

    if matches.is_empty() && trimmed.contains('>') {
        let segments: Vec<(Option<usize>, String)> = trimmed
            .split('>')
            .map(parse_query_segment)
            .filter(|(_, title)| !title.is_empty())
            .collect();
        if !segments.is_empty() {
            let find_path = |case_insensitive: bool| -> Vec<&'a SectionInfo> {
                sections
                    .iter()
                    .filter(|section| {
                        let last_query = segments.last().unwrap();
                        if !segment_matches(
                            Some(section.level),
                            &section.title,
                            last_query,
                            case_insensitive,
                        ) {
                            return false;
                        }
                        if segments.len() == 1 {
                            return true;
                        }
                        // Earlier query segments must match ancestors in order.
                        let ancestors = &section.path[..section.path.len().saturating_sub(1)];
                        let mut anc_idx = 0;
                        for q in &segments[..segments.len() - 1] {
                            let mut found = false;
                            while anc_idx < ancestors.len() {
                                let matches_anc =
                                    segment_matches(None, &ancestors[anc_idx], q, case_insensitive);
                                anc_idx += 1;
                                if matches_anc {
                                    found = true;
                                    break;
                                }
                            }
                            if !found {
                                return false;
                            }
                        }
                        true
                    })
                    .collect()
            };
            matches = find_path(false);
            if matches.is_empty() {
                matches = find_path(true);
            }
        }
        if matches.is_empty() {
            matches = find_single(true);
        }
    }

    if matches.is_empty() {
        if sections.is_empty() {
            bail!(
                "Section heading \"{trimmed}\" not found. This document has no Markdown headings; use anchor or line_range."
            );
        }
        let available = sections
            .iter()
            .take(12)
            .map(|section| format!("\"{}\" (line {})", section.path.join(" > "), section.line_number))
            .collect::<Vec<_>>()
            .join(", ");
        let suffix = if sections.len() > 12 { ", ..." } else { "" };
        bail!(
            "Section heading \"{trimmed}\" not found. Available sections: {available}{suffix}."
        );
    }

    if matches.len() > 1 {
        let candidates = matches
            .iter()
            .map(|section| format!("\"{}\" (line {})", section.path.join(" > "), section.line_number))
            .collect::<Vec<_>>()
            .join(", ");
        bail!(
            "Ambiguous section heading \"{trimmed}\" matched {} sections: {candidates}. Pass a full heading path (e.g. \"{}\") or use line_range or anchor.",
            matches.len(),
            matches[0].path.join(" > ")
        );
    }

    Ok(matches[0])
}

fn resolve_section(
    body: &str,
    sections: &[SectionInfo],
    eol: &str,
    heading: &str,
    mode: SectionMode,
    content: &str,
) -> Result<(Range<usize>, String)> {
    let section = match_sections(sections, heading)?;
    let normalized = normalize_eol(content, eol);
    let trimmed_content = normalized.trim_matches(['\r', '\n']);

    match mode {
        SectionMode::ReplaceBody => {
            let span = section.heading_end..section.section_end;
            if trimmed_content.is_empty() && content.trim().is_empty() {
                let mut replacement = String::new();
                if section.has_following_heading {
                    if !section.heading_has_newline {
                        replacement.push_str(eol);
                    }
                    replacement.push_str(eol);
                }
                return Ok((span, replacement));
            }
            let mut replacement = String::new();
            if !section.heading_has_newline {
                replacement.push_str(eol);
            }
            replacement.push_str(eol);
            replacement.push_str(trimmed_content);
            if section.has_following_heading {
                replacement.push_str(eol);
                replacement.push_str(eol);
            } else if body.ends_with('\n') || content.ends_with('\n') {
                replacement.push_str(eol);
            }
            Ok((span, replacement))
        }
        SectionMode::ReplaceSection => {
            let span = section.heading_start..section.section_end;
            if content.is_empty() {
                return Ok((span, String::new()));
            }
            let mut replacement = trimmed_content.to_owned();
            if section.has_following_heading {
                replacement.push_str(eol);
                replacement.push_str(eol);
            } else if body.ends_with('\n') || content.ends_with('\n') {
                replacement.push_str(eol);
            }
            Ok((span, replacement))
        }
        SectionMode::Prepend => {
            ensure!(
                !trimmed_content.is_empty(),
                "Section prepend content cannot be empty."
            );
            let body_slice = &body[section.heading_end..section.section_end];
            if body_slice.trim().is_empty() {
                return resolve_section(
                    body,
                    sections,
                    eol,
                    heading,
                    SectionMode::ReplaceBody,
                    content,
                );
            }
            // Find the start of the first non-blank line inside the section body.
            let mut rel_offset = 0;
            for line in body_slice.split_inclusive('\n') {
                if !line.trim().is_empty() {
                    break;
                }
                rel_offset += line.len();
            }
            let span = section.heading_end..(section.heading_end + rel_offset);
            let mut replacement = String::new();
            if !section.heading_has_newline {
                replacement.push_str(eol);
            }
            replacement.push_str(eol);
            replacement.push_str(trimmed_content);
            replacement.push_str(eol);
            replacement.push_str(eol);
            Ok((span, replacement))
        }
        SectionMode::Append => {
            ensure!(
                !trimmed_content.is_empty(),
                "Section append content cannot be empty."
            );
            let body_slice = &body[section.heading_end..section.section_end];
            if body_slice.trim().is_empty() {
                return resolve_section(
                    body,
                    sections,
                    eol,
                    heading,
                    SectionMode::ReplaceBody,
                    content,
                );
            }
            let mut last_non_blank_end = 0;
            let mut last_had_newline = section.heading_has_newline;
            let mut cursor = 0;
            for line in body_slice.split_inclusive('\n') {
                cursor += line.len();
                if !line.trim().is_empty() {
                    last_non_blank_end = cursor;
                    last_had_newline = line.ends_with('\n');
                }
            }
            let span_start = section.heading_end + last_non_blank_end;
            let span = span_start..section.section_end;
            let mut replacement = String::new();
            if !last_had_newline {
                replacement.push_str(eol);
            }
            replacement.push_str(eol);
            replacement.push_str(trimmed_content);
            if section.has_following_heading {
                replacement.push_str(eol);
                replacement.push_str(eol);
            } else if body.ends_with('\n') || content.ends_with('\n') {
                replacement.push_str(eol);
            }
            Ok((span, replacement))
        }
        SectionMode::InsertBefore => {
            ensure!(
                !trimmed_content.is_empty(),
                "Section insert_before content cannot be empty."
            );
            let pos = section.heading_start;
            let replacement = format!("{trimmed_content}{eol}{eol}");
            Ok((pos..pos, replacement))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_DIAGRAM: &str = concat!(
        "```workspace-diagram\n",
        r#"{"id":"delivery","nodes":[{"id":"router","label":"Router"},{"id":"worker","label":"Worker"}],"edges":[{"id":"send","from":"router","to":"worker","label":"Send"}]}"#,
        "\n```"
    );

    #[test]
    fn anchor_replaces_unique_match_and_rejects_missing_or_ambiguous() -> Result<()> {
        let body = "Line one.\nRetry three times.\nKeep logs.\nRetry three times.\n";
        let err = apply_patches(
            body,
            &[PatchOp::Anchor {
                find: "Retry three times.".into(),
                replace: "Retry five times.".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("Ambiguous anchor text matched 2 locations (lines 2, 4)"));

        let missing = apply_patches(
            body,
            &[PatchOp::Anchor {
                find: "Retry seven times.".into(),
                replace: "Retry nine times.".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(missing.contains("Anchor text not found"));

        let updated = apply_patches(
            body,
            &[PatchOp::Anchor {
                find: "Keep logs.\nRetry three times.".into(),
                replace: "Keep logs.\nRetry five times.".into(),
            }],
        )?;
        assert_eq!(
            updated,
            "Line one.\nRetry three times.\nKeep logs.\nRetry five times.\n"
        );
        Ok(())
    }

    #[test]
    fn anchor_detects_overlapping_duplicate_matches() {
        let err = apply_patches(
            "aaaa\n",
            &[PatchOp::Anchor {
                find: "aa".into(),
                replace: "bb".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("Ambiguous anchor text matched 3 locations"));
    }

    #[test]
    fn line_range_supports_replace_delete_insert_before_and_insert_after() -> Result<()> {
        let body = "one\ntwo\nthree\nfour\n";
        let replaced = apply_patches(
            body,
            &[PatchOp::LineRange {
                start_line: 2,
                end_line: Some(3),
                mode: LineMode::Replace,
                content: "TWO\nTHREE".into(),
            }],
        )?;
        assert_eq!(replaced, "one\nTWO\nTHREE\nfour\n");

        let deleted = apply_patches(
            body,
            &[PatchOp::LineRange {
                start_line: 2,
                end_line: Some(3),
                mode: LineMode::Replace,
                content: String::new(),
            }],
        )?;
        assert_eq!(deleted, "one\nfour\n");

        let inserted = apply_patches(
            body,
            &[
                PatchOp::LineRange {
                    start_line: 1,
                    end_line: None,
                    mode: LineMode::InsertBefore,
                    content: "zero".into(),
                },
                PatchOp::LineRange {
                    start_line: 4,
                    end_line: None,
                    mode: LineMode::InsertAfter,
                    content: "five".into(),
                },
            ],
        )?;
        assert_eq!(inserted, "zero\none\ntwo\nthree\nfour\nfive\n");

        let appended = apply_patches(
            "one\ntwo",
            &[PatchOp::LineRange {
                start_line: 3,
                end_line: None,
                mode: LineMode::InsertBefore,
                content: "three".into(),
            }],
        )?;
        assert_eq!(appended, "one\ntwo\nthree");

        assert!(apply_patches(
            body,
            &[PatchOp::LineRange {
                start_line: 3,
                end_line: Some(2),
                mode: LineMode::Replace,
                content: "x".into(),
            }]
        )
        .unwrap_err()
        .to_string()
        .contains("end_line must be greater than or equal to start_line"));

        assert!(apply_patches(
            body,
            &[PatchOp::LineRange {
                start_line: 2,
                end_line: Some(9),
                mode: LineMode::Replace,
                content: "x".into(),
            }]
        )
        .unwrap_err()
        .to_string()
        .contains("out of bounds"));
        Ok(())
    }

    #[test]
    fn section_edits_support_paths_modes_code_fences_and_ambiguity_errors() -> Result<()> {
        let body = concat!(
            "# Delivery Design\n\n",
            "Intro.\n\n",
            "## Architecture\n\n",
            "```bash\n# Not a heading\n## Also not a heading\n```\n\n",
            "### Router\n\n",
            "Arch router details.\n\n",
            "### Worker\n\n",
            "Worker details.\n\n",
            "## Rollout\n\n",
            "### Router\n\n",
            "Rollout router steps.\n\n",
            "## Risks\n\n",
            "Timeout risk.\n"
        );

        let ambiguous = apply_patches(
            body,
            &[PatchOp::Section {
                heading: "Router".into(),
                mode: SectionMode::ReplaceBody,
                content: "Updated.".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(ambiguous.contains("Ambiguous section heading \"Router\" matched 2 sections"));
        assert!(ambiguous.contains("Delivery Design > Architecture > Router"));
        assert!(ambiguous.contains("Delivery Design > Rollout > Router"));

        let missing = apply_patches(
            body,
            &[PatchOp::Section {
                heading: "Not a heading".into(),
                mode: SectionMode::ReplaceBody,
                content: "Ignored.".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(missing.contains("not found"));
        assert!(!missing.contains("Not a heading\" (line"));

        let multi = apply_patches(
            body,
            &[
                PatchOp::Section {
                    heading: "Rollout > Router".into(),
                    mode: SectionMode::ReplaceBody,
                    content: "Canary router rollout first.".into(),
                },
                PatchOp::Section {
                    heading: "## Risks".into(),
                    mode: SectionMode::Append,
                    content: "Backpressure risk.".into(),
                },
                PatchOp::Section {
                    heading: "Architecture > Worker".into(),
                    mode: SectionMode::Prepend,
                    content: "High-level worker note.".into(),
                },
                PatchOp::Section {
                    heading: "Risks".into(),
                    mode: SectionMode::InsertBefore,
                    content: "## Observability\n\nExport queue depth.".into(),
                },
            ],
        )?;
        assert!(multi.contains("### Router\n\nArch router details.\n"));
        assert!(multi.contains("### Router\n\nCanary router rollout first.\n\n## Observability\n\nExport queue depth.\n\n## Risks\n\nTimeout risk.\n\nBackpressure risk.\n"));
        assert!(multi.contains("### Worker\n\nHigh-level worker note.\n\nWorker details.\n"));
        Ok(())
    }

    #[test]
    fn section_replace_section_and_setext_and_frontmatter_work() -> Result<()> {
        let body = "\u{feff}---\nowner: delivery\n---\n\nDesign Title\n============\n\nIntro.\n\n## Old Section ###\n\nOld body.\n\n## Keep\n\nKept.\n";
        let updated = apply_patches(
            body,
            &[PatchOp::Section {
                heading: "Old Section".into(),
                mode: SectionMode::ReplaceSection,
                content: "## New Section\n\nFresh body.".into(),
            }],
        )?;
        assert_eq!(
            updated,
            "\u{feff}---\nowner: delivery\n---\n\nDesign Title\n============\n\nIntro.\n\n## New Section\n\nFresh body.\n\n## Keep\n\nKept.\n"
        );
        let deleted = apply_patches(
            &updated,
            &[PatchOp::Section {
                heading: "New Section".into(),
                mode: SectionMode::ReplaceSection,
                content: String::new(),
            }],
        )?;
        assert_eq!(
            deleted,
            "\u{feff}---\nowner: delivery\n---\n\nDesign Title\n============\n\nIntro.\n\n## Keep\n\nKept.\n"
        );
        Ok(())
    }

    #[test]
    fn preserves_crlf_line_endings_across_all_patch_kinds() -> Result<()> {
        let body = "# Spec\r\n\r\nFirst line.\r\nSecond line.\r\n\r\n## Rollout\r\n\r\nStep one.\r\n";
        let updated = apply_patches(
            body,
            &[
                PatchOp::Anchor {
                    find: "First line.\nSecond line.".into(),
                    replace: "Line 1.\nLine 2.".into(),
                },
                PatchOp::Section {
                    heading: "Rollout".into(),
                    mode: SectionMode::Append,
                    content: "Step two.\nStep three.".into(),
                },
            ],
        )?;
        assert_eq!(
            updated,
            "# Spec\r\n\r\nLine 1.\r\nLine 2.\r\n\r\n## Rollout\r\n\r\nStep one.\r\n\r\nStep two.\r\nStep three.\r\n"
        );
        assert!(!updated.replace("\r\n", "").contains('\n'));
        Ok(())
    }

    #[test]
    fn rejects_overlapping_hunks_and_noop_patches() {
        let body = "one\ntwo\nthree\nfour\n";
        let overlap = apply_patches(
            body,
            &[
                PatchOp::LineRange {
                    start_line: 1,
                    end_line: Some(3),
                    mode: LineMode::Replace,
                    content: "a".into(),
                },
                PatchOp::Anchor {
                    find: "two".into(),
                    replace: "TWO".into(),
                },
            ],
        )
        .unwrap_err()
        .to_string();
        assert!(overlap.contains("Patches 1 and 2 overlap"));

        let same_insert = apply_patches(
            body,
            &[
                PatchOp::LineRange {
                    start_line: 2,
                    end_line: None,
                    mode: LineMode::InsertBefore,
                    content: "first".into(),
                },
                PatchOp::LineRange {
                    start_line: 1,
                    end_line: None,
                    mode: LineMode::InsertAfter,
                    content: "second".into(),
                },
            ],
        )
        .unwrap_err()
        .to_string();
        assert!(same_insert.contains("Patches 1 and 2 overlap"));

        let noop = apply_patches(
            body,
            &[PatchOp::Anchor {
                find: "two".into(),
                replace: "two".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(noop.contains("no changes"));
    }

    #[test]
    fn protects_workspace_diagrams_from_partial_corruption_and_validates_replacements() -> Result<()> {
        let body = format!("# Design\n\nIntro.\n\n{SAMPLE_DIAGRAM}\n\nOutro.\n");

        // Partially slicing a workspace-diagram fence is rejected.
        let partial = apply_patches(
            &body,
            &[PatchOp::LineRange {
                start_line: 5,
                end_line: Some(6),
                mode: LineMode::Replace,
                content: "Broken.".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(partial.contains("partially overlaps a workspace-diagram fence"));

        // Inserting an unclosed fence before a diagram is rejected.
        let unclosed = apply_patches(
            &body,
            &[PatchOp::Anchor {
                find: "Intro.".into(),
                replace: "Intro.\n\n```rust\nlet x = 1;".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(unclosed.contains("unclosed Markdown code fence"));

        // Replacing a full diagram fence with invalid JSON is rejected by diagram validation.
        let invalid = apply_patches(
            &body,
            &[PatchOp::LineRange {
                start_line: 5,
                end_line: Some(7),
                mode: LineMode::Replace,
                content: "```workspace-diagram\n{\"id\":\"bad\",\"nodes\":[],\"edges\":[]}\n```".into(),
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(invalid.contains("needs 1–24 nodes"));

        // Editing prose around a diagram preserves the diagram intact.
        let updated = apply_patches(
            &body,
            &[
                PatchOp::Anchor {
                    find: "Intro.".into(),
                    replace: "Updated intro.".into(),
                },
                PatchOp::Anchor {
                    find: "Outro.".into(),
                    replace: "Updated outro.".into(),
                },
            ],
        )?;
        assert!(updated.contains(SAMPLE_DIAGRAM));
        assert!(updated.contains("Updated intro."));
        assert!(updated.contains("Updated outro."));
        Ok(())
    }
}
