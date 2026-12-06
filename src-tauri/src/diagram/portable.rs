use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use std::collections::HashMap;

use super::{blocks, diagram_in_fence, fence_at, line_text, validate_body, Diagram, Fence};

use super::flow::{EdgeStyle, FlowDiagram, Node, NodeKind};

const MARKER: &str = "<!-- repo-workspace-diagram:v1 ";
const MARKER_END: &str = " -->";

pub(super) fn label(text: &str) -> String {
    format!("\"{}\"", escaped_label(text, ""))
}

pub(super) fn escaped_label(text: &str, extra: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        if matches!(
            character,
            '"' | '#' | '|' | '<' | '>' | '&' | '`' | '%' | '\\'
        ) || extra.contains(character)
        {
            escaped.push_str(&format!("#{};", u32::from(character)));
        } else {
            escaped.push(character);
        }
    }
    escaped
}

pub(super) fn escape_mermaid_text(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '"' | '#' | '|' | '<' | '>' | '&' | '`' | '%' | '\\' | ':' | ';' | '{' | '}'
            | '\u{2028}' | '\u{2029}' => {
                escaped.push_str(&format!("#{};", u32::from(character)));
            }
            character => escaped.push(character),
        }
    }
    escaped
}

fn mermaid(diagram: &Diagram, ending: &str) -> String {
    let mut lines = vec!["```mermaid".to_owned()];
    let inline_title = matches!(diagram, Diagram::Gantt(_) | Diagram::Chart(_));
    if let Some(title) = diagram
        .title()
        .filter(|title| !inline_title && !title.trim().is_empty())
    {
        lines.extend([
            "---".to_owned(),
            format!(
                "title: {}",
                serde_json::to_string(title).expect("a string can be serialized")
            ),
            "---".to_owned(),
        ]);
    }
    match diagram {
        Diagram::Flow(flow) => flow_mermaid(flow, &mut lines),
        Diagram::Sequence(sequence) => sequence.mermaid(&mut lines),
        Diagram::State(state) => state.mermaid(&mut lines),
        Diagram::Er(er) => er.mermaid(&mut lines),
        Diagram::Class(class) => class.mermaid(&mut lines),
        Diagram::Gantt(gantt) => gantt.mermaid(&mut lines),
        Diagram::Chart(chart) => chart.mermaid(&mut lines),
    }
    lines.push("```".to_owned());
    lines.join(ending)
}

fn flow_mermaid(diagram: &FlowDiagram, lines: &mut Vec<String>) {
    lines.push("flowchart TD".to_owned());
    let nodes: HashMap<_, _> = diagram
        .nodes
        .iter()
        .enumerate()
        .map(|(index, node)| (node.id.as_str(), (index, node)))
        .collect();
    let node_line = |index: usize, node: &Node| {
        let label = label(&node.label);
        match node.kind {
            Some(NodeKind::Database) => format!("n{index}[({label})]"),
            Some(NodeKind::Queue) => format!("n{index}[[{label}]]"),
            Some(NodeKind::External) => format!("n{index}([{label}])"),
            Some(NodeKind::Decision) => format!("n{index}{{{label}}}"),
            Some(NodeKind::Terminal) => format!("n{index}(({label}))"),
            Some(NodeKind::Service) | None => format!("n{index}[{label}]"),
        }
    };
    for (index, group) in diagram.groups.iter().enumerate() {
        lines.push(format!("  subgraph g{index}[{}]", label(&group.label)));
        for id in &group.nodes {
            let (index, node) = nodes[id.as_str()];
            lines.push(format!("    {}", node_line(index, node)));
        }
        lines.push("  end".to_owned());
    }
    for (index, node) in diagram.nodes.iter().enumerate() {
        if !diagram
            .groups
            .iter()
            .any(|group| group.nodes.contains(&node.id))
        {
            lines.push(format!("  {}", node_line(index, node)));
        }
    }
    for edge in &diagram.edges {
        let (from, _) = nodes[edge.from.as_str()];
        let (to, _) = nodes[edge.to.as_str()];
        let text = edge.label.as_deref().filter(|text| !text.trim().is_empty());
        let label = text.map_or_else(String::new, |text| format!("|{}|", label(text)));
        let arrow = match edge.style {
            Some(EdgeStyle::Dashed) => "-.->",
            Some(EdgeStyle::Bidirectional) => "<-->",
            Some(EdgeStyle::Solid) | None => "-->",
        };
        lines.push(format!("  n{from} {arrow}{label} n{to}"));
    }
}

