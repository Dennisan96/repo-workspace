use super::*;

/// Provider-native child identities are local to this adapter and turn.
/// The session runtime adds the run ID before persisting any of these items.
pub(super) struct Child {
    id: String,
    pub items: Items,
    state: Option<&'static str>,
}

impl Child {
    pub fn new(native_id: &str) -> Self {
        Self {
            id: format!("subagent:{}", json!(native_id)),
            items: Items::default(),
            state: None,
        }
    }

    pub fn header(
        &mut self,
        name: Option<&str>,
        task: Option<&str>,
        state: Option<&'static str>,
        out: &mut Vec<Action>,
    ) {
        let mut item = json!({"id":self.id,"kind":"subagent"});
        if let Some(name) = name {
            item["name"] = json!(name);
        }
        if let Some(task) = task {
            item["task"] = json!(task);
        }
        if let Some(state) = state {
            self.state = Some(state);
            item["state"] = json!(state);
        }
        out.push(Action::Item {
            item,
            append: false,
        });
    }

    pub fn task_label(&self, label: &str, out: &mut Vec<Action>) {
        out.push(Action::Item {
            item: json!({"id":self.id,"kind":"subagent","taskLabel":label}),
            append: false,
        });
    }

    pub fn started_by_activity(&mut self, out: &mut Vec<Action>) {
        if self.state.is_none() {
            self.header(None, None, Some("Running"), out);
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self.state, Some("Done" | "Failed" | "Interrupted"))
    }

    pub fn summary(&self, id: &str, text: &str, out: &mut Vec<Action>) {
        let start = out.len();
        out.push(Action::Item {
            item: json!({"id":id,"kind":"notice","text":text}),
            append: false,
        });
        self.route(&mut out[start..]);
    }

    fn entry_id(&self, native_id: &Value) -> String {
        format!("{}:entry:{native_id}", self.id)
    }

    pub fn route(&self, actions: &mut [Action]) {
        for action in actions {
            match action {
                Action::Item { item, .. } => {
                    item["id"] = json!(self.entry_id(&item["id"]));
                    item["childId"] = json!(self.id);
                }
                Action::Output { item_id, .. } => {
                    *item_id = self.entry_id(&json!(item_id));
                }
                Action::Request(request) => request["childId"] = json!(self.id),
                _ => {}
            }
        }
    }
}
