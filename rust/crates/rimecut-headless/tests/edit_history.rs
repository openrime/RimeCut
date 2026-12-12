//! Session edit history — Rust twin of
//! `packages/api/__tests__/edit-history.test.ts` (Task 2.1).
//!
//! Undo restores the previous scene as a NEW revision (monotonic);
//! redo after a fork is unavailable; mergeKey collapses a gesture
//! into one undo step; groups revert as one unit; empty-stack undo
//! fails structurally.

use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, EngineErrorCode, HeadlessEngine,
    HeadlessSession, InMemoryEngineOptions, ProjectCommand, ProjectCommandKind,
    ProjectCommandResult, ProjectDocument, ProjectPatch, ProjectPatchOp, SessionEvent,
    SessionOpenOptions, TimelineEditResult,
};

fn scene_payload(duration: i64) -> serde_json::Value {
    serde_json::json!({
        "id": "scene-main",
        "name": "main",
        "isMain": true,
        "order": 0,
        "tracks": {
            "overlay": [],
            "main": {
                "type": "video",
                "id": "main",
                "name": "Main",
                "hidden": false,
                "elements": [{
                    "type": "video",
                    "id": "el-1",
                    "name": "clip",
                    "startTime": 0,
                    "duration": duration,
                    "trimStart": 0,
                    "trimEnd": 0,
                    "params": {},
                    "mediaId": "m1",
                    "sourceDuration": 2_400_000
                }]
            },
            "audio": []
        },
        "bookmarks": [],
        "createdAt": "2026-10-13T00:00:00Z",
        "updatedAt": "2026-10-13T00:00:00Z"
    })
}

fn seed_document() -> ProjectDocument {
    serde_json::from_value(serde_json::json!({
        "projectId": "prj-history",
        "schemaVersion": 2,
        "revision": { "counter": 0, "hash": "0".repeat(64) },
        "metadata": {
            "title": "history",
            "createdAtMs": 0,
            "updatedAtMs": 0,
            "host": { "platform": "test", "appVersion": "0.5.0" }
        },
        "providers": {},
        "timeline": {
            "durationMicroseconds": 4_000_000,
            "frameRateNumerator": 30,
            "frameRateDenominator": 1,
            "sampleRate": 48_000,
            "channels": 2
        },
        "scenes": [{
            "sceneId": "scene-main",
            "ownerFeatureId": "rimecut.timeline",
            "payloadSchemaVersion": 1,
            "payloadHash": "0".repeat(64),
            "payload": scene_payload(240_000)
        }]
    }))
    .expect("seed document")
}

async fn open_session() -> std::sync::Arc<dyn HeadlessSession> {
    let engine = create_timeline_engine(InMemoryEngineOptions::default());
    engine
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session")
}

fn trim_command(
    id: &str,
    revision: u64,
    duration: i64,
    merge_key: Option<&str>,
) -> serde_json::Value {
    let mut envelope = serde_json::json!({
        "kind": "timeline.trim",
        "commandId": id,
        "expectedRevision": revision,
        "sceneId": "scene-main",
        "payload": { "payloadVersion": 1, "elementId": "el-1", "duration": duration }
    });
    if let Some(key) = merge_key {
        envelope["mergeKey"] = serde_json::json!(key);
    }
    envelope
}

async fn trim(
    session: &std::sync::Arc<dyn HeadlessSession>,
    id: &str,
    revision: u64,
    duration: i64,
    merge_key: Option<&str>,
) -> TimelineEditResult {
    let raw = trim_command(id, revision, duration, merge_key);
    let command =
        parse_timeline_edit_command(&raw).unwrap_or_else(|| panic!("trim must parse: {raw}"));
    session.execute_edit(command).await.expect("transport")
}

async fn current_duration(session: &std::sync::Arc<dyn HeadlessSession>) -> i64 {
    let snapshot = session.snapshot().await.expect("snapshot");
    snapshot.scenes[0].payload["tracks"]["main"]["elements"][0]["duration"]
        .as_i64()
        .expect("duration")
}

#[tokio::test]
async fn undo_restores_previous_scene_and_bumps_revision() {
    let session = open_session().await;
    let applied = trim(&session, "h-1", 0, 180_000, None).await;
    assert!(matches!(applied, TimelineEditResult::Applied { .. }));
    assert_eq!(current_duration(&session).await, 180_000);

    let undone = session.undo_edit().await.expect("transport");
    match undone {
        TimelineEditResult::Applied { next_revision, .. } => {
            assert_eq!(next_revision.counter, 2, "undo is a new revision");
        }
        TimelineEditResult::Failed { error, .. } => panic!("undo must apply: {error:?}"),
        TimelineEditResult::Unchanged { .. } => panic!("undo must apply"),
    }
    assert_eq!(current_duration(&session).await, 240_000);
}

#[tokio::test]
async fn redo_after_undo_and_fork_clears_branch() {
    let session = open_session().await;
    trim(&session, "h-1", 0, 180_000, None).await;
    session.undo_edit().await.expect("transport");

    let redone = session.redo_edit().await.expect("transport");
    match redone {
        TimelineEditResult::Applied { next_revision, .. } => {
            assert_eq!(next_revision.counter, 3);
        }
        TimelineEditResult::Failed { error, .. } => panic!("redo must apply: {error:?}"),
        TimelineEditResult::Unchanged { .. } => panic!("redo must apply"),
    }
    assert_eq!(current_duration(&session).await, 180_000);

    // Fork: undo, then a NEW edit clears the redo branch.
    session.undo_edit().await.expect("transport");
    let snapshot = session.snapshot().await.expect("snapshot");
    let fork = trim(&session, "h-2", snapshot.revision.counter, 120_000, None).await;
    assert!(matches!(fork, TimelineEditResult::Applied { .. }));
    let empty = session.redo_edit().await.expect("transport");
    match empty {
        TimelineEditResult::Failed { error, .. } => {
            assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
        }
        TimelineEditResult::Applied { .. } => panic!("redo after fork must fail"),
        TimelineEditResult::Unchanged { .. } => panic!("redo after fork must fail"),
    }
}

#[tokio::test]
async fn merge_key_collapses_gesture_into_one_undo() {
    let session = open_session().await;
    trim(&session, "g-1", 0, 200_000, Some("gesture-1")).await;
    trim(&session, "g-2", 1, 190_000, Some("gesture-1")).await;
    trim(&session, "g-3", 2, 180_000, Some("gesture-1")).await;
    assert_eq!(current_duration(&session).await, 180_000);

    session.undo_edit().await.expect("transport");
    // One undo reverts the whole gesture: pre-gesture 240_000.
    assert_eq!(current_duration(&session).await, 240_000);
}

#[tokio::test]
async fn group_reverts_as_one_unit() {
    let session = open_session().await;
    session
        .begin_edit_group("batch")
        .await
        .expect("begin group");
    trim(&session, "b-1", 0, 200_000, None).await;
    trim(&session, "b-2", 1, 180_000, None).await;
    session.end_edit_group().await.expect("end group");
    assert_eq!(current_duration(&session).await, 180_000);

    session.undo_edit().await.expect("transport");
    assert_eq!(current_duration(&session).await, 240_000);
}

