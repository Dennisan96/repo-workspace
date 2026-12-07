use super::*;
use crate::output_images::{Content, Output, Part, Source, Unavailable};

const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGOQqzjxnxLMMGrAqAGjBgwXAwC6dV0fK4JiqwAAAABJRU5ErkJggg==";
const CHILD: &str = "image-child";
const CHILD_TURN: &str = "child-turn";
const TURN: &str = "fixture-turn";

fn parts<'a>(actions: &'a [Action], id: &str) -> &'a [Part] {
    actions
        .iter()
        .find_map(|action| match action {
            Action::Output {
                item_id,
                output: Output::Parts(parts),
            } if item_id == id => Some(parts.as_slice()),
            _ => None,
        })
        .expect("ordered output")
}

fn start_codex() -> Provider {
    let (mut provider, replay) = codex_before_acceptance();
    provider.receive(replay[6].clone());
    provider
}

fn codex_event(thread: &str, turn: &str, event_item: Value) -> Value {
    json!({"method":"item/completed","params":{"threadId":thread,"turnId":turn,"item":event_item}})
}

fn end_codex() -> Value {
    json!({"method":"turn/completed","params":{"threadId":CODEX_THREAD,"turn":{"id":TURN,"status":"completed","items":[]}}})
}

#[test]
fn codex_image_outputs_keep_call_identity_status_and_order() {
    let mut provider = start_codex();
    let url = format!("data:image/png;base64,{PNG}");
    for (entry, expected) in [
        (
            json!({"id":"view","type":"imageView","path":"/repo/pixel.png"}),
            "Done",
        ),
        (
            json!({"id":"dynamic","type":"dynamicToolCall","tool":"Results","status":"failed","success":false,
            "contentItems":[{"type":"inputText","text":"Before"},{"type":"inputImage","imageUrl":url},{"type":"inputText","text":"After"}]}),
            "Failed",
        ),
        (
            json!({"id":"function","type":"functionCallOutput","name":"Results",
            "output":[{"type":"input_text","text":"Before"},{"type":"input_image","image_url":url},{"type":"input_text","text":"After"}]}),
            "Done",
        ),
        (
            json!({"id":"mcp","type":"mcpToolCall","tool":"Results","server":"fixture","status":"completed",
            "result":{"content":[{"type":"text","text":"Before"},{"type":"image","mimeType":"image/png","data":PNG},{"type":"text","text":"After"}],
                       "structuredContent":{"report":"also supplied"}}}),
            "Done",
        ),
    ] {
        let id = entry["id"].as_str().unwrap().to_owned();
        let actions = provider.receive(codex_event(CODEX_THREAD, TURN, entry));
        assert_eq!(item(&actions, &id).0["state"], expected);
        let output = parts(&actions, &id);
        if id == "view" {
            assert!(
                matches!(&output[0].content, Content::Image { source: Source::Workspace { path, .. }, .. } if path == "/repo/pixel.png")
            );
        } else {
            assert_eq!(
                output.iter().map(|part| part.slot).collect::<Vec<_>>(),
                vec![0, 1, 2]
            );
            assert_eq!(output[0].content, Content::Text("Before".into()));
            assert!(
                matches!(&output[1].content, Content::Image { source: Source::Inline { base64, .. }, .. } if base64 == PNG)
            );
            assert_eq!(output[2].content, Content::Text("After".into()));
        }
    }
}

