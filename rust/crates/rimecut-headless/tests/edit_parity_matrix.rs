//! Shared timeline-edit parity matrix. This is the Rust twin of
//! `timeline-edit-parity-matrix.test.ts`; both execute the same fixture.

use rimecut_headless::{
    parse_timeline_edit_command, BoxedEditFuture, EditExecution, EngineErrorCode, HeadlessEngine,
    HeadlessSession, InMemoryEngineOptions, InMemoryHeadlessEngine, ProjectDocument,
    SessionOpenOptions, TimelineCommandKind, TimelineEditCommand, TimelineEditExecutor,
    TimelineEditResult,
};
use rimecut_timeline::execute_edit_pair;
use serde_json::Value;

struct SdkExecutor;
impl TimelineEditExecutor for SdkExecutor {
    fn execute<'a>(
        &'a self,
        document: &'a Value,
        command: &'a TimelineEditCommand,
    ) -> BoxedEditFuture<'a> {
        Box::pin(async move {
            let command_value = serde_json::to_value(command).expect("command JSON");
            match execute_edit_pair(document, &command_value) {
                Ok((scene_id, scene_payload)) => EditExecution::Applied {
                    scene_id,
                    scene_payload,
                },
                Err((reason, detail)) => EditExecution::Rejected { reason, detail },
            }
        })
    }
}

fn matrix() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-edit-parity-matrix.golden.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("matrix fixture"))
        .expect("matrix parses")
}

// The frozen shared fixture covers executable leaf operations. `timeline.batch`
// composes those leaves and is covered by dedicated atomic integration tests.
fn kind_index(kind: TimelineCommandKind) -> Option<usize> {
    match kind {
        TimelineCommandKind::Insert => Some(0),
        TimelineCommandKind::Trim => Some(1),
        TimelineCommandKind::Resize => None,
        TimelineCommandKind::Move => Some(2),
        TimelineCommandKind::Split => Some(3),
        TimelineCommandKind::Delete => Some(4),
        TimelineCommandKind::RippleDelete => Some(5),
        TimelineCommandKind::AddTrack => Some(6),
        TimelineCommandKind::Duplicate => None,
        TimelineCommandKind::Paste => None,
        TimelineCommandKind::RemoveTrack => Some(7),
        TimelineCommandKind::AddBookmark => Some(8),
        TimelineCommandKind::SetTransition => Some(9),
        TimelineCommandKind::RemoveTransition => Some(10),
        TimelineCommandKind::SetEffect => Some(11),
        TimelineCommandKind::RemoveEffect => Some(12),
        TimelineCommandKind::SetMask => Some(13),
        TimelineCommandKind::RemoveMask => Some(14),
        TimelineCommandKind::SetAnimation => Some(15),
        TimelineCommandKind::RemoveAnimation => Some(16),
        TimelineCommandKind::SetParams => Some(17),
        TimelineCommandKind::SetTrackState => Some(18),
        TimelineCommandKind::EditBookmark => Some(19),
        TimelineCommandKind::SetElementState => Some(20),
        TimelineCommandKind::ToggleSourceAudio => Some(21),
        TimelineCommandKind::EditEffect => Some(22),
        TimelineCommandKind::EditMask => Some(23),
        TimelineCommandKind::EditTransition => Some(24),
        TimelineCommandKind::EditAnimation => Some(25),
        TimelineCommandKind::EditRetime => Some(26),
        TimelineCommandKind::EditMovement => Some(27),
        TimelineCommandKind::EditElement => None,
        TimelineCommandKind::Batch => None,
    }
}

fn seed() -> ProjectDocument {
    serde_json::from_value(matrix()["seed"].clone()).expect("shared seed")
}

async fn open_session() -> std::sync::Arc<dyn HeadlessSession> {
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(std::sync::Arc::new(SdkExecutor)),
        ..Default::default()
    });
    engine
        .open_session(SessionOpenOptions {
            document: seed(),
            user_providers: Default::default(),
        })
        .await
        .expect("open")
}