#[tokio::test]
async fn empty_stack_undo_fails_structurally() {
    let session = open_session().await;
    let result = session.undo_edit().await.expect("transport");
    match result {
        TimelineEditResult::Failed { error, .. } => {
            assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
        }
        TimelineEditResult::Applied { .. } => panic!("empty undo must fail"),
        TimelineEditResult::Unchanged { .. } => panic!("empty undo must fail"),
    }
}

async fn open_document(document: ProjectDocument) -> std::sync::Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open document")
}

fn two_scene_document() -> ProjectDocument {
    let mut document = seed_document();
    let mut other = document.scenes[0].clone();
    other.scene_id = "scene-other".into();
    other.payload["id"] = serde_json::json!("scene-other");
    document.scenes.push(other);
    document
}

async fn trim_scene(
    session: &dyn HeadlessSession,
    scene: &str,
    id: &str,
    revision: u64,
    duration: i64,
    merge: Option<&str>,
) -> TimelineEditResult {
    let mut raw = trim_command(id, revision, duration, merge);
    raw["sceneId"] = serde_json::json!(scene);
    session
        .execute_edit(parse_timeline_edit_command(&raw).expect("command"))
        .await
        .expect("transport")
}

fn apply_patch(mut document: serde_json::Value, patch: &ProjectPatch) -> serde_json::Value {
    assert!(!patch.ops.is_empty(), "commits must publish a usable delta");
    for op in &patch.ops {
        match op {
            ProjectPatchOp::Replace { path, value } => {
                *document.pointer_mut(path).expect("existing patch target") = value.clone();
            }
            _ => panic!("scene history uses replacement patches"),
        }
    }
    document
}

#[tokio::test]
async fn portable_wrapper_round_trips_and_patches_match_events_and_snapshots() {
    let mut seed = seed_document();
    seed.scenes[0].payload = serde_json::json!({
        "sceneId": "scene-main",
        "ownerFeatureId": "rimecut.timeline",
        "payloadSchemaVersion": 1,
        "payloadHash": "0".repeat(64),
        "scenePayload": scene_payload(240_000),
        "portableExtension": { "keep": [1, 2, 3] }
    });
    let original = seed.scenes[0].payload.clone();
    let session = open_document(seed).await;
    let events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
    let received = events.clone();
    let _subscription = session.subscribe(std::sync::Arc::new(move |event| {
        if let SessionEvent::ProjectPatched { revision, patch } = event {
            received.lock().push((revision, patch));
        }
    }));
    for action in 0..3 {
        let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        let result = match action {
            0 => trim(&session, "portable", 0, 180_000, None).await,
            1 => session.undo_edit().await.unwrap(),
            _ => session.redo_edit().await.unwrap(),
        };
        let TimelineEditResult::Applied {
            document,
            patch,
            next_revision,
            ..
        } = result
        else {
            panic!("edit/history must apply")
        };
        let mut patched = apply_patch(before, &patch);
        patched["revision"] = serde_json::to_value(&next_revision).unwrap();
        let expected = serde_json::to_value(&document).unwrap();
        assert_eq!(patched, expected);
        assert_eq!(
            serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
            expected
        );
        assert_eq!(session.describe().revision, next_revision);
        assert_eq!(
            document.scenes[0].payload["portableExtension"],
            original["portableExtension"]
        );
        assert!(document.scenes[0].payload["scenePayload"]
            .get("scenePayload")
            .is_none());
        if action == 1 {
            assert_eq!(document.scenes[0].payload, original);
        }
        let event = events.lock().last().cloned().unwrap();
        assert_eq!(event.0, next_revision);
        assert_eq!(
            serde_json::to_value(event.1).unwrap(),
            serde_json::to_value(patch).unwrap()
        );
    }
}

#[tokio::test]
async fn replay_identity_includes_scene_but_not_expected_revision() {
    let session = open_document(two_scene_document()).await;
    let first = trim_scene(session.as_ref(), "scene-main", "identity", 0, 180_000, None).await;
    let replay = trim_scene(
        session.as_ref(),
        "scene-main",
        "identity",
        99,
        180_000,
        None,
    )
    .await;
    assert_eq!(
        serde_json::to_value(first).unwrap(),
        serde_json::to_value(replay).unwrap()
    );
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    assert!(
        matches!(trim_scene(session.as_ref(), "scene-other", "identity", 1, 180_000, None).await,
        TimelineEditResult::Failed { error, .. } if error.code == EngineErrorCode::ProjectCommandRejected)
    );
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
}

#[tokio::test]
async fn identical_merge_keys_do_not_merge_across_scenes() {
    let session = open_document(two_scene_document()).await;
    trim_scene(
        session.as_ref(),
        "scene-main",
        "main",
        0,
        180_000,
        Some("drag"),
    )
    .await;
    trim_scene(
        session.as_ref(),
        "scene-other",
        "other",
        1,
        120_000,
        Some("drag"),
    )
    .await;
    session.undo_edit().await.unwrap();
    let snapshot = session.snapshot().await.unwrap();
    assert_eq!(
        snapshot.scenes[0].payload["tracks"]["main"]["elements"][0]["duration"],
        180_000
    );
    assert_eq!(
        snapshot.scenes[1].payload["tracks"]["main"]["elements"][0]["duration"],
        240_000
    );
    session.undo_edit().await.unwrap();
    assert_eq!(current_duration(&session).await, 240_000);
}