pub(crate) fn portable_markdown(source: &str) -> String {
    let Ok(diagrams) = blocks(source) else {
        // Existing repository Markdown can contain hand-written diagrams that
        // the workspace cannot parse. Keep their source bytes intact.
        return source.to_owned();
    };
    let mut markdown = String::with_capacity(source.len());
    let mut cursor = 0;
    for block in diagrams {
        markdown.push_str(&source[cursor..block.bytes.start]);
        let raw = &source[block.bytes.clone()];
        let ending = if raw.split_inclusive('\n').next().unwrap().ends_with("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        markdown.push_str(&mermaid(&block.diagram, ending));
        markdown.push_str(ending);
        markdown.push_str(MARKER);
        markdown.push_str(&URL_SAFE_NO_PAD.encode(raw));
        markdown.push_str(MARKER_END);
        if raw.ends_with('\n') {
            markdown.push_str(ending);
        }
        cursor = block.bytes.end;
    }
    markdown.push_str(&source[cursor..]);
    markdown
}

fn decode(marker: &str, portable: &str) -> Option<String> {
    let encoded = line_text(marker)
        .strip_prefix(MARKER)?
        .strip_suffix(MARKER_END)?;
    let authored = String::from_utf8(URL_SAFE_NO_PAD.decode(encoded).ok()?).ok()?;
    let diagram = diagram_in_fence(&authored)?;
    // Only reverse a generated pair. An edited Mermaid diagram is repository
    // source in its own right and must survive the next save as written.
    let portable = portable.replace("\r\n", "\n");
    (portable == mermaid(&diagram, "\n") + "\n").then_some(authored)
}

pub(crate) fn restore_markdown(source: &str) -> String {
    let mut markdown = String::with_capacity(source.len());
    let mut lines = source.split_inclusive('\n').peekable();
    let mut active: Option<(Fence, Option<usize>)> = None;
    let mut offset = 0;
    let mut cursor = 0;
    while let Some(line) = lines.next() {
        let start = offset;
        offset += line.len();
        let text = line_text(line);
        let Some((fence, info)) = fence_at(text) else {
            continue;
        };
        if let Some((open, portable)) = active {
            if fence.marker == open.marker && fence.length >= open.length && info.is_empty() {
                active = None;
                if let Some(start) = portable {
                    if let Some(authored) = lines
                        .peek()
                        .and_then(|marker| decode(marker, &source[start..offset]))
                    {
                        markdown.push_str(&source[cursor..start]);
                        markdown.push_str(&authored);
                        offset += lines.next().unwrap().len();
                        cursor = offset;
                    }
                }
            }
        } else {
            active = Some((fence, (text == "```mermaid").then_some(start)));
        }
    }
    if cursor == 0 {
        return source.to_owned();
    }
    markdown.push_str(&source[cursor..]);
    if validate_body(&markdown).is_ok() {
        markdown
    } else {
        source.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeline_and_quantitative_charts_round_trip_with_exact_authored_bytes() {
        let timeline = r#"{"type":"gantt","id":"rollout","title":"Launch","unit":"sprint","start_date":"2024-02-29","sections":[{"id":"ship","label":"Ship"}],"tasks":[{"id":"test","section":"ship","label":"Test: check","start":1,"duration":1,"status":"critical"},{"id":"launch","section":"ship","label":"Launch","start":2,"duration":0,"kind":"milestone","depends_on":["test"]}]}"#;
        let bars = r#"{"type":"chart","id":"latency","title":"Search","chart_kind":"bar","x_label":"Traffic","y_label":"p99","y_unit":"ms","categories":["Canary","All"],"series":[{"id":"search","label":"Search","values":[120,150]}],"thresholds":[{"id":"sla","label":"SLA","value":200}]}"#;
        let trend = bars
            .replace("latency", "trend")
            .replace("\"bar\"", "\"line\"");
        let body = format!(
            "Before.\r\n\r\n```workspace-diagram\r\n{timeline}\r\n```\r\n\r\n```workspace-diagram\n{bars}\n```\n\n```workspace-diagram\n{trend}\n```"
        );
        let markdown = portable_markdown(&body);
        for part in [
            "gantt\r\n  dateFormat YYYY-MM-DD",
            "title Launch",
            "section Ship",
            "Test#58; check :crit, t0, 2024-03-14, 1209600000ms",
            "Launch :milestone, t1, 2024-03-28, 0ms",
            "xychart-beta",
            r#"title "Search""#,
            r#"x-axis "Traffic" ["Canary", "All"]"#,
            r#"y-axis "p99 (ms)" 0 --> 200"#,
            "bar [120, 150]",
            "line [120, 150]",
        ] {
            assert!(markdown.contains(part), "{part} missing from {markdown}");
        }
        assert_eq!(restore_markdown(&markdown), body);
    }

    #[test]
    fn er_and_class_mermaid_round_trip_with_annotations_and_labels() -> anyhow::Result<()> {
        let mut fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/er-class.json"))?;
        fixture["class"]["relations"].as_array_mut().unwrap().extend([
            serde_json::json!({"id":"alias","from":"invoice","to":"store","kind":"associates"}),
            serde_json::json!({"id":"inherits","from":"service","to":"service","kind":"inherits","label":"Use \"quotes\" | # and braces: {}"})
        ]);
        fixture["er"]["entities"][0]["label"] = serde_json::json!("Customer \"account\"");
        let authored = format!("Intro.\r\n\r\n```workspace-diagram\r\n{}\r\n```\r\n\r\n```workspace-diagram\r\n{}\r\n```",
            fixture["er"], fixture["class"]);
        let portable = portable_markdown(&authored);
        for line in [
            "erDiagram",
            "classDiagram",
            r#"e0["Customer #34;account#34;"] {"#,
            "uuid account_id PK",
            "varchar(254) billing_email UK",
            "uuid account_id FK",
            r#"text tax_number "nullable""#,
            r#"e0 ||--o{ e1 : "Receives""#,
            r#"e1 ||--|{ e2 : "Contains""#,
            r#"e1 ||..o| e3 : "Settled by""#,
            r#"e0 |o..o{ e0 : "Parent account""#,
            r#"class c1["InvoiceStore"] {"#,
            "<<interface>>",
            "#retry(invoice: Invoice)",
            "c2 ..|> c1 : Persists through",
            "c0 ..> c1 : Uses",
            "c0 *-- c3 : Creates",
            "c2 o-- c3 : Stores",
            "c3 --> c1",
            "c0 --|> c0 : Use #34;quotes#34; #124; #35; and braces#58; #123;#125;",
        ] {
            assert!(
                portable.lines().any(|candidate| candidate.trim() == line),
                "{line} missing:\n{portable}"
            );
        }
        assert_eq!(restore_markdown(&portable), authored);
        assert_eq!(
            restore_markdown(&portable.replace("Contains", "Holds"))
                .matches("```workspace-diagram")
                .count(),
            1
        );
        Ok(())
    }

    #[test]
    fn flow_extensions_round_trip_with_labeled_and_unlabeled_arrows() {
        let graph = r#"{"type":"flow","id":"flow","nodes":[{"id":"start","label":"Start","kind":"terminal"},{"id":"check","label":"Valid?","kind":"decision"}],"edges":[{"id":"a","from":"start","to":"check","style":"dashed","label":"Check"},{"id":"b","from":"start","to":"check","style":"dashed"},{"id":"c","from":"check","to":"start","style":"bidirectional","label":"Sync"},{"id":"d","from":"check","to":"start","style":"bidirectional"}]}"#;
        let authored = format!(
            "```workspace-diagram
{graph}
```
"
        );
        let portable = portable_markdown(&authored);
        for line in [
            r#"n0(("Start"))"#,
            r#"n1{"Valid?"}"#,
            r#"n0 -.->|"Check"| n1"#,
            "n0 -.-> n1",
            r#"n1 <-->|"Sync"| n0"#,
            "n1 <--> n0",
        ] {
            assert!(
                portable.lines().any(|candidate| candidate.trim() == line),
                "{portable}"
            );
        }
        assert_eq!(restore_markdown(&portable), authored);
    }

    #[test]
    fn round_trip_preserves_original_bytes_and_leaves_edited_mermaid_untouched() {
        let graph = r#"{"id":"flow","title":"Use \"quotes\"","nodes":[{"id":"api","label":"API #1","kind":"service","position":[-11,250]},{"id":"db","label":"Data <pending>","kind":"database"}],"edges":[{"id":"store","from":"api","to":"db","label":"write | read"}],"groups":[{"id":"zone","label":"Trusted zone","nodes":["api","db"]}]}"#;
        let original = format!(
            "Intro\r\n\r\n````md\r\n```workspace-diagram\r\nexample\r\n```\r\n````\r\n\r\n```workspace-diagram \r\n{graph}\r\n```\r\n\r\nKeep the footer."
        );
        let exported = portable_markdown(&original);
        assert!(exported.contains("```mermaid\r\n"));
        assert!(exported.contains("subgraph g0[\"Trusted zone\"]"));
        assert!(exported.contains("n0[\"API #35;1\"]"));
        assert!(exported.contains("n1[(\"Data #60;pending#62;\")]"));
        assert!(exported.contains("n0 -->|\"write #124; read\"| n1"));
        assert_eq!(restore_markdown(&exported), original);
        assert_eq!(portable_markdown(&restore_markdown(&exported)), exported);
        let edited = exported.replace("Trusted zone", "Private zone");
        assert_eq!(restore_markdown(&edited), edited);
        assert_eq!(portable_markdown(&edited), edited);
        let final_without_newline = format!("```workspace-diagram\n{graph}\n```");
        assert_eq!(
            restore_markdown(&portable_markdown(&final_without_newline)),
            final_without_newline
        );
    }
}