#[test]
fn codex_settles_late_replayed_and_child_generation_on_each_final_answer() {
    let mut provider = start_codex();
    let opened = provider.receive(json!({"method":"thread/started","params":{"thread":{"id":CHILD,"parentThreadId":CODEX_THREAD}}}));
    assert!(
        opened.iter().any(|a| matches!(a, Action::Write(_))),
        "{opened:?}"
    );
    let image = json!({"id":"same","type":"imageGeneration","status":"completed","result":PNG});
    provider.receive(codex_event(CHILD, CHILD_TURN, image.clone()));
    provider.receive(codex_event(CHILD, CHILD_TURN, json!({"id":"progress","type":"agentMessage","phase":"commentary","text":"I will draw it."})));
    let answer = codex_event(
        CODEX_THREAD,
        TURN,
        json!({"id":"final","type":"agentMessage","phase":"final_answer","text":"Here it is."}),
    );
    assert_eq!(
        item(&provider.receive(answer), "final").0["text"],
        "Here it is."
    );
    assert!(provider.receive(end_codex()).is_empty());
    assert!(provider.settle_deadline().is_some());
    assert!(provider
        .receive(codex_event("unrelated", TURN, image.clone()))
        .is_empty());
    assert_eq!(
        item(
            &provider.receive(codex_event(CODEX_THREAD, TURN, image.clone())),
            "same"
        )
        .0["state"],
        "Done"
    );
    provider.receive(codex_event(CODEX_THREAD, TURN, image));
    provider.receive(codex_event(
        CODEX_THREAD,
        TURN,
        json!({"id":"another","type":"imageGeneration","status":"failed","result":""}),
    ));
    let actions = provider.settle();
    assert_eq!(parts(&actions, "final").len(), 2);
    assert!(matches!(
        &parts(&actions, "final")[1].content,
        Content::Image {
            source: Source::Unavailable(Unavailable::ProviderFailed),
            ..
        }
    ));
    let child_answer = r#"subagent:"image-child":entry:"generated-answer:same""#;
    assert_eq!(
        item(&actions, child_answer).0["childId"],
        r#"subagent:"image-child""#
    );
    assert_eq!(parts(&actions, child_answer).len(), 1);
    assert_eq!(actions.last(), Some(&Action::Finished { error: None }));
    assert!(provider.receive(end_codex()).is_empty());
}

#[test]
fn finished_child_publishes_images_before_the_parent_finishes() {
    let mut provider = start_codex();
    provider.receive(json!({"method":"thread/started","params":{"thread":{"id":CHILD,"parentThreadId":CODEX_THREAD}}}));
    let image = |id: &str| {
        codex_event(
            CHILD,
            CHILD_TURN,
            json!({"id":id,"type":"imageGeneration","status":"completed","result":PNG}),
        )
    };
    let answer = r#"subagent:"image-child":entry:"generated-answer:first""#;
    provider.receive(image("first"));
    let done = json!({"method":"turn/completed","params":{"threadId":CHILD,"turn":{"id":CHILD_TURN,"status":"completed","items":[]}}});
    let completed = provider.receive(done.clone());
    assert_eq!(parts(&completed, answer)[0].slot, 0);
    assert_eq!(parts(&provider.receive(image("late")), answer)[0].slot, 1);
    for event in [image("first"), done] {
        assert!(!provider
            .receive(event)
            .iter()
            .any(|action| matches!(action, Action::Output { .. })));
    }
    assert!(provider.settle_deadline().is_none());
}

#[test]
fn completed_child_reads_withheld_output_while_the_parent_is_active() {
    let mut provider = start_codex();
    provider.receive(json!({"method":"thread/started","params":{"thread":{"id":CHILD,"parentThreadId":CODEX_THREAD}}}));
    let mut tool = json!({"id":"plot","type":"mcpToolCall","status":"completed","server":"charts","tool":"preview",
        "result":{"content":[{"type":"text","text":"[redacted]"}]}});
    provider.receive(codex_event(CHILD, CHILD_TURN, tool.clone()));
    let actions = provider.receive(json!({"method":"turn/completed","params":{"threadId":CHILD,"turn":{"id":CHILD_TURN,"status":"completed"}}}));
    let request = write(&actions);
    assert_eq!(request["params"]["threadId"], CHILD);
    assert_eq!(request["params"]["turnId"], CHILD_TURN);
    let id = r#"subagent:"image-child":entry:"plot""#;
    assert!(matches!(
        &parts(&actions, id)[0].content,
        Content::Image {
            source: Source::Unavailable(Unavailable::ProviderRedacted),
            ..
        }
    ));
    tool["result"]["content"] = json!([{"type":"image","mimeType":"image/png","data":PNG}]);
    let recovered = provider
        .receive(json!({"id":request["id"],"result":{"data":[{"turnId":CHILD_TURN,"item":tool}]}}));
    assert!(
        matches!(&parts(&recovered,id)[0].content, Content::Image { source:Source::Inline {base64,..}, .. } if base64 == PNG)
    );
    assert!(provider.settle_deadline().is_none());
}

