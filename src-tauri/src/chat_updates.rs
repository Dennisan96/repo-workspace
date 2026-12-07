use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const EVENT: &str = "workspace-chat-update";
pub const DELTA_INTERVAL: Duration = Duration::from_millis(24);
// Measure the tail in UTF-16 code units so browser cursors can slice it directly.
pub const OUTPUT_LIMIT: usize = 16 * 1024;
const REPLAY_SESSIONS: usize = 64;
const REPLAY_FRAMES: usize = 128;
const OUTBOX_FRAMES: usize = 128;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    pub host_epoch: String,
    pub run_id: String,
    pub through_seq: u64,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Op {
    UpsertItem {
        item: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        before_id: Option<String>,
    },
    AppendText {
        item_id: String,
        text: String,
    },
    AppendOutput {
        item_id: String,
        text: String,
        // Number of UTF-16 code units retained from the previous output's end.
        keep: usize,
        truncated: bool,
    },
}

pub fn output_tail(text: &str, mut limit: usize) -> &str {
    for (offset, ch) in text.char_indices().rev() {
        if ch.len_utf16() > limit {
            return &text[offset + ch.len_utf8()..];
        }
        limit -= ch.len_utf16();
    }
    text
}

impl Op {
    pub fn upsert(item: Value) -> Self {
        Self::UpsertItem {
            item,
            before_id: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    v: u8,
    session_id: String,
    pub run_id: Option<String>,
    host_epoch: String,
    pub seq: u64,
    durable_revision: i64,
    #[serde(flatten)]
    pub body: Body,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Body {
    Delta {
        ops: Vec<Op>,
    },
    Checkpoint {
        base_revision: i64,
        through_seq: u64,
        ops: Vec<Op>,
        // Omitted fields keep their old values. Null represents a cleared value.
        #[serde(skip_serializing_if = "Option::is_none")]
        turn: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        unread_completion: Option<crate::session_store::Completion>,
        #[serde(skip_serializing_if = "serde_json::Map::is_empty")]
        chat: serde_json::Map<String, Value>,
    },
    Invalidate {
        #[serde(flatten)]
        scope: Scope,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "scope",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Scope {
    Draft {
        draft_version: String,
    },
    Followup {
        #[serde(flatten)]
        view: crate::session_followup::QueueView,
    },
    Snapshot,
    Catalog,
}

impl Scope {
    fn key(&self) -> u8 {
        match self {
            Self::Draft { .. } => 0,
            Self::Followup { .. } => 1,
            Self::Snapshot => 2,
            Self::Catalog => 3,
        }
    }
}

#[derive(Default)]
struct Outgoing {
    frames: VecDeque<Arc<Frame>>,
    overflow: HashMap<(String, u8), Arc<Frame>>,
    closed: bool,
}

#[derive(Default)]
struct Outbox {
    pending: Mutex<Outgoing>,
    ready: Condvar,
}

impl Outbox {
    fn receive(&self) -> Option<Arc<Frame>> {
        let mut pending = self.pending.lock().unwrap();
        loop {
            if let Some(frame) = pending.frames.pop_front() {
                return Some(frame);
            }
            // Sideband invalidations have their own ordering across runs.
            if let Some(key) = pending
                .overflow
                .iter()
                .min_by_key(|(_, frame)| frame.seq)
                .map(|(key, _)| key.clone())
            {
                return pending.overflow.remove(&key);
            }
            if pending.closed {
                return None;
            }
            pending = self.ready.wait(pending).unwrap();
        }
    }
}

type History = VecDeque<(String, VecDeque<Arc<Frame>>)>;

pub struct Publisher {
    epoch: String,
    invalidation_seq: AtomicU64,
    history: Mutex<History>,
    outbox: std::sync::OnceLock<Arc<Outbox>>,
}

impl Default for Publisher {
    fn default() -> Self {
        static INSTANCE: AtomicU64 = AtomicU64::new(0);
        let started = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Self {
            epoch: format!(
                "{}-{}-{}",
                started.as_nanos(),
                std::process::id(),
                INSTANCE.fetch_add(1, Ordering::Relaxed)
            ),
            invalidation_seq: AtomicU64::new(0),
            history: Mutex::default(),
            outbox: std::sync::OnceLock::new(),
        }
    }
}

impl Drop for Publisher {
    fn drop(&mut self) {
        if let Some(outbox) = self.outbox.get() {
            outbox.pending.lock().unwrap().closed = true;
            outbox.ready.notify_one();
        }
    }
}

impl Publisher {
    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn attach(&self, sink: impl Fn(&Frame) + Send + 'static) {
        let outbox = Arc::new(Outbox::default());
        assert!(self.outbox.set(outbox.clone()).is_ok());
        std::thread::spawn(move || {
            while let Some(frame) = outbox.receive() {
                sink(&frame);
            }
        });
    }

    pub fn cursor(&self, run_id: &str, through_seq: u64) -> Cursor {
        Cursor {
            host_epoch: self.epoch.clone(),
            run_id: run_id.into(),
            through_seq,
        }
    }

    pub fn publish(&self, session: &str, cursor: &Cursor, revision: i64, body: Body) {
        let frame = Arc::new(Frame {
            v: 1,
            session_id: session.into(),
            run_id: Some(cursor.run_id.clone()),
            host_epoch: self.epoch.clone(),
            seq: cursor.through_seq,
            durable_revision: revision,
            body,
        });
        let mut history = self.history.lock().unwrap();
        let mut frames = history
            .iter()
            .position(|(id, _)| id == session)
            .and_then(|index| history.remove(index))
            .map(|(_, frames)| frames)
            .unwrap_or_default();
        if frames
            .back()
            .is_some_and(|last| last.run_id != frame.run_id)
        {
            frames.clear();
        }
        if frames.len() == REPLAY_FRAMES {
            frames.pop_front();
        }
        frames.push_back(frame.clone());
        if history.len() == REPLAY_SESSIONS {
            history.pop_front();
        }
        history.push_back((session.into(), frames));
        self.send(frame);
    }

    fn invalidation(&self, session: &str, revision: i64, scope: Scope) -> Arc<Frame> {
        Arc::new(Frame {
            v: 1,
            session_id: session.into(),
            run_id: None,
            host_epoch: self.epoch.clone(),
            seq: self.invalidation_seq.fetch_add(1, Ordering::Relaxed) + 1,
            durable_revision: revision,
            body: Body::Invalidate { scope },
        })
    }

    pub fn invalidate(&self, session: &str, revision: i64, scope: Scope) {
        // Serialize enqueue with the publish path and other invalidations.
        let _history = self.history.lock().unwrap();
        self.send(self.invalidation(session, revision, scope));
    }

    pub fn queue_updated(&self, db: &rusqlite::Connection, session: &str, revision: i64) {
        // Read and enqueue together so overlapping updates cannot publish an older queue last.
        let _history = self.history.lock().unwrap();
        match crate::session_followup::view(db, session) {
            Ok(view) => self.send(self.invalidation(session, revision, Scope::Followup { view })),
            Err(error) => eprintln!("Could not read queued messages: {error}"),
        }
    }

    fn send(&self, frame: Arc<Frame>) {
        let Some(outbox) = self.outbox.get() else {
            return;
        };
        let mut pending = outbox.pending.lock().unwrap();
        if pending.overflow.is_empty() && pending.frames.len() < OUTBOX_FRAMES {
            pending.frames.push_back(frame);
        } else {
            // Never wait for the host transport. Replace missed transcript frames
            // with one resync per affected session, preserving independent sidebands.
            let frame = if matches!(frame.body, Body::Invalidate { .. }) {
                frame
            } else {
                self.invalidation(&frame.session_id, frame.durable_revision, Scope::Snapshot)
            };
            let Body::Invalidate { scope } = &frame.body else {
                unreachable!()
            };
            pending
                .overflow
                .insert((frame.session_id.clone(), scope.key()), frame);
        }
        outbox.ready.notify_one();
    }

    pub fn forget(&self, session: &str, run: Option<&str>) {
        let matches_run = |frame: &Frame| run.is_none() || frame.run_id.as_deref() == run;
        let mut history = self.history.lock().unwrap();
        history.retain(|(id, frames)| {
            id != session || !frames.back().is_some_and(|frame| matches_run(frame))
        });
        if let Some(outbox) = self.outbox.get() {
            let mut pending = outbox.pending.lock().unwrap();
            pending
                .frames
                .retain(|frame| frame.session_id != session || !matches_run(frame));
            if run.is_none() {
                pending.overflow.retain(|(id, _), _| id != session);
            }
        }
    }

    pub fn replay(&self, session: &str, cursor: Option<&Cursor>, revision: i64) -> Vec<Arc<Frame>> {
        let history = self.history.lock().unwrap();
        let frames = history.iter().find(|(id, _)| id == session).map(|(_, f)| f);
        if let (Some(frames), Some(cursor)) = (frames, cursor) {
            let first = frames.front().unwrap();
            let last = frames.back().unwrap();
            if cursor.host_epoch == self.epoch
                && first.run_id.as_deref() == Some(&cursor.run_id)
                && cursor.through_seq >= first.seq - 1
                && cursor.through_seq <= last.seq.saturating_add(1)
            {
                return frames
                    .iter()
                    .filter(|f| f.seq > cursor.through_seq)
                    .cloned()
                    .collect();
            }
        } else if frames.is_none() && cursor.is_none() {
            return Vec::new();
        }
        vec![self.invalidation(session, revision, Scope::Snapshot)]
    }
}

pub fn batch(ops: &mut Vec<Op>, op: Op) {
    if let (
        Some(Op::AppendOutput {
            item_id: previous_id,
            text: previous_text,
            keep: previous_keep,
            truncated: previous_truncated,
        }),
        Op::AppendOutput {
            item_id,
            text,
            keep,
            truncated,
        },
    ) = (ops.last_mut(), &op)
    {
        if previous_id == item_id {
            let tail = output_tail(previous_text, *keep);
            *previous_keep = keep.saturating_sub(tail.encode_utf16().count());
            let mut combined = String::with_capacity(tail.len() + text.len());
            combined.push_str(tail);
            combined.push_str(text);
            *previous_text = combined;
            *previous_truncated = *truncated;
            return;
        }
    }
    if let (
        Some(Op::AppendText {
            item_id: previous_id,
            text: previous_text,
        }),
        Op::AppendText { item_id, text },
    ) = (ops.last_mut(), &op)
    {
        if previous_id == item_id {
            previous_text.push_str(text);
            return;
        }
    }
    ops.push(op);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc;

    fn delta(publisher: &Publisher, session: &str, run: &str, seq: u64) {
        publisher.publish(
            session,
            &publisher.cursor(run, seq),
            3,
            Body::Delta {
                ops: vec![Op::AppendText {
                    item_id: format!("{run}:reply"),
                    text: seq.to_string(),
                }],
            },
        );
    }

    #[test]
    fn coalesces_only_adjacent_appends() {
        let append = |item_id: &str, text: &str| Op::AppendText {
            item_id: item_id.into(),
            text: text.into(),
        };
        let mut batch_ops = Vec::new();
        for op in [
            append("a", "one"),
            append("a", " two"),
            append("b", "three"),
            append("a", "four"),
        ] {
            batch(&mut batch_ops, op);
        }
        assert_eq!(
            batch_ops,
            vec![
                append("a", "one two"),
                append("b", "three"),
                append("a", "four")
            ]
        );
    }

    #[test]
    fn replay_is_ordered_isolated_and_bounded() {
        let publisher = Publisher::default();
        for seq in 1..=REPLAY_FRAMES as u64 + 1 {
            delta(&publisher, "a", "run", seq);
        }
        delta(&publisher, "b", "other", 1);
        let frames = publisher.replay("a", Some(&publisher.cursor("run", 1)), 3);
        assert_eq!(frames.len(), REPLAY_FRAMES);
        assert!(frames
            .iter()
            .enumerate()
            .all(|(i, frame)| frame.seq == i as u64 + 2 && frame.session_id == "a"));
        let stale = publisher.replay("a", Some(&publisher.cursor("run", 0)), 3);
        assert_eq!(
            serde_json::to_value(stale[0].as_ref()).unwrap()["scope"],
            "snapshot"
        );

        let previous_epoch = Publisher::default();
        let stale = publisher.replay("a", Some(&previous_epoch.cursor("run", 4)), 3);
        assert_eq!(
            serde_json::to_value(stale[0].as_ref()).unwrap()["scope"],
            "snapshot"
        );

        delta(&publisher, "a", "next", 1);
        let stale = publisher.replay("a", Some(&publisher.cursor("run", 5)), 3);
        assert_eq!(
            serde_json::to_value(stale[0].as_ref()).unwrap()["scope"],
            "snapshot"
        );
        publisher.forget("a", None);
        assert!(publisher.replay("a", None, 0).is_empty());
    }

    #[test]
    fn a_blocked_sink_gets_a_snapshot_invalidation_even_when_the_run_goes_idle() {
        let publisher = Publisher::default();
        let (first, started) = mpsc::channel();
        let (unblock, gate) = mpsc::channel();
        let (send, receive) = mpsc::channel();
        publisher.attach(move |frame| {
            if frame.run_id.is_some() && frame.seq == 1 {
                first.send(()).unwrap();
                gate.recv_timeout(Duration::from_secs(5)).unwrap();
            }
            send.send(serde_json::to_value(frame).unwrap()).unwrap();
        });
        delta(&publisher, "a", "run", 1);
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        for seq in 2..=OUTBOX_FRAMES as u64 + 5 {
            delta(&publisher, "a", "run", seq);
        }
        let root = tempfile::tempdir().unwrap();
        let db = crate::session_store::open(root.path()).unwrap();
        publisher.queue_updated(&db, "a", 3);
        unblock.send(()).unwrap();
        for _ in 0..=OUTBOX_FRAMES {
            assert_eq!(
                receive.recv_timeout(Duration::from_secs(5)).unwrap()["kind"],
                "delta"
            );
        }
        let reset = receive.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(reset["scope"], "snapshot");
        assert_eq!(reset["sessionId"], "a");
        let sideband = receive.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(sideband["scope"], "followup");
        assert_eq!(sideband.get("followup"), Some(&json!(null)));
        assert_eq!(sideband["queue"], json!([]));
        assert_eq!(sideband.get("queuePausedReason"), Some(&json!(null)));
    }
}
