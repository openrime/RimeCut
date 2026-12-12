use rimecut_headless::{
    create_timeline_engine, HeadlessEngine, HeadlessSession, InMemoryEngineOptions, ProjectCommand,
    ProjectCommandKind, ProjectCommandResult, ProjectDocument, SessionOpenOptions,
    TimelineEditResult,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn document() -> ProjectDocument {
    serde_json::from_value(json!({"projectId":"project","schemaVersion":2,"revision":{"counter":0,"hash":"seed"},"metadata":{"title":"Before","createdAtMs":0,"updatedAtMs":0,"host":{"platform":"test","appVersion":"1"}},"providers":{},"timeline":{"durationMicroseconds":0,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2},"currentSceneId":"a","media":[],"scenes":[scene("a",true),scene("b",false)],"extension":{"keep":true}})).unwrap()
}
fn scene(id: &str, main: bool) -> Value {
    json!({"sceneId":id,"ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,"payloadHash":"seed","payload":{"id":id,"name":id,"isMain":main,"order":if main {0} else {1},"createdAt":"2026-10-20T00:00:00.000Z","updatedAt":"2026-10-20T00:00:00.000Z","tracks":{"main":{"id":format!("track-{id}"),"name":"Main Track","type":"video","muted":false,"hidden":false,"elements":[]},"overlay":[],"audio":[]},"bookmarks":[]}})
}
async fn session() -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .unwrap()
}
async fn apply(
    session: &Arc<dyn HeadlessSession>,
    id: &str,
    history: &str,
    operations: Value,
) -> ProjectCommandResult {
    session
        .apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectTransaction,
            command_id: id.into(),
            expected_revision: session.describe().revision.counter,
            payload: json!({"payloadVersion":1,"history":history,"operations":operations}),
        })
        .await
        .unwrap()
}
fn applied(result: ProjectCommandResult) -> ProjectDocument {
    let ProjectCommandResult::Applied { document, .. } = result else {
        panic!("must apply: {result:?}")
    };
    document
}
#[tokio::test]
async fn malformed_scene_removal_links_return_structured_transaction_rejections() {
    for malformed in [
        json!({"isMain":true,"tracks":{"main":{"elements":[{"type":"template-clip","templateId":"b","id":"clip"}],"transitions":[{"elementAId":"clip","elementBId":7}]}}}),
        json!({"isMain":true,"tracks":{"main":{"elements":[{"type":"template-clip","templateId":"b","id":"clip"}],"transitions":"not-an-array"}}}),
    ] {
        let mut seed = document();
        seed.scenes[0].payload = malformed;
        let session = create_timeline_engine(InMemoryEngineOptions::default())
            .open_session(SessionOpenOptions {
                document: seed,
                user_providers: Default::default(),
            })
            .await
            .unwrap();
        let result = apply(
            &session,
            "malformed-remove",
            "none",
            json!([{"op":"scene.remove","sceneIds":["b"]}]),
        )
        .await;
        assert!(matches!(result, ProjectCommandResult::Failed(_)));
        assert_eq!(session.describe().revision.counter, 0);
        session.dispose().await.unwrap();
    }
}