#[test]
fn codex_reconciles_only_matching_history_and_finishes_unavailable_references() {
    let mut provider = start_codex();
    let withheld = json!({"id":"tool","type":"mcpToolCall","tool":"Read","server":"fixture","status":"completed","result":{"content":[{"type":"text","text":"[redacted]"}]}});
    let opaque = json!({"id":"opaque","type":"imageGeneration","status":"completed","fileId":"/repo/pixel.png"});
    provider.receive(codex_event(CODEX_THREAD, TURN, withheld));
    provider.receive(codex_event(CODEX_THREAD, TURN, opaque));
    let actions = provider.receive(end_codex());
    let request = write(&actions);
    assert_eq!(request["method"], "thread/items/list");
    assert_eq!(request["params"]["threadId"], CODEX_THREAD);
    assert_eq!(request["params"]["turnId"], TURN);
    let recovered = json!({"id":"tool","type":"mcpToolCall","tool":"Read","server":"fixture","status":"completed",
        "result":{"content":[{"type":"text","text":"Recovered"},{"type":"image","mimeType":"image/png","data":PNG}]}});
    let response = provider.receive(json!({"id":request["id"],"result":{"data":[
        {"turnId":"old-turn","item":{"id":"opaque","type":"imageGeneration","status":"completed","result":PNG}},
        {"turnId":TURN,"item":{"id":"tool","type":"mcpToolCall","tool":"Read","server":"another-server",
            "status":"completed","result":{"content":[{"type":"text","text":"Wrong call"}]}}},
        {"turnId":TURN,"item":recovered}
    ]}}));
    assert_eq!(parts(&response, "tool").len(), 2);
    let final_actions = provider.settle();
    assert!(matches!(
        &parts(&final_actions, "generated-answer:opaque")[0].content,
        Content::Image {
            source: Source::Generated {
                base64: None,
                artifact: None,
                missing: Unavailable::ProviderReference
            },
            ..
        }
    ));
}

#[test]
fn codex_interrupt_publishes_ready_generation_without_waiting_for_history() {
    let mut provider = start_codex();
    provider.receive(codex_event(
        CODEX_THREAD,
        TURN,
        json!({"id":"one","type":"imageGeneration","status":"completed","result":PNG}),
    ));
    provider.receive(codex_event(
        CODEX_THREAD,
        TURN,
        json!({"id":"two","type":"imageGeneration","status":"completed","fileId":"reference"}),
    ));
    provider.interrupt().unwrap();
    let actions = provider.receive(json!({"method":"turn/completed","params":{
        "threadId":CODEX_THREAD,"turn":{"id":TURN,"status":"interrupted"}
    }}));
    assert_eq!(parts(&actions, "generated-answer:one").len(), 2);
    assert_eq!(
        actions.last(),
        Some(&Action::Interrupted("Turn stopped.".into()))
    );
    assert!(provider.settle_deadline().is_none());
}

#[test]
fn claude_matches_mixed_result_blocks_in_root_and_child_even_when_the_ids_match() {
    let mut provider = adapter(ProviderKind::Claude, Some(CLAUDE_SESSION), None);
    provider.start("Read the sample images.").unwrap();
    provider.receive(fixture(include_str!("fixtures/claude.ndjson"))[1].clone());
    provider.receive(json!({"type":"assistant","message":{"id":"root","content":[
        {"type":"tool_use","id":"task","name":"Agent","input":{"description":"Check the child image"}},
        {"type":"tool_use","id":"same","name":"Read","input":{"file_path":"root.png"}}
    ]}}));
    provider.receive(
        json!({"type":"assistant","parent_tool_use_id":"task","message":{"id":"child","content":[
            {"type":"tool_use","id":"same","name":"Read","input":{"file_path":"child.png"}}
        ]}}),
    );
    for (parent, id, error, label) in [
        (
            json!("task"),
            r#"subagent:"task":entry:"same""#,
            true,
            "child",
        ),
        (Value::Null, "same", false, "root"),
    ] {
        let result = json!({"type":"user","parent_tool_use_id":parent,"message":{"content":[
            {"type":"tool_result","tool_use_id":"unknown","content":[{"type":"text","text":"Wrong call"}]},
            {"type":"tool_result","tool_use_id":"same","is_error":error,"content":[
               {"type":"text","text":label},{"type":"image","source":{"type":"base64","media_type":"image/png","data":PNG}},
               {"type":"text","text":"After the image"}]}
        ]}});
        for _ in 0..2 {
            let actions = provider.receive(result.clone());
            let received = item(&actions, id).0;
            assert_eq!(received["state"], if error { "Failed" } else { "Done" });
            assert!(received["detail"].is_null());
            let output = parts(&actions, id);
            assert_eq!(output.len(), 3);
            assert_eq!(output[0].content, Content::Text(label.into()));
            assert!(
                matches!(&output[1].content, Content::Image { source:Source::Inline {base64,..},.. } if base64 == PNG)
            );
            assert_eq!(output[2].content, Content::Text("After the image".into()));
            assert!(!actions.iter().any(|action| matches!(action, Action::Output { item_id,.. } if item_id.contains("unknown"))));
        }
    }
}