#[tokio::test]
async fn empty_group_preserves_undo_and_redo_branches() {
    let session = open_session().await;
    session.begin_edit_group("empty").await.unwrap();
    session.end_edit_group().await.unwrap();
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    trim(&session, "edit", 0, 180_000, None).await;
    session.undo_edit().await.unwrap();
    session.begin_edit_group("also-empty").await.unwrap();
    session.end_edit_group().await.unwrap();
    assert!(matches!(
        session.redo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
}

#[tokio::test]
async fn nested_and_cross_scene_groups_reject_without_mutation() {
    let session = open_document(two_scene_document()).await;
    session.begin_edit_group("outer").await.unwrap();
    let error = session
        .begin_edit_group("nested")
        .await
        .expect_err("nested must reject");
    assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
    trim(&session, "anchor", 0, 180_000, None).await;
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    assert!(
        matches!(trim_scene(session.as_ref(), "scene-other", "cross", 1, 120_000, None).await,
        TimelineEditResult::Failed { error, .. } if error.code == EngineErrorCode::ProjectCommandRejected)
    );
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
    session.end_edit_group().await.unwrap();
    session.undo_edit().await.unwrap();
    assert_eq!(current_duration(&session).await, 240_000);
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
}

#[tokio::test]
async fn group_boundaries_prevent_merge_key_leaking_into_adjacent_gestures() {
    let session = open_session().await;
    trim(&session, "before", 0, 220_000, Some("drag")).await;
    session.begin_edit_group("gesture").await.unwrap();
    trim(&session, "group-1", 1, 200_000, Some("drag")).await;
    trim(&session, "group-2", 2, 180_000, Some("drag")).await;
    session.end_edit_group().await.unwrap();
    trim(&session, "after", 3, 160_000, Some("drag")).await;
    for duration in [180_000, 220_000, 240_000] {
        assert!(matches!(
            session.undo_edit().await.unwrap(),
            TimelineEditResult::Applied { .. }
        ));
        assert_eq!(current_duration(&session).await, duration);
    }
}

#[tokio::test]
async fn deleted_scene_history_is_invalidated_after_commit() {
    for redo in [false, true] {
        let session = open_session().await;
        trim(&session, "edit", 0, 180_000, None).await;
        if redo {
            session.undo_edit().await.unwrap();
        }
        let scene = session.snapshot().await.unwrap().scenes[0].clone();
        let removed = session
            .apply(ProjectCommand {
                kind: ProjectCommandKind::ProjectRemoveScene,
                command_id: "remove".into(),
                expected_revision: session.describe().revision.counter,
                payload: serde_json::json!({ "sceneId": "scene-main" }),
            })
            .await
            .unwrap();
        assert!(matches!(removed, ProjectCommandResult::Applied { .. }));
        let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        let failed = if redo {
            session.redo_edit().await.unwrap()
        } else {
            session.undo_edit().await.unwrap()
        };
        assert!(matches!(failed, TimelineEditResult::Failed { .. }));
        assert_eq!(
            serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
            before
        );
        let payload = serde_json::json!({
            "sceneId": scene.scene_id,
            "ownerFeatureId": scene.owner_feature_id,
            "payloadSchemaVersion": scene.payload_schema_version,
            "payloadHash": scene.payload_hash,
            "scenePayload": scene.payload,
        });
        session
            .apply(ProjectCommand {
                kind: ProjectCommandKind::ProjectUpsertScene,
                command_id: "restore".into(),
                expected_revision: session.describe().revision.counter,
                payload,
            })
            .await
            .unwrap();
        let retried = if redo {
            session.redo_edit().await.unwrap()
        } else {
            session.undo_edit().await.unwrap()
        };
        assert!(
            matches!(retried, TimelineEditResult::Failed { .. }),
            "restoring a scene must not resurrect invalidated history"
        );
    }
}

#[tokio::test]
async fn deleting_one_scene_does_not_block_other_scene_history() {
    let session = open_document(two_scene_document()).await;
    assert!(matches!(
        trim_scene(session.as_ref(), "scene-main", "main", 0, 180_000, None).await,
        TimelineEditResult::Applied { .. }
    ));
    assert!(matches!(
        trim_scene(session.as_ref(), "scene-other", "other", 1, 120_000, None).await,
        TimelineEditResult::Applied { .. }
    ));
    let removed = session
        .apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectRemoveScene,
            command_id: "remove-main".into(),
            expected_revision: 2,
            payload: serde_json::json!({ "sceneId": "scene-main" }),
        })
        .await
        .unwrap();
    assert!(matches!(removed, ProjectCommandResult::Applied { .. }));
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    let snapshot = session.snapshot().await.unwrap();
    assert_eq!(snapshot.scenes.len(), 1);
    assert_eq!(snapshot.scenes[0].scene_id, "scene-other");
    assert_eq!(
        snapshot.scenes[0].payload["tracks"]["main"]["elements"][0]["duration"],
        240_000
    );
}

#[tokio::test]
async fn group_acknowledgements_share_edit_queue_and_reject_disposed_sessions() {
    let session = open_session().await;
    let (begin, edit, end) = tokio::join!(
        session.begin_edit_group("queued"),
        trim(&session, "queued", 0, 180_000, None),
        session.end_edit_group(),
    );
    begin.unwrap();
    assert!(matches!(edit, TimelineEditResult::Applied { .. }));
    end.unwrap();
    session.undo_edit().await.unwrap();
    assert_eq!(current_duration(&session).await, 240_000);
    session.dispose().await.unwrap();
    assert_eq!(
        session.begin_edit_group("disposed").await.unwrap_err().code,
        EngineErrorCode::SessionDisposed
    );
    assert_eq!(
        session.end_edit_group().await.unwrap_err().code,
        EngineErrorCode::SessionDisposed
    );
}

#[test]
fn all_eighteen_payload_types_are_public_wire_types() {
    fn public_wire<T: serde::Serialize + serde::de::DeserializeOwned + Send + Sync>() {}
    use rimecut_headless::*;
    public_wire::<TimelineInsertPayload>();
    public_wire::<TimelineTrimPayload>();
    public_wire::<TimelineMovePayload>();
    public_wire::<TimelineSplitPayload>();
    public_wire::<TimelineDeletePayload>();
    public_wire::<TimelineRippleDeletePayload>();
    public_wire::<TimelineAddTrackPayload>();
    public_wire::<TimelineRemoveTrackPayload>();
    public_wire::<TimelineAddBookmarkPayload>();
    public_wire::<TimelineSetTransitionPayload>();
    public_wire::<TimelineRemoveTransitionPayload>();
    public_wire::<TimelineSetEffectPayload>();
    public_wire::<TimelineRemoveEffectPayload>();
    public_wire::<TimelineSetMaskPayload>();
    public_wire::<TimelineRemoveMaskPayload>();
    public_wire::<TimelineSetAnimationPayload>();
    public_wire::<TimelineRemoveAnimationPayload>();
    public_wire::<TimelineSetParamsPayload>();
}