fn command(kind: &str, payload: &Value, id: &str, revision: u64) -> TimelineEditCommand {
    let raw = serde_json::json!({
        "kind": kind, "commandId": id, "expectedRevision": revision,
        "sceneId": "scene-main", "payload": payload,
    });
    parse_timeline_edit_command(&raw).unwrap_or_else(|| panic!("{kind} must parse"))
}

async fn snapshot_value(session: &std::sync::Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(session.snapshot().await.expect("snapshot")).expect("snapshot JSON")
}

async fn run_journal(
    session: &std::sync::Arc<dyn HeadlessSession>,
    journal: Option<&Vec<Value>>,
    prefix: &str,
) {
    for (index, step) in journal.into_iter().flatten().enumerate() {
        let before = session.snapshot().await.expect("snapshot");
        let result = session
            .execute_edit(command(
                step["kind"].as_str().expect("setup kind"),
                &step["payload"],
                &format!("{prefix}-{index}"),
                before.revision.counter,
            ))
            .await
            .expect("setup transport");
        assert!(
            matches!(result, TimelineEditResult::Applied { .. }),
            "setup must apply: {result:?}"
        );
    }
}

fn conflict_payload(payload: &Value, conflict: &Value) -> Value {
    let mut copy = payload.clone();
    let path = conflict["path"].as_array().expect("conflict path");
    let mut target = copy.as_object_mut().expect("payload object");
    for segment in &path[..path.len() - 1] {
        target = target
            .get_mut(segment.as_str().expect("path segment"))
            .and_then(Value::as_object_mut)
            .expect("valid conflict path");
    }
    target.insert(
        path.last()
            .and_then(Value::as_str)
            .expect("last path")
            .to_string(),
        conflict["value"].clone(),
    );
    copy
}

async fn assert_business_state(session: &std::sync::Arc<dyn HeadlessSession>, expected: &Value) {
    let checks = expected
        .as_array()
        .expect("every kind requires semantic checks");
    assert!(
        !checks.is_empty(),
        "every kind requires an independent business oracle"
    );
    let snapshot = snapshot_value(session).await;
    let payload = &snapshot["scenes"][0]["payload"];
    for check in checks {
        let pointer = check["pointer"].as_str().expect("JSON Pointer");
        assert!(
            pointer.starts_with('/'),
            "scene-relative JSON Pointer required"
        );
        let actual = payload.pointer(pointer);
        if check["absent"] == true {
            assert!(actual.is_none(), "{pointer} must be absent, not null");
        } else {
            assert_eq!(
                actual,
                Some(check.get("equals").expect("fixed expected value")),
                "semantic oracle at {pointer}"
            );
        }
    }
}

async fn assert_restored_document(
    session: &std::sync::Arc<dyn HeadlessSession>,
    expected: &Value,
    result: &TimelineEditResult,
    expected_counter: u64,
) {
    let TimelineEditResult::Applied { next_revision, .. } = result else {
        panic!("history/fork must apply: {result:?}");
    };
    assert_eq!(
        next_revision.counter, expected_counter,
        "history/fork revision"
    );
    let mut snapshot = snapshot_value(session).await;
    assert_eq!(
        snapshot["revision"],
        serde_json::to_value(next_revision).expect("revision JSON"),
        "snapshot revision equals response"
    );
    // Only the monotonic revision changes; every other field must restore.
    snapshot["revision"] = expected["revision"].clone();
    assert_eq!(&snapshot, expected, "complete document restores");
}

