//! Project checkpoint / restore / log / diff — the agent-facing
//! history primitives (docs/rimecut-cli-for-agent.md §4 D6).
//!
//! Deliberately plain data: a checkpoint is a full-document snapshot
//! (documents are small, kB-range JSON, so copy-on-checkpoint beats
//! inverse-patch journals for agent-sized histories). The snapshot is
//! stored as canonical `serde_json::Value` — this crate must stay
//! independent of the `rimecut-headless` contract crate (dependency
//! direction: contract below, SDK above; P0 Task 0.1). The command log
//! records what was applied, not how to undo it — restore jumps to a
//! snapshot, making forks O(1) for the session-tree pattern agents use
//! (fork point = checkpoint id).

/// One applied command + the revision it produced.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryEntry {
    pub command_id: String,
    pub kind: String,
    pub revision: u64,
    /// Checkpoint id if the revision was checkpointed at apply time.
    pub checkpoint_id: Option<String>,
    /// Wall-clock apply time (unix ms) — host-supplied, 0 in tests.
    pub recorded_at_ms: u64,
}

/// Opaque checkpoint: a document snapshot (canonical JSON) addressed by
/// id, plus the revision counter it was taken at.
#[derive(Debug, Clone)]
pub struct Checkpoint {
    pub id: String,
    pub revision: u64,
    pub document: serde_json::Value,
}

/// In-memory project history: append-only log + named checkpoints.
///
/// Hosts (CLI serve loop, in-process invoke bridge) record every applied
/// command and snapshot at agent-chosen fork points. Not persisted —
/// durability is the host's project-file concern.
#[derive(Debug, Default)]
pub struct ProjectHistory {
    entries: Vec<HistoryEntry>,
    checkpoints: Vec<Checkpoint>,
}

impl ProjectHistory {
    pub fn new() -> Self {
        ProjectHistory::default()
    }

    /// Record an applied command. `kind` is the wire tag the host
    /// dispatched (`"project.upsert-scene"`, `"element.add"`, …).
    /// Recording before `checkpoint` lets the checkpoint back-fill its
    /// id onto this entry.
    pub fn record(&mut self, command_id: &str, kind: &str, revision: u64, recorded_at_ms: u64) {
        self.entries.push(HistoryEntry {
            command_id: command_id.to_string(),
            kind: kind.to_string(),
            revision,
            checkpoint_id: None,
            recorded_at_ms,
        });
    }

    /// Snapshot `document` (canonical JSON) at `revision` under `id`.
    /// Re-checkpointing the same id replaces the snapshot (idempotent
    /// for agent retries).
    pub fn checkpoint(&mut self, id: &str, revision: u64, document: serde_json::Value) {
        let checkpoint = Checkpoint {
            id: id.to_string(),
            revision,
            document,
        };
        match self.checkpoints.iter_mut().find(|c| c.id == id) {
            Some(slot) => *slot = checkpoint,
            None => self.checkpoints.push(checkpoint),
        }
        if let Some(entry) = self
            .entries
            .iter_mut()
            .rev()
            .find(|e| e.revision == revision)
        {
            entry.checkpoint_id = Some(id.to_string());
        }
    }

    /// Latest recorded revision (0 when no commands were recorded).
    pub fn latest_revision(&self) -> u64 {
        self.entries.last().map(|e| e.revision).unwrap_or(0)
    }

    /// The full command log, oldest first.
    pub fn log(&self) -> &[HistoryEntry] {
        &self.entries
    }

    /// A checkpoint by id.
    pub fn checkpoint_by_id(&self, id: &str) -> Option<&Checkpoint> {
        self.checkpoints.iter().find(|c| c.id == id)
    }

    /// All checkpoints, oldest first.
    pub fn checkpoints(&self) -> &[Checkpoint] {
        &self.checkpoints
    }
}

/// Restore helper: the document snapshot (canonical JSON) a `restore`
/// operation should load. Hosts then re-open their session on it (or
/// apply it through their own session lifecycle) — history never
/// mutates documents itself.
pub fn snapshot_document(
    history: &ProjectHistory,
    checkpoint_id: &str,
) -> Option<serde_json::Value> {
    history
        .checkpoint_by_id(checkpoint_id)
        .map(|c| c.document.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The headless `ProjectDocument` wire shape, built as plain JSON —
    /// history no longer knows the contract type (P0 Task 0.1).
    fn doc(revision: u64) -> serde_json::Value {
        serde_json::json!({
            "projectId": "p",
            "schemaVersion": 2,
            "revision": { "counter": revision, "hash": "0".repeat(64) },
            "metadata": {
                "title": "history-test",
                "createdAtMs": 0,
                "updatedAtMs": 0,
                "host": { "platform": "test", "appVersion": "0" }
            },
            "timeline": {
                "durationUs": 0,
                "frameRateNumerator": 30,
                "frameRateDenominator": 1,
                "sampleRate": 48000,
                "channels": 2
            },
            "media": [],
            "scenes": []
        })
    }

    fn assert_same_document(left: &serde_json::Value, right: &serde_json::Value) {
        // Canonical JSON is the document identity (same rule the
        // headless conformance suite uses).
        assert_eq!(
            crate::payload::canonical_json_string(left),
            crate::payload::canonical_json_string(right)
        );
    }

    #[test]
    fn checkpoint_roundtrip_and_log() {
        let mut history = ProjectHistory::new();
        history.checkpoint("cp-1", 3, doc(3));
        assert_eq!(history.latest_revision(), 0); // log empty: no commands
        let restored = snapshot_document(&history, "cp-1");
        assert!(restored.is_some());
        assert_same_document(restored.as_ref().expect("checkpoint present"), &doc(3));
        // Re-checkpoint same id replaces, does not duplicate.
        history.checkpoint("cp-1", 4, doc(4));
        assert_eq!(history.checkpoints().len(), 1);
        assert_eq!(history.checkpoints()[0].revision, 4);
    }

    #[test]
    fn record_appends_log_and_checkpoint_backfills() {
        let mut history = ProjectHistory::new();
        history.record("cmd-1", "element.add", 1, 0);
        history.record("cmd-2", "element.remove", 2, 0);
        assert_eq!(history.log().len(), 2);
        assert_eq!(history.log()[0].kind, "element.add");
        assert_eq!(history.latest_revision(), 2);

        // Back-fill: checkpointing revision 2 links its entry.
        history.checkpoint("cp-2", 2, doc(2));
        assert_eq!(history.log()[1].checkpoint_id.as_deref(), Some("cp-2"));
        assert!(history.log()[0].checkpoint_id.is_none());
    }
}