#[tokio::test]
async fn public_factory_overrides_executor_and_retains_host_factories() {
    struct RejectExecutor;
    impl rimecut_headless::TimelineEditExecutor for RejectExecutor {
        fn execute<'a>(
            &'a self,
            _: &'a serde_json::Value,
            _: &'a rimecut_headless::TimelineEditCommand,
        ) -> rimecut_headless::BoxedEditFuture<'a> {
            Box::pin(async { panic!("production factory must replace this executor") })
        }
    }
    let engine = create_timeline_engine(InMemoryEngineOptions {
        id_factory: Some(std::sync::Arc::new(|| "consumer-session".into())),
        hash_factory: Some(std::sync::Arc::new(|_| "consumer-revision".into())),
        edit_executor: Some(std::sync::Arc::new(RejectExecutor)),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    assert_eq!(session.describe().session_id, "consumer-session");
    let command = rimecut_headless::TimelineEditCommand::Trim {
        command_id: "typed-consumer".into(),
        expected_revision: 0,
        scene_id: "scene-main".into(),
        record_history: None,
        merge_key: None,
        payload: rimecut_headless::TimelineTrimPayload {
            payload_version: rimecut_headless::PayloadVersion,
            element_id: "el-1".into(),
            source_track_id: None,
            start_time: None,
            duration: Some(rimecut_headless::Ticks(180_000)),
            trim_start: None,
            ripple_policy: None,
            trim_end: None,
        },
    };
    assert!(matches!(
        session.execute_edit(command).await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(session.describe().revision.hash, "consumer-revision");
    assert_eq!(current_duration(&session).await, 180_000);
}

#[tokio::test]
async fn group_acknowledgements_wait_behind_inflight_executor() {
    struct BlockingExecutor {
        entered: std::sync::Arc<tokio::sync::Semaphore>,
        release: std::sync::Arc<tokio::sync::Semaphore>,
    }
    impl rimecut_headless::TimelineEditExecutor for BlockingExecutor {
        fn execute<'a>(
            &'a self,
            document: &'a serde_json::Value,
            command: &'a rimecut_headless::TimelineEditCommand,
        ) -> rimecut_headless::BoxedEditFuture<'a> {
            Box::pin(async move {
                self.entered.add_permits(1);
                self.release.acquire().await.unwrap().forget();
                rimecut_headless::TimelineEditExecutor::execute(
                    &rimecut_headless::TimelineSdkExecutor,
                    document,
                    command,
                )
                .await
            })
        }
    }
    let entered = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
    let release = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(std::sync::Arc::new(BlockingExecutor {
            entered: entered.clone(),
            release: release.clone(),
        })),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    let editing_session = session.clone();
    let edit =
        tokio::spawn(async move { trim(&editing_session, "blocked", 0, 180_000, None).await });
    entered.acquire().await.unwrap().forget();
    let mut begin = session.begin_edit_group("after-edit");
    tokio::select! {
        biased;
        _ = &mut begin => panic!("begin must wait for the edit queue"),
        _ = std::future::ready(()) => {}
    }
    let mut end = session.end_edit_group();
    tokio::select! {
        biased;
        _ = &mut end => panic!("end must wait for the edit queue"),
        _ = std::future::ready(()) => {}
    }
    release.add_permits(1);
    assert!(matches!(
        edit.await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    begin.await.unwrap();
    end.await.unwrap();
    session.undo_edit().await.unwrap();
    assert_eq!(current_duration(&session).await, 240_000);
    // Disposal joins the same FIFO queue: the in-flight edit commits first,
    // while a command queued behind disposal is rejected after the drain.
    let editing_session = session.clone();
    let edit =
        tokio::spawn(
            async move { trim(&editing_session, "dispose-first", 2, 160_000, None).await },
        );
    entered.acquire().await.unwrap().forget();
    let mut dispose = session.dispose();
    let queued_session = session.clone();
    let queued = tokio::spawn(async move {
        queued_session
            .execute_edit(
                parse_timeline_edit_command(&trim_command("dispose-after", 0, 140_000, None))
                    .expect("typed queued command"),
            )
            .await
    });
    tokio::select! {
        biased;
        _ = &mut dispose => panic!("dispose must wait for the in-flight edit"),
        _ = std::future::ready(()) => {}
    }
    release.add_permits(1);
    assert!(matches!(
        edit.await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    dispose.await.unwrap();
    assert!(matches!(
        queued.await.unwrap(),
        Err(error) if error.code == EngineErrorCode::SessionDisposed
    ));
}

#[tokio::test]
async fn rejected_first_edit_does_not_anchor_group_or_change_history() {
    let session = open_document(two_scene_document()).await;
    session
        .begin_edit_group("successful-edits-only")
        .await
        .unwrap();
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    let mut raw = trim_command("failed-first", 0, 180_000, None);
    raw["payload"]["elementId"] = serde_json::json!("missing");
    assert!(matches!(
        session
            .execute_edit(parse_timeline_edit_command(&raw).unwrap())
            .await
            .unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
    assert!(matches!(
        trim_scene(
            session.as_ref(),
            "scene-other",
            "actual-anchor",
            0,
            180_000,
            None
        )
        .await,
        TimelineEditResult::Applied { .. }
    ));
    session.end_edit_group().await.unwrap();
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    let snapshot = session.snapshot().await.unwrap();
    assert_eq!(
        snapshot.scenes[1].payload["tracks"]["main"]["elements"][0]["duration"],
        240_000
    );
}

#[tokio::test]
async fn anchored_insert_resolves_elements_inside_main_overlay_and_audio_tracks() {
    for track in ["main", "overlay-video", "audio-track"] {
        let mut seed = seed_document();
        let mut payload = scene_payload(240_000);
        let anchor = if track == "audio-track" {
            let mut audio = payload["tracks"]["main"]["elements"][0].clone();
            audio["type"] = serde_json::json!("audio");
            audio["sourceType"] = serde_json::json!("upload");
            audio
        } else {
            payload["tracks"]["main"]["elements"][0].clone()
        };
        if track != "main" {
            let group = if track == "audio-track" {
                "audio"
            } else {
                "overlay"
            };
            payload["tracks"][group] = serde_json::json!([{
                "id": track, "type": if group == "audio" { "audio" } else { "video" },
                "name": track, "hidden": false, "elements": [anchor]
            }]);
            payload["tracks"]["main"]["elements"] = serde_json::json!([]);
        }
        seed.scenes[0].payload = serde_json::json!({
            "scenePayload": payload, "extension": { "keep": true }
        });
        let session = open_document(seed).await;
        // Prove the Session preserves the anchor after its typed trim commit.
        assert!(matches!(
            trim(&session, "trim-before-insert", 0, 180_000, None).await,
            TimelineEditResult::Applied { .. }
        ));
        let snapshot = session.snapshot().await.unwrap();
        let elements_path = if track == "main" {
            "/scenePayload/tracks/main/elements"
        } else if track == "audio-track" {
            "/scenePayload/tracks/audio/0/elements"
        } else {
            "/scenePayload/tracks/overlay/0/elements"
        };
        assert_eq!(
            snapshot.scenes[0].payload.pointer(elements_path).unwrap()[0]["id"],
            "el-1"
        );
        let mut element = serde_json::json!({
            "id": "inserted", "type": "video", "startTime": 0, "duration": 120_000,
            "trimStart": 0, "trimEnd": 0, "params": {}, "mediaId": "m1"
        });
        if track == "audio-track" {
            element["type"] = serde_json::json!("audio");
        }
        let raw = serde_json::json!({
            "kind": "timeline.insert", "commandId": "anchored", "expectedRevision": 1,
            "sceneId": "scene-main", "payload": { "payloadVersion": 1, "trackId": track,
                "beforeElementId": "el-1", "element": element }
        });
        let before_insert = serde_json::to_value(&snapshot).unwrap();
        let mut missing_anchor = raw.clone();
        missing_anchor["commandId"] = serde_json::json!("missing-anchor");
        missing_anchor["payload"]["beforeElementId"] = serde_json::json!("missing");
        assert!(
            matches!(session.execute_edit(parse_timeline_edit_command(&missing_anchor).unwrap()).await.unwrap(),
            TimelineEditResult::Failed { error, .. } if error.code == EngineErrorCode::ProjectCommandRejected)
        );
        assert_eq!(
            serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
            before_insert
        );
        if track != "main" {
            let mut wrong_track = raw.clone();
            wrong_track["commandId"] = serde_json::json!("wrong-track-anchor");
            wrong_track["payload"]["trackId"] = serde_json::json!("main");
            assert!(
                matches!(session.execute_edit(parse_timeline_edit_command(&wrong_track).unwrap()).await.unwrap(),
                TimelineEditResult::Failed { error, .. } if error.code == EngineErrorCode::ProjectCommandRejected)
            );
            assert_eq!(
                serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
                before_insert
            );
        }
        let result = session
            .execute_edit(parse_timeline_edit_command(&raw).unwrap())
            .await
            .unwrap();
        assert!(
            matches!(result, TimelineEditResult::Applied { .. }),
            "anchored insert on {track}: {result:?}"
        );
        let snapshot = session.snapshot().await.unwrap();
        let elements = snapshot.scenes[0]
            .payload
            .pointer(elements_path)
            .unwrap()
            .as_array()
            .unwrap();
        assert_eq!(
            elements
                .iter()
                .map(|element| element["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["inserted", "el-1"]
        );
        assert_eq!(snapshot.scenes[0].payload["extension"]["keep"], true);
        session.undo_edit().await.unwrap();
        let mut restored = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        restored["revision"] = before_insert["revision"].clone();
        assert_eq!(
            restored, before_insert,
            "only the successful anchored insertion enters history"
        );
    }
}

struct SettingsExecutor;

impl rimecut_headless::TimelineEditExecutor for SettingsExecutor {
    fn execute<'a>(
        &'a self,
        document: &'a serde_json::Value,
        command: &'a rimecut_headless::TimelineEditCommand,
    ) -> rimecut_headless::BoxedEditFuture<'a> {
        Box::pin(async move {
            let mut payload = document["scenes"][0]["payload"].clone();
            payload["tracks"]["main"]["elements"][0]["duration"] =
                serde_json::to_value(command).unwrap()["payload"]["duration"].clone();
            let settings = match command.command_id() {
                "plain" => {
                    return rimecut_headless::EditExecution::Applied {
                        scene_id: command.scene_id().into(),
                        scene_payload: payload,
                    }
                }
                "invalid" => {
                    serde_json::json!({"renderSettings":{"width":0,"height":720,"background":{}}})
                }
                "invalid-null" => serde_json::Value::Null,
                "invalid-key" => serde_json::json!({"unknownTimelineSetting":1}),
                "invalid-fps" => serde_json::json!({"frameRateDenominator":0}),
                "invalid-render-null" => serde_json::json!({"renderSettings":null}),
                "invalid-original" => {
                    serde_json::json!({"renderSettings":{"width":1280,"height":720,"background":{},"originalCanvasSize":{"width":0,"height":720}}})
                }
                "same" => serde_json::json!({"frameRateNumerator":30}),
                "latest" => serde_json::json!({"frameRateNumerator":25}),
                _ => {
                    serde_json::json!({"frameRateNumerator":24000,"frameRateDenominator":1001,"renderSettings":{"width":1280,"height":720,"background":{"type":"color","color":"#123456"},"originalCanvasSize":{"width":1280,"height":720}}})
                }
            };
            rimecut_headless::EditExecution::AppliedWithSettings {
                scene_id: command.scene_id().into(),
                scene_payload: payload,
                project_settings: settings,
            }
        })
    }
}

async fn open_settings_session() -> std::sync::Arc<dyn HeadlessSession> {
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(std::sync::Arc::new(SettingsExecutor)),
        ..Default::default()
    });
    engine
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .unwrap()
}

#[tokio::test]
async fn scene_and_settings_commit_as_one_revision_and_patch_then_undo_and_redo() {
    let session = open_settings_session().await;
    let events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
    let output = events.clone();
    let _subscription = session.subscribe(std::sync::Arc::new(move |event| {
        if let SessionEvent::ProjectPatched { patch, .. } = event {
            output.lock().push(patch);
        }
    }));
    let applied = trim(&session, "settings", 0, 180_000, None).await;
    let TimelineEditResult::Applied {
        document,
        next_revision,
        patch,
        ..
    } = applied
    else {
        panic!("settings must apply")
    };
    assert_eq!(next_revision.counter, 1);
    assert_eq!(document.timeline.frame_rate_numerator, 24000);
    assert_eq!(
        document
            .render_settings
            .as_ref()
            .unwrap()
            .original_canvas_size
            .as_ref()
            .unwrap()
            .as_ref()
            .unwrap()
            .width,
        1280
    );
    assert_eq!(patch.ops.len(), 4);
    assert_eq!(events.lock().len(), 1);
    assert_eq!(
        serde_json::to_value(document).unwrap(),
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap()
    );
    let TimelineEditResult::Applied {
        document, patch, ..
    } = session.undo_edit().await.unwrap()
    else {
        panic!("undo")
    };
    assert!(document.render_settings.is_none());
    assert_eq!(document.timeline.frame_rate_numerator, 30);
    assert!(patch
        .ops
        .iter()
        .any(|op| matches!(op, ProjectPatchOp::Remove { path } if path == "/renderSettings")));
    assert_eq!(current_duration(&session).await, 240_000);
    let TimelineEditResult::Applied { document, .. } = session.redo_edit().await.unwrap() else {
        panic!("redo")
    };
    assert_eq!(document.revision.counter, 3);
    assert_eq!(document.timeline.frame_rate_numerator, 24000);
    assert_eq!(document.render_settings.unwrap().width, 1280);
}

#[tokio::test]
async fn group_and_merge_capture_settings_first_touched_by_later_entries() {
    for grouped in [false, true] {
        let session = open_settings_session().await;
        if grouped {
            session.begin_edit_group("late-settings").await.unwrap();
        }
        let merge_key = if grouped { None } else { Some("gesture") };
        trim(&session, "plain", 0, 200_000, merge_key).await;
        trim(&session, "settings", 1, 190_000, merge_key).await;
        trim(&session, "latest", 2, 180_000, merge_key).await;
        if grouped {
            session.end_edit_group().await.unwrap();
        }
        let snapshot = session.snapshot().await.unwrap();
        let scene = &snapshot.scenes[0];
        let updated = session.apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectCommitTimeline,
            command_id: "duration-only".into(), expected_revision: 3,
            payload: serde_json::json!({"scenes":[{"sceneId":scene.scene_id,"ownerFeatureId":scene.owner_feature_id,"payloadSchemaVersion":scene.payload_schema_version,"payloadHash":scene.payload_hash,"scenePayload":scene.payload}],"durationMicroseconds":9_000_000}),
        }).await.unwrap();
        assert!(matches!(updated, ProjectCommandResult::Applied { .. }));
        let TimelineEditResult::Applied { document, .. } = session.undo_edit().await.unwrap()
        else {
            panic!("undo")
        };
        assert_eq!(document.timeline.frame_rate_numerator, 30);
        assert_eq!(document.timeline.duration_us, 9_000_000);
        assert_eq!(document.timeline.sample_rate, 48_000);
        assert_eq!(document.timeline.channels, 2);
        assert!(document.render_settings.is_none());
        let TimelineEditResult::Applied { document, .. } = session.redo_edit().await.unwrap()
        else {
            panic!("redo")
        };
        assert_eq!(document.timeline.frame_rate_numerator, 25);
        assert_eq!(document.render_settings.unwrap().width, 1280);
        assert!(matches!(
            session.undo_edit().await.unwrap(),
            TimelineEditResult::Applied { .. }
        ));
        assert!(matches!(
            session.undo_edit().await.unwrap(),
            TimelineEditResult::Failed { .. }
        ));
    }
}

#[tokio::test]
async fn invalid_project_settings_preserve_scene_revision_and_redo_history() {
    let session = open_settings_session().await;
    trim(&session, "settings", 0, 180_000, None).await;
    session.undo_edit().await.unwrap();
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    assert!(matches!(
        trim(&session, "invalid", 2, 120_000, None).await,
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(
        before,
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap()
    );
    assert!(matches!(
        session.redo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
}

#[tokio::test]
async fn invalid_settings_shapes_cannot_create_history_or_mutate_the_document() {
    for id in [
        "invalid-null",
        "invalid-key",
        "invalid-fps",
        "invalid-render-null",
        "invalid-original",
    ] {
        let session = open_settings_session().await;
        let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        assert!(matches!(
            trim(&session, id, 0, 120_000, None).await,
            TimelineEditResult::Failed { .. }
        ));
        assert_eq!(
            before,
            serde_json::to_value(session.snapshot().await.unwrap()).unwrap()
        );
        assert!(matches!(
            session.undo_edit().await.unwrap(),
            TimelineEditResult::Failed { .. }
        ));
    }
}

#[tokio::test]
async fn unchanged_settings_delta_does_not_undo_later_project_settings() {
    let session = open_settings_session().await;
    let TimelineEditResult::Applied { patch, .. } = trim(&session, "same", 0, 180_000, None).await
    else {
        panic!("apply")
    };
    assert_eq!(patch.ops.len(), 1);
    assert!(matches!(
        session
            .apply(ProjectCommand {
                kind: ProjectCommandKind::ProjectUpdateSettings,
                command_id: "later-fps".into(),
                expected_revision: 1,
                payload: serde_json::json!({"frameRateNumerator":25})
            })
            .await
            .unwrap(),
        ProjectCommandResult::Applied { .. }
    ));
    let TimelineEditResult::Applied {
        document, patch, ..
    } = session.undo_edit().await.unwrap()
    else {
        panic!("undo")
    };
    assert_eq!(document.timeline.frame_rate_numerator, 25);
    assert_eq!(patch.ops.len(), 1);
}

#[test]
fn legacy_render_settings_omit_absent_original_canvas_size() {
    let value = serde_json::json!({"width":1920,"height":1080,"background":{"type":"color","color":"#000000"}});
    let settings: rimecut_headless::ProjectRenderSettings =
        serde_json::from_value(value.clone()).unwrap();
    assert!(settings.original_canvas_size.is_none());
    assert_eq!(serde_json::to_value(settings).unwrap(), value);
}

#[tokio::test]
async fn canvas_history_preserves_later_background_and_original_canvas_survives_settings() {
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(std::sync::Arc::new(SettingsExecutor)),
        ..Default::default()
    });
    let mut seed = seed_document();
    seed.render_settings = Some(serde_json::from_value(serde_json::json!({"width":1920,"height":1080,"background":{"type":"color","color":"#123456"}})).unwrap());
    let session = engine
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    trim(&session, "settings", 0, 180_000, None).await;
    assert!(matches!(
        session
            .apply(ProjectCommand {
                kind: ProjectCommandKind::ProjectUpdateSettings,
                command_id: "background".into(),
                expected_revision: 1,
                payload: serde_json::json!({"background":{"type":"color","color":"#abcdef"}})
            })
            .await
            .unwrap(),
        ProjectCommandResult::Applied { .. }
    ));
    assert!(session
        .snapshot()
        .await
        .unwrap()
        .render_settings
        .unwrap()
        .original_canvas_size
        .is_some());
    let TimelineEditResult::Applied { document, .. } = session.undo_edit().await.unwrap() else {
        panic!("undo")
    };
    assert_eq!(
        serde_json::to_value(document.render_settings).unwrap(),
        serde_json::json!({"width":1920,"height":1080,"background":{"type":"color","color":"#abcdef"}})
    );
    let TimelineEditResult::Applied { document, .. } = session.redo_edit().await.unwrap() else {
        panic!("redo")
    };
    let render = document.render_settings.unwrap();
    assert_eq!(render.width, 1280);
    assert_eq!(
        render.background,
        serde_json::json!({"type":"color","color":"#abcdef"})
    );
    assert!(render.original_canvas_size.is_some());
}

#[tokio::test]
async fn external_scene_update_blocks_history_without_consuming_the_entry() {
    let session = open_settings_session().await;
    trim(&session, "plain", 0, 180_000, None).await;
    let saved = session.snapshot().await.unwrap().scenes.remove(0);
    let mut payload = saved.payload.clone();
    payload["external"] = serde_json::json!("preserve");
    let command = |id: &str, revision, scene_payload| ProjectCommand {
        kind: ProjectCommandKind::ProjectUpsertScene,
        command_id: id.into(),
        expected_revision: revision,
        payload: serde_json::json!({"sceneId":saved.scene_id,"ownerFeatureId":saved.owner_feature_id,"payloadSchemaVersion":saved.payload_schema_version,"payloadHash":saved.payload_hash,"scenePayload":scene_payload}),
    };
    session
        .apply(command("external", 1, payload))
        .await
        .unwrap();
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
    session
        .apply(command("restore", 2, saved.payload.clone()))
        .await
        .unwrap();
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
}

#[tokio::test]
async fn general_settings_reject_nonpositive_fractional_and_overflow_components() {
    let session = open_settings_session().await;
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    for key in [
        "width",
        "height",
        "frameRateNumerator",
        "frameRateDenominator",
    ] {
        for value in [
            serde_json::json!(0),
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!(4294967296u64),
        ] {
            let mut payload = serde_json::json!({});
            payload[key] = value.clone();
            let result = session
                .apply(ProjectCommand {
                    kind: ProjectCommandKind::ProjectUpdateSettings,
                    command_id: format!("bad-{key}-{value}"),
                    expected_revision: 0,
                    payload,
                })
                .await
                .unwrap();
            assert!(matches!(result, ProjectCommandResult::Failed { .. }));
            assert_eq!(
                serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
                before
            );
        }
    }
}

#[derive(Clone, Copy)]
enum RelatedExecutorMode {
    Valid,
    LateUnknown,
    Duplicate,
    PrimaryScene,
    NonObjectPayload,
    MismatchedRelatedId,
    InvalidPrimary,
    MismatchedPrimaryId,
    GroupInvalidation,
}

struct RelatedSceneExecutor {
    mode: RelatedExecutorMode,
}

impl rimecut_headless::TimelineEditExecutor for RelatedSceneExecutor {
    fn execute<'a>(
        &'a self,
        document: &'a serde_json::Value,
        command: &'a rimecut_headless::TimelineEditCommand,
    ) -> rimecut_headless::BoxedEditFuture<'a> {
        Box::pin(async move {
            let execution = rimecut_headless::TimelineEditExecutor::execute(
                &rimecut_headless::TimelineSdkExecutor,
                document,
                command,
            )
            .await;
            let (scene_id, scene_payload, project_settings) = match execution {
                rimecut_headless::EditExecution::Applied {
                    scene_id,
                    scene_payload,
                } => (scene_id, scene_payload, None),
                rimecut_headless::EditExecution::AppliedWithSettings {
                    scene_id,
                    scene_payload,
                    project_settings,
                } => (scene_id, scene_payload, Some(project_settings)),
                other => return other,
            };
            if matches!(self.mode, RelatedExecutorMode::GroupInvalidation)
                && command.command_id() != "group"
            {
                return rimecut_headless::EditExecution::AppliedWithDocumentChanges {
                    scene_id,
                    scene_payload,
                    related_scenes: Vec::new(),
                    project_settings,
                };
            }
            if matches!(self.mode, RelatedExecutorMode::InvalidPrimary) {
                return rimecut_headless::EditExecution::Applied {
                    scene_id,
                    scene_payload: serde_json::Value::Null,
                };
            }
            if matches!(self.mode, RelatedExecutorMode::MismatchedPrimaryId) {
                return rimecut_headless::EditExecution::Applied {
                    scene_id,
                    scene_payload: serde_json::json!({"id":"mismatched-primary"}),
                };
            }

            let mut related_scenes = vec![rimecut_timeline::ScenePayloadUpdate {
                scene_id: "scene-other".into(),
                scene_payload: related_payload(document, "scene-other", command.command_id()),
            }];
            match self.mode {
                RelatedExecutorMode::Valid => {}
                RelatedExecutorMode::LateUnknown => {
                    related_scenes.push(rimecut_timeline::ScenePayloadUpdate {
                        scene_id: "scene-missing".into(),
                        scene_payload: serde_json::json!({"id":"scene-missing"}),
                    });
                }
                RelatedExecutorMode::Duplicate => {
                    related_scenes.push(rimecut_timeline::ScenePayloadUpdate {
                        scene_id: "scene-other".into(),
                        scene_payload: serde_json::json!({"id":"scene-other","name":"duplicate"}),
                    });
                }
                RelatedExecutorMode::PrimaryScene => {
                    related_scenes.push(rimecut_timeline::ScenePayloadUpdate {
                        scene_id: "scene-main".into(),
                        scene_payload: related_payload(document, "scene-main", "primary-target"),
                    });
                }
                RelatedExecutorMode::NonObjectPayload => {
                    related_scenes.clear();
                    related_scenes.push(rimecut_timeline::ScenePayloadUpdate {
                        scene_id: "scene-other".into(),
                        scene_payload: serde_json::Value::Null,
                    });
                }
                RelatedExecutorMode::GroupInvalidation => {}
                RelatedExecutorMode::MismatchedRelatedId => {
                    related_scenes[0].scene_payload["id"] = serde_json::json!("wrong-id");
                }
                RelatedExecutorMode::InvalidPrimary | RelatedExecutorMode::MismatchedPrimaryId => {
                    unreachable!()
                }
            }
            rimecut_headless::EditExecution::AppliedWithDocumentChanges {
                scene_id,
                scene_payload,
                related_scenes,
                project_settings,
            }
        })
    }
}

fn related_payload(document: &serde_json::Value, scene_id: &str, name: &str) -> serde_json::Value {
    let scene = document["scenes"]
        .as_array()
        .expect("scenes array")
        .iter()
        .find(|scene| scene["sceneId"] == scene_id)
        .expect("related scene");
    let stored = &scene["payload"];
    let mut payload = stored
        .get("scenePayload")
        .cloned()
        .unwrap_or_else(|| stored.clone());
    payload["name"] = serde_json::json!(name);
    payload
}

async fn open_related_session(
    mode: RelatedExecutorMode,
    wrapped_related_payload: bool,
) -> std::sync::Arc<dyn HeadlessSession> {
    let mut document = two_scene_document();
    if wrapped_related_payload {
        let payload = document.scenes[1].payload.clone();
        document.scenes[1].payload = serde_json::json!({
            "ownerFeatureId": "related-owner",
            "scenePayload": payload,
            "portableExtension": {"keep": true}
        });
    }
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(std::sync::Arc::new(RelatedSceneExecutor { mode })),
        ..Default::default()
    });
    engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open related session")
}

#[tokio::test]
async fn related_scene_commit_undo_and_redo_share_one_patch_and_preserve_wrapper() {
    let session = open_related_session(RelatedExecutorMode::Valid, true).await;
    let original = session.snapshot().await.unwrap().scenes[1].payload.clone();
    let events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
    let received = events.clone();
    let _subscription = session.subscribe(std::sync::Arc::new(move |event| {
        if let SessionEvent::ProjectPatched { patch, .. } = event {
            received.lock().push(serde_json::to_value(patch).unwrap());
        }
    }));

    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    let TimelineEditResult::Applied {
        document,
        patch,
        next_revision,
        ..
    } = trim(&session, "related-commit", 0, 180_000, None).await
    else {
        panic!("related edit must apply")
    };
    assert!(patch.ops.iter().any(|op| matches!(
        op,
        ProjectPatchOp::Replace { path, .. } if path == "/scenes/1/payload"
    )));
    let mut patched = apply_patch(before, &patch);
    patched["revision"] = serde_json::to_value(&next_revision).unwrap();
    assert_eq!(patched, serde_json::to_value(&document).unwrap());
    assert_eq!(
        document.scenes[1].payload["portableExtension"]["keep"],
        true
    );
    assert_eq!(
        document.scenes[1].payload["scenePayload"]["name"],
        "related-commit"
    );
    assert_eq!(events.lock().len(), 1);
    assert_eq!(events.lock()[0], serde_json::to_value(&patch).unwrap());

    let TimelineEditResult::Applied { document, .. } = session.undo_edit().await.unwrap() else {
        panic!("related undo must apply")
    };
    assert_eq!(document.scenes[1].payload, original);
    assert_eq!(current_duration(&session).await, 240_000);

    let TimelineEditResult::Applied { document, .. } = session.redo_edit().await.unwrap() else {
        panic!("related redo must apply")
    };
    assert_eq!(
        document.scenes[1].payload["scenePayload"]["name"],
        "related-commit"
    );
    assert_eq!(current_duration(&session).await, 180_000);
}

#[tokio::test]
async fn related_scene_group_and_merge_keep_earliest_before_latest_after() {
    for grouped in [false, true] {
        let session = open_related_session(RelatedExecutorMode::Valid, false).await;
        let original_related = session.snapshot().await.unwrap().scenes[1].payload.clone();
        if grouped {
            session.begin_edit_group("related-group").await.unwrap();
        }
        let merge_key = (!grouped).then_some("related-gesture");
        trim(&session, "related-group-first", 0, 200_000, merge_key).await;
        trim(&session, "related-group-last", 1, 180_000, merge_key).await;
        if grouped {
            session.end_edit_group().await.unwrap();
        }
        assert_eq!(
            session.snapshot().await.unwrap().scenes[1].payload["name"],
            "related-group-last"
        );

        let TimelineEditResult::Applied { document, .. } = session.undo_edit().await.unwrap()
        else {
            panic!("grouped or merged related undo must apply")
        };
        assert_eq!(document.scenes[1].payload, original_related);
        assert_eq!(current_duration(&session).await, 240_000);

        let TimelineEditResult::Applied { document, .. } = session.redo_edit().await.unwrap()
        else {
            panic!("grouped or merged related redo must apply")
        };
        assert_eq!(document.scenes[1].payload["name"], "related-group-last");
        assert_eq!(current_duration(&session).await, 180_000);
    }
}

#[tokio::test]
async fn late_related_validation_failure_preserves_document_history_and_events() {
    let session = open_related_session(RelatedExecutorMode::LateUnknown, false).await;
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    let events = std::sync::Arc::new(parking_lot::Mutex::new(0usize));
    let received = events.clone();
    let _subscription = session.subscribe(std::sync::Arc::new(move |event| {
        if matches!(event, SessionEvent::ProjectPatched { .. }) {
            *received.lock() += 1;
        }
    }));

    assert!(matches!(
        trim(&session, "late-invalid-related", 0, 180_000, None).await,
        TimelineEditResult::Failed { error, .. }
            if error.code == EngineErrorCode::ProjectCommandRejected
    ));
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );
    assert_eq!(*events.lock(), 0);
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
}