#[tokio::test]
async fn matrix_applied_undo_redo_fork_and_conflict_per_kind() {
    let binding = matrix();
    assert_eq!(
        binding["kinds"].as_array().expect("kinds").len(),
        25,
        "all leaf protocol kinds apply"
    );
    let covered: std::collections::BTreeSet<usize> = binding["kinds"]
        .as_array()
        .expect("kinds")
        .iter()
        .filter_map(|entry| {
            kind_index(
                serde_json::from_value(entry["kind"].clone()).expect("production command kind"),
            )
        })
        .collect();
    assert_eq!(
        covered,
        (0..25).collect(),
        "every leaf command kind has an applied fixture"
    );
    for entry in binding["kinds"].as_array().expect("kinds") {
        let kind = entry["kind"].as_str().expect("kind");
        let session = open_session().await;
        run_journal(&session, entry["setup"].as_array(), "setup").await;
        if !entry["setupState"].is_null() {
            assert_business_state(&session, &entry["setupState"]).await;
        }
        let baseline = snapshot_value(&session).await;
        let base_revision = baseline["revision"]["counter"].as_u64().expect("revision");
        let apply = &entry["apply"];
        assert!(apply.is_object(), "{kind} requires an applied payload");
        assert!(
            entry["businessState"]
                .as_array()
                .is_some_and(|checks| !checks.is_empty()),
            "{kind} requires semantic checks"
        );
        if matches!(
            kind,
            "timeline.remove-transition"
                | "timeline.remove-effect"
                | "timeline.remove-mask"
                | "timeline.remove-animation"
        ) {
            assert!(
                entry["setup"]
                    .as_array()
                    .is_some_and(|steps| !steps.is_empty()),
                "{kind} requires setup"
            );
        }

        let applied = session
            .execute_edit(command(kind, apply, "mx-1", base_revision))
            .await
            .expect("transport");
        match &applied {
            TimelineEditResult::Applied { next_revision, .. } => {
                assert_eq!(next_revision.counter, base_revision + 1, "{kind} applies");
                assert_eq!(
                    snapshot_value(&session).await["revision"],
                    serde_json::to_value(next_revision).expect("revision JSON"),
                    "{kind} snapshot revision equals response"
                );
            }
            TimelineEditResult::Failed { error, .. } => panic!("{kind} must apply: {error:?}"),
            TimelineEditResult::Unchanged { .. } => panic!("{kind} legacy edit must apply"),
        }
        let applied_snapshot = snapshot_value(&session).await;
        assert_ne!(
            applied_snapshot["scenes"][0]["payload"], baseline["scenes"][0]["payload"],
            "{kind} changes business state"
        );
        assert_business_state(&session, &entry["businessState"]).await;
        if let Some(expected_scene) = entry.get("expectedScenePayload") {
            assert_eq!(
                applied_snapshot["scenes"][0]["payload"], *expected_scene,
                "{kind} complete scene oracle"
            );
        }

        let replay = session
            .execute_edit(command(kind, apply, "mx-1", base_revision))
            .await
            .expect("transport");
        match replay {
            TimelineEditResult::Applied { next_revision, .. } => assert_eq!(
                next_revision.counter,
                base_revision + 1,
                "{kind} replay no bump"
            ),
            TimelineEditResult::Failed { error, .. } => {
                panic!("{kind} replay must apply: {error:?}")
            }
            TimelineEditResult::Unchanged { .. } => {
                panic!("{kind} legacy replay must return its applied acknowledgement")
            }
        }
        assert_eq!(
            snapshot_value(&session).await,
            applied_snapshot,
            "{kind} replay no mutation"
        );

        let conflicting = session
            .execute_edit(command(
                kind,
                &conflict_payload(apply, &entry["conflict"]),
                "mx-1",
                base_revision,
            ))
            .await
            .expect("transport");
        match conflicting {
            TimelineEditResult::Failed { error, .. } => assert_eq!(
                error.code,
                EngineErrorCode::ProjectCommandRejected,
                "{kind} conflicting commandId"
            ),
            TimelineEditResult::Applied { .. } => {
                panic!("{kind} conflicting commandId must reject")
            }
            TimelineEditResult::Unchanged { .. } => {
                panic!("{kind} conflicting commandId must reject")
            }
        }
        assert_eq!(
            snapshot_value(&session).await,
            applied_snapshot,
            "{kind} conflict no mutation/history"
        );

        let undone = session.undo_edit().await.expect("transport");
        assert_restored_document(&session, &baseline, &undone, base_revision + 2).await;
        if !entry["setupState"].is_null() {
            assert_business_state(&session, &entry["setupState"]).await;
        }

        let redone = session.redo_edit().await.expect("transport");
        assert_restored_document(&session, &applied_snapshot, &redone, base_revision + 3).await;

        let second_undo = session.undo_edit().await.expect("undo before fork");
        assert_restored_document(&session, &baseline, &second_undo, base_revision + 4).await;
        if !entry["setupState"].is_null() {
            assert_business_state(&session, &entry["setupState"]).await;
        }
        let fork = session
            .execute_edit(command(kind, apply, "mx-2", base_revision + 4))
            .await
            .expect("transport");
        assert_restored_document(&session, &applied_snapshot, &fork, base_revision + 5).await;
        let fork_snapshot = snapshot_value(&session).await;
        match session.redo_edit().await.expect("transport") {
            TimelineEditResult::Failed { error, .. } => {
                assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected)
            }
            TimelineEditResult::Applied { .. } => panic!("{kind} redo after fork must fail"),
            TimelineEditResult::Unchanged { .. } => panic!("{kind} redo after fork must fail"),
        }
        assert_eq!(
            snapshot_value(&session).await,
            fork_snapshot,
            "{kind} unavailable redo changes nothing"
        );
    }
}