#[tokio::test]
async fn late_failure_and_empty_group_rejection_are_atomic() {
    let s = session().await;
    let before = serde_json::to_value(s.snapshot().await.unwrap()).unwrap();
    let result = apply(&s,"bad","record",json!([{"op":"project.update-metadata","updates":{"title":"Changed"}},{"op":"scene.set-current","sceneId":"missing"}])).await;
    let ProjectCommandResult::Failed(failure) = result else {
        panic!("must fail")
    };
    assert_eq!(failure.error.detail["operationIndex"], 1);
    assert_eq!(
        serde_json::to_value(s.snapshot().await.unwrap()).unwrap(),
        before
    );
    s.begin_edit_group("empty").await.unwrap();
    assert!(matches!(
        apply(
            &s,
            "group",
            "record",
            json!([{"op":"project.update-metadata","updates":{"title":"Changed"}}])
        )
        .await,
        ProjectCommandResult::Failed(_)
    ));
    assert_eq!(
        serde_json::to_value(s.snapshot().await.unwrap()).unwrap(),
        before
    );
}
#[tokio::test]
async fn history_preserves_later_navigation_annotations_and_resource_metadata() {
    let s = session().await;
    applied(
        apply(
            &s,
            "title",
            "record",
            json!([{"op":"project.update-metadata","updates":{"title":"Changed","updatedAtMs":1}}]),
        )
        .await,
    );
    applied(apply(&s,"navigation","none",json!([{"op":"scene.set-current","sceneId":"b"},{"op":"project.update-metadata","updates":{"updatedAtMs":2}}])).await);
    assert!(matches!(
        s.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    let undo = serde_json::to_value(s.snapshot().await.unwrap()).unwrap();
    assert_eq!(undo["metadata"]["title"], "Before");
    assert_eq!(undo["metadata"]["updatedAtMs"], 2);
    assert_eq!(undo["currentSceneId"], "b");
    assert_eq!(undo["extension"], json!({"keep":true}));
    assert!(matches!(
        s.redo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(s.snapshot().await.unwrap().metadata.title, "Changed");
}
#[tokio::test]
async fn unchanged_replays_before_stale_and_preserves_redo() {
    let s = session().await;
    applied(
        apply(
            &s,
            "title",
            "record",
            json!([{"op":"project.update-metadata","updates":{"title":"Changed"}}]),
        )
        .await,
    );
    s.undo_edit().await.unwrap();
    let command = ProjectCommand {
        kind: ProjectCommandKind::ProjectTransaction,
        command_id: "no-op".into(),
        expected_revision: s.describe().revision.counter,
        payload: json!({"payloadVersion":1,"history":"record","operations":[{"op":"scene.set-current","sceneId":"a"}]}),
    };
    assert!(matches!(
        s.apply(command.clone()).await.unwrap(),
        ProjectCommandResult::Unchanged { .. }
    ));
    s.redo_edit().await.unwrap();
    let revision = s.describe().revision;
    assert!(matches!(
        s.apply(command).await.unwrap(),
        ProjectCommandResult::Unchanged { .. }
    ));
    assert_eq!(s.describe().revision, revision);
}
#[tokio::test]
async fn document_conflicts_leave_history_retryable_and_business_edits_fork_redo() {
    let s = session().await;
    applied(
        apply(
            &s,
            "title",
            "record",
            json!([{"op":"project.update-metadata","updates":{"title":"Changed"}}]),
        )
        .await,
    );
    applied(
        apply(
            &s,
            "conflict",
            "none",
            json!([{"op":"project.update-metadata","updates":{"title":"Other"}}]),
        )
        .await,
    );
    let revision = s.describe().revision;
    assert!(matches!(
        s.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(s.describe().revision, revision);
    applied(
        apply(
            &s,
            "restore",
            "none",
            json!([{"op":"project.update-metadata","updates":{"title":"Changed"}}]),
        )
        .await,
    );
    assert!(matches!(
        s.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    applied(
        apply(
            &s,
            "fork",
            "none",
            json!([{"op":"project.update-settings","updates":{"width":640}}]),
        )
        .await,
    );
    assert!(matches!(
        s.redo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
}
#[tokio::test]
async fn recorded_deletion_restores_navigation_and_prior_document_history() {
    let s = session().await;
    applied(apply(&s,"rename","record",json!([{"op":"scene.rename","sceneId":"b","name":"Renamed","updatedAt":"2026-10-20T00:01:00.000Z"}])).await);
    applied(
        apply(
            &s,
            "select",
            "none",
            json!([{"op":"scene.set-current","sceneId":"b"}]),
        )
        .await,
    );
    applied(
        apply(
            &s,
            "remove",
            "record",
            json!([{"op":"scene.remove","sceneIds":["b"]}]),
        )
        .await,
    );
    assert!(matches!(
        s.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(
        s.snapshot().await.unwrap().current_scene_id.as_deref(),
        Some("b")
    );
    assert!(matches!(
        s.undo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(s.snapshot().await.unwrap().scenes[1].payload["name"], "b");
    assert!(matches!(
        s.redo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert!(matches!(
        s.redo_edit().await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(
        s.snapshot().await.unwrap().current_scene_id.as_deref(),
        Some("a")
    );
}

#[tokio::test]
async fn mixed_scene_settings_and_deleted_scene_entries_replay_in_real_order() {
    let mut seed = document();
    seed.scenes[1].payload["tracks"]["main"]["elements"] = json!([{"type":"video","id":"clip","name":"clip","startTime":0,"duration":240000,"trimStart":0,"trimEnd":0,"params":{},"mediaId":"media","sourceDuration":2400000}]);
    let s = create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    let trim = rimecut_headless::parse_timeline_edit_command(&json!({"kind":"timeline.trim","commandId":"trim","expectedRevision":0,"sceneId":"b","payload":{"payloadVersion":1,"elementId":"clip","duration":180000}})).unwrap();
    assert!(matches!(
        s.execute_edit(trim).await.unwrap(),
        TimelineEditResult::Applied { .. }
    ));
    applied(
        apply(
            &s,
            "settings",
            "record",
            json!([{"op":"project.update-settings","updates":{"frameRateNumerator":24}}]),
        )
        .await,
    );
    applied(
        apply(
            &s,
            "remove",
            "record",
            json!([{"op":"scene.remove","sceneIds":["b"]}]),
        )
        .await,
    );
    for _ in 0..3 {
        assert!(matches!(
            s.undo_edit().await.unwrap(),
            TimelineEditResult::Applied { .. }
        ));
    }
    let restored = s.snapshot().await.unwrap();
    assert_eq!(restored.timeline.frame_rate_numerator, 30);
    assert_eq!(
        restored.scenes[1].payload["tracks"]["main"]["elements"][0]["duration"],
        240000
    );
    for _ in 0..3 {
        assert!(matches!(
            s.redo_edit().await.unwrap(),
            TimelineEditResult::Applied { .. }
        ));
    }
    let redone = s.snapshot().await.unwrap();
    assert_eq!(redone.scenes.len(), 1);
    assert_eq!(redone.timeline.frame_rate_numerator, 24);
    assert_eq!(redone.revision.counter, 9);
}

#[tokio::test]
async fn recorded_result_reports_exact_history_token_and_replay_identity() {
    let s = session().await;
    let result = apply(
        &s,
        "title",
        "record",
        json!([{"op":"project.update-metadata","updates":{"title":"Changed"}}]),
    )
    .await;
    let ProjectCommandResult::Applied {
        undo_token,
        history: Some(history),
        ..
    } = result
    else {
        panic!("expected history descriptor")
    };
    assert_eq!(undo_token.as_deref(), Some("undo-title"));
    assert_eq!(history.undo_depth, 1);
    assert_eq!(history.redo_depth, 0);
    assert_eq!(history.undo_token, undo_token);
    let TimelineEditResult::Applied {
        command_id,
        history: Some(history),
        ..
    } = s.undo_edit().await.unwrap()
    else {
        panic!("expected document undo")
    };
    assert_eq!(command_id, "undo:undo-title");
    assert_eq!(history.undo_depth, 0);
    assert_eq!(history.redo_depth, 1);
    assert_eq!(history.redo_token.as_deref(), Some("undo-title"));
}

#[tokio::test]
async fn exhausted_safe_counter_rejects_before_document_or_history_mutation() {
    let mut seed = document();
    seed.revision.counter = 9_007_199_254_740_990;
    let s = create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    applied(
        apply(
            &s,
            "last",
            "record",
            json!([{"op":"project.update-metadata","updates":{"title":"Last"}}]),
        )
        .await,
    );
    let before = serde_json::to_value(s.snapshot().await.unwrap()).unwrap();
    assert!(matches!(
        apply(
            &s,
            "overflow",
            "record",
            json!([{"op":"project.update-metadata","updates":{"title":"Overflow"}}])
        )
        .await,
        ProjectCommandResult::Failed(_)
    ));
    assert_eq!(
        serde_json::to_value(s.snapshot().await.unwrap()).unwrap(),
        before
    );
    assert!(matches!(
        s.undo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
    assert_eq!(
        serde_json::to_value(s.snapshot().await.unwrap()).unwrap(),
        before
    );
    assert!(matches!(
        s.redo_edit().await.unwrap(),
        TimelineEditResult::Failed { .. }
    ));
}

#[tokio::test]
async fn business_document_none_rejects_open_scene_group_but_navigation_is_allowed() {
    let s = session().await;
    s.begin_edit_group("group").await.unwrap();
    assert!(matches!(
        apply(
            &s,
            "business",
            "none",
            json!([{"op":"project.update-metadata","updates":{"title":"Unsafe"}}])
        )
        .await,
        ProjectCommandResult::Failed(_)
    ));
    applied(
        apply(
            &s,
            "navigation",
            "none",
            json!([{"op":"scene.set-current","sceneId":"b"}]),
        )
        .await,
    );
    assert_eq!(s.snapshot().await.unwrap().metadata.title, "Before");
    s.end_edit_group().await.unwrap();
}

#[tokio::test]
async fn superseded_annotation_only_history_consumes_without_revision_or_events() {
    let s = session().await;
    let events = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = events.clone();
    let _subscription = s.subscribe(Arc::new(move |event| {
        if matches!(event, rimecut_headless::SessionEvent::ProjectPatched { .. }) {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }));
    applied(
        apply(
            &s,
            "timestamp",
            "record",
            json!([{"op":"project.update-metadata","updates":{"updatedAtMs":1}}]),
        )
        .await,
    );
    applied(apply(&s,"later","none",json!([{"op":"scene.set-current","sceneId":"b"},{"op":"project.update-metadata","updates":{"updatedAtMs":2}}])).await);
    let revision = s.describe().revision;
    let event_count = events.load(std::sync::atomic::Ordering::SeqCst);
    let TimelineEditResult::Unchanged {
        command_id,
        history: Some(history),
        ..
    } = s.undo_edit().await.unwrap()
    else {
        panic!("superseded annotation undo must be unchanged")
    };
    assert_eq!(command_id, "undo:undo-timestamp");
    assert_eq!((history.undo_depth, history.redo_depth), (0, 1));
    assert_eq!(history.redo_token.as_deref(), Some("undo-timestamp"));
    let TimelineEditResult::Unchanged {
        command_id,
        history: Some(history),
        ..
    } = s.redo_edit().await.unwrap()
    else {
        panic!("superseded annotation redo must be unchanged")
    };
    assert_eq!(command_id, "redo:undo-timestamp");
    assert_eq!((history.undo_depth, history.redo_depth), (1, 0));
    assert_eq!(history.undo_token.as_deref(), Some("undo-timestamp"));
    assert_eq!(s.describe().revision, revision);
    assert_eq!(
        events.load(std::sync::atomic::Ordering::SeqCst),
        event_count
    );
    let final_document = s.snapshot().await.unwrap();
    assert_eq!(final_document.metadata.updated_at_ms, 2);
    assert_eq!(final_document.current_scene_id.as_deref(), Some("b"));
}

#[tokio::test]
async fn unrecorded_business_transaction_breaks_scene_gesture_coalescing() {
    let mut seed = document();
    seed.timeline.duration_us = 2_000_000;
    seed.scenes[0].payload["tracks"]["main"]["elements"] = json!([{"id":"clip","type":"video","name":"Clip","mediaId":"media","startTime":0,"duration":240000,"trimStart":0,"trimEnd":0,"params":{},"sourceDuration":240000}]);
    let s = create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    for (id, duration) in [("before-rename", 180000), ("after-rename", 120000)] {
        if id == "after-rename" {
            applied(apply(&s, "rename-unrecorded", "none", json!([{"op":"scene.rename","sceneId":"a","name":"Renamed","updatedAt":"2026-10-20T00:00:01.000Z"}])).await);
        }
        let command = rimecut_headless::parse_timeline_edit_command(&json!({"kind":"timeline.trim","commandId":id,"expectedRevision":s.describe().revision.counter,"sceneId":"a","mergeKey":"same-drag","payload":{"payloadVersion":1,"elementId":"clip","duration":duration}})).unwrap();
        assert!(matches!(
            s.execute_edit(command).await.unwrap(),
            TimelineEditResult::Applied { .. }
        ));
    }
    let undone = s.undo_edit().await.unwrap();
    assert!(matches!(undone, TimelineEditResult::Applied { .. }));
    let snapshot = s.snapshot().await.unwrap();
    assert_eq!(snapshot.scenes[0].payload["name"], "Renamed");
    assert_eq!(
        snapshot.scenes[0].payload["tracks"]["main"]["elements"][0]["duration"],
        180000
    );
    let before_conflict = serde_json::to_value(snapshot).unwrap();
    for _ in 0..2 {
        assert!(matches!(
            s.undo_edit().await.unwrap(),
            TimelineEditResult::Failed { .. }
        ));
        assert_eq!(
            serde_json::to_value(s.snapshot().await.unwrap()).unwrap(),
            before_conflict
        );
    }
    s.dispose().await.unwrap();
}