#[tokio::test]
async fn related_validation_rejects_duplicates_primary_targets_and_non_object_payloads() {
    for mode in [
        RelatedExecutorMode::Duplicate,
        RelatedExecutorMode::PrimaryScene,
        RelatedExecutorMode::NonObjectPayload,
        RelatedExecutorMode::MismatchedRelatedId,
        RelatedExecutorMode::InvalidPrimary,
        RelatedExecutorMode::MismatchedPrimaryId,
    ] {
        let session = open_related_session(mode, false).await;
        let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        assert!(matches!(
            trim(&session, "invalid-related", 0, 180_000, None).await,
            TimelineEditResult::Failed { error, .. }
                if error.code == EngineErrorCode::ProjectCommandRejected
        ));
        assert_eq!(
            serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
            before
        );
        assert!(matches!(
            session.undo_edit().await.unwrap(),
            TimelineEditResult::Failed { .. }
        ));
    }
}

#[tokio::test]
async fn externally_changed_related_scene_blocks_undo_without_consuming_history() {
    let session = open_related_session(RelatedExecutorMode::Valid, true).await;
    let original = session.snapshot().await.unwrap().scenes[1].payload.clone();
    trim(&session, "related-external", 0, 180_000, None).await;
    let saved = session.snapshot().await.unwrap().scenes.remove(1);
    let mut changed = saved.payload.clone();
    changed["scenePayload"]["external"] = serde_json::json!("preserve");
    let upsert = |id: &str, revision, scene_payload| ProjectCommand {
        kind: ProjectCommandKind::ProjectUpsertScene,
        command_id: id.into(),
        expected_revision: revision,
        payload: serde_json::json!({
            "sceneId": saved.scene_id,
            "ownerFeatureId": saved.owner_feature_id,
            "payloadSchemaVersion": saved.payload_schema_version,
            "payloadHash": saved.payload_hash,
            "scenePayload": scene_payload
        }),
    };
    session
        .apply(upsert("external-related", 1, changed))
        .await
        .unwrap();
    let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(
        serde_json::to_value(session.snapshot().await.unwrap()).unwrap(),
        before
    );

    session
        .apply(upsert("restore-related", 2, saved.payload.clone()))
        .await
        .unwrap();
    let TimelineEditResult::Applied { document, .. } = session.undo_edit().await.unwrap() else {
        panic!("restored dependent snapshot must leave history available")
    };
    assert_eq!(document.scenes[1].payload, original);
    assert_eq!(current_duration(&session).await, 240_000);
}