#[tokio::test]
async fn matrix_stale_and_real_rejection_preserve_full_snapshot_per_kind() {
    let binding = matrix();
    for entry in binding["kinds"].as_array().expect("kinds") {
        let kind = entry["kind"].as_str().expect("kind");
        let session = open_session().await;
        let before = snapshot_value(&session).await;
        match session
            .execute_edit(command(kind, &entry["apply"], "st-1", 99))
            .await
            .expect("transport")
        {
            TimelineEditResult::Failed { error, .. } => assert_eq!(
                error.code,
                EngineErrorCode::ProjectRevisionStale,
                "{kind} stale code"
            ),
            TimelineEditResult::Applied { .. } => panic!("{kind} stale must reject"),
            TimelineEditResult::Unchanged { .. } => panic!("{kind} stale must reject"),
        }
        assert_eq!(
            snapshot_value(&session).await,
            before,
            "{kind} stale no mutation/history"
        );
        assert!(
            matches!(
                session.undo_edit().await.expect("undo transport"),
                TimelineEditResult::Failed { .. }
            ),
            "{kind} stale adds no history"
        );

        let rejection = if entry["notFoundPayload"].is_null() {
            &entry["rejectionPayload"]
        } else {
            &entry["notFoundPayload"]
        };
        if entry["notFoundPayload"].is_null() {
            assert!(
                matches!(kind, "timeline.add-track" | "timeline.add-bookmark"),
                "{kind} must have a resource-not-found case"
            );
            assert!(
                rejection.is_object(),
                "{kind} requires alternate real rejection"
            );
        }
        let session = open_session().await;
        run_journal(
            &session,
            entry["rejectionSetup"].as_array(),
            "rejection-setup",
        )
        .await;
        let before = snapshot_value(&session).await;
        let revision = before["revision"]["counter"].as_u64().expect("revision");
        match session
            .execute_edit(command(kind, rejection, "nf-1", revision))
            .await
            .expect("transport")
        {
            TimelineEditResult::Failed { error, .. } => assert_eq!(
                error.code,
                EngineErrorCode::ProjectCommandRejected,
                "{kind} rejection code"
            ),
            TimelineEditResult::Applied { .. } => panic!("{kind} real rejection must fail"),
            TimelineEditResult::Unchanged { .. } => panic!("{kind} real rejection must fail"),
        }
        assert_eq!(
            snapshot_value(&session).await,
            before,
            "{kind} rejection no mutation/history"
        );
        let undone = session.undo_edit().await.expect("undo transport");
        if entry["rejectionSetup"]
            .as_array()
            .is_some_and(|steps| !steps.is_empty())
        {
            assert!(
                matches!(undone, TimelineEditResult::Applied { .. }),
                "setup history remains"
            );
            assert_eq!(
                snapshot_value(&session).await["scenes"][0]["payload"],
                serde_json::to_value(seed()).expect("seed JSON")["scenes"][0]["payload"],
                "rejection creates no undo entry"
            );
        } else {
            assert!(
                matches!(undone, TimelineEditResult::Failed { .. }),
                "{kind} rejection adds no history"
            );
        }
    }
}