#[tokio::test]
async fn deleting_related_scene_invalidates_referencing_history() {
    let session = open_related_session(RelatedExecutorMode::Valid, false).await;
    trim(&session, "related-delete", 0, 180_000, None).await;
    let removed = session
        .apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectRemoveScene,
            command_id: "remove-related".into(),
            expected_revision: 1,
            payload: serde_json::json!({"sceneId":"scene-other"}),
        })
        .await
        .unwrap();
    assert!(matches!(removed, ProjectCommandResult::Applied { .. }));
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
}

#[tokio::test]
async fn record_history_false_clears_redo_without_recording_or_replay_aliasing() {
    let session = open_session().await;
    trim(&session, "history-before-no-record", 0, 180_000, None).await;
    session.undo_edit().await.unwrap();

    let mut raw = trim_command("no-record", 2, 120_000, None);
    raw["recordHistory"] = serde_json::json!(false);
    let command = parse_timeline_edit_command(&raw).expect("no-history trim parses");
    assert!(matches!(
        session.execute_edit(command).await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(current_duration(&session).await, 120_000);

    let mut changed_identity = trim_command("no-record", 0, 120_000, None);
    assert!(matches!(
        session
            .execute_edit(parse_timeline_edit_command(&changed_identity).unwrap())
            .await
            .unwrap(),
        TimelineEditResult::Failed { error, .. }
            if error.code == EngineErrorCode::ProjectCommandRejected
    ));
    changed_identity["recordHistory"] = serde_json::json!(false);
    assert!(matches!(
        session
            .execute_edit(parse_timeline_edit_command(&changed_identity).unwrap())
            .await
            .unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert!(matches!(
        session.redo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
}

#[tokio::test]
async fn deleting_related_scene_closes_group_before_later_history_push() {
    let session = open_related_session(RelatedExecutorMode::GroupInvalidation, false).await;
    let related_scene = session.snapshot().await.unwrap().scenes.remove(1);
    trim(&session, "before-group", 0, 220_000, None).await;
    session.begin_edit_group("invalidated-group").await.unwrap();
    trim(&session, "group", 1, 200_000, None).await;

    let removed = session
        .apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectRemoveScene,
            command_id: "remove-group-related".into(),
            expected_revision: 2,
            payload: serde_json::json!({"sceneId":"scene-other"}),
        })
        .await
        .unwrap();
    assert!(matches!(removed, ProjectCommandResult::Applied { .. }));
    let restored = session
        .apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectUpsertScene,
            command_id: "restore-group-related".into(),
            expected_revision: 3,
            payload: serde_json::json!({
                "sceneId": related_scene.scene_id,
                "ownerFeatureId": related_scene.owner_feature_id,
                "payloadSchemaVersion": related_scene.payload_schema_version,
                "payloadHash": related_scene.payload_hash,
                "scenePayload": related_scene.payload
            }),
        })
        .await
        .unwrap();
    assert!(matches!(restored, ProjectCommandResult::Applied { .. }));

    trim(&session, "after-group", 4, 180_000, None).await;
    assert!(matches!(
        session.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(
        current_duration(&session).await,
        200_000,
        "the post-invalidation edit must have its own history entry"
    );
}
