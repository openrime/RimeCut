use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, HeadlessSession,
    InMemoryEngineOptions, ProjectDocument, SessionOpenOptions, TimelineEditCommand,
    TimelineEditResult,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn scene(id: &str, is_main: bool, duration: i64) -> Value {
    json!({"sceneId":id,"ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,
        "payloadHash":"0".repeat(64),"payload":{"id":id,"name":id,"isMain":is_main,"order":0,
        "tracks":{"main":{"id":"main","type":"video","name":"Main","elements":[{
            "id":"clip","type":"video","name":"Clip","startTime":0,"duration":duration,
            "trimStart":0,"trimEnd":0,"sourceDuration":1_200_000,"mediaId":"media","params":{}
        }]},"overlay":[],"audio":[]},"bookmarks":[],
        "createdAt":"2026-10-13T00:00:00Z","updatedAt":"2026-10-13T00:00:00Z"}})
}

fn document(scenes: Vec<Value>, duration_us: u64, current: &str) -> ProjectDocument {
    serde_json::from_value(json!({
        "projectId":"duration-session","schemaVersion":2,
        "revision":{"counter":0,"hash":"0".repeat(64)},
        "metadata":{"title":"Duration","createdAtMs":0,"updatedAtMs":0,
            "host":{"platform":"rust-consumer","appVersion":"0.5.0"}},
        "providers":{},"timeline":{"durationMicroseconds":duration_us,
            "frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2},
        "currentSceneId":current,"media":[],"scenes":scenes
    }))
    .expect("valid canonical duration seed")
}

async fn open(document: ProjectDocument) -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open duration session")
}

fn command(kind: &str, scene: &str, payload: Value) -> TimelineEditCommand {
    parse_timeline_edit_command(&json!({"kind":kind,"commandId":kind,"sceneId":scene,
        "expectedRevision":0,"payload":payload}))
    .expect("valid duration edit")
}

async fn verify_round_trip(
    seed: ProjectDocument,
    edit: TimelineEditCommand,
    expected_us: u64,
) -> ProjectDocument {
    let session = open(seed.clone()).await;
    let result = session.execute_edit(edit).await.expect("execute edit");
    assert!(
        matches!(result, TimelineEditResult::Applied { .. }),
        "{result:?}"
    );
    let applied = session.snapshot().await.expect("applied snapshot");
    assert_eq!(applied.timeline.duration_us, expected_us);
    assert!(matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Applied { .. }
    ));
    let mut undone = session.snapshot().await.expect("undo snapshot");
    undone.revision = seed.revision.clone();
    assert_eq!(
        serde_json::to_value(undone).expect("undo wire"),
        serde_json::to_value(seed).expect("seed wire")
    );
    assert!(matches!(
        session.redo_edit().await.expect("redo"),
        TimelineEditResult::Applied { .. }
    ));
    let redone = session.snapshot().await.expect("redo snapshot");
    assert_eq!(redone.timeline.duration_us, expected_us);
    assert_eq!(
        serde_json::to_value(&redone.scenes).expect("redo scenes"),
        serde_json::to_value(&applied.scenes).expect("applied scenes")
    );
    let reopened = open(
        serde_json::from_slice(&serde_json::to_vec(&redone).expect("serialize durable checkpoint"))
            .expect("deserialize durable checkpoint"),
    )
    .await;
    assert_eq!(
        serde_json::to_value(reopened.snapshot().await.expect("reopened snapshot"))
            .expect("reopen wire"),
        serde_json::to_value(&redone).expect("redo wire")
    );
    reopened.dispose().await.expect("dispose reopened session");
    session.dispose().await.expect("dispose original session");
    applied
}

#[tokio::test]
async fn ordinary_duration_edits_survive_undo_redo_and_serialized_reopen() {
    let inserted = json!({"id":"new-clip","type":"video","name":"New clip","mediaId":"media",
        "params":{},"startTime":120_000,"duration":120_000,"trimStart":0,"trimEnd":0,"sourceDuration":120_000});
    let edits = [
        (
            "timeline.trim",
            json!({"payloadVersion":1,"elementId":"clip","duration":24_000}),
            200_000,
        ),
        (
            "timeline.move",
            json!({"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","toTrackId":"main","startTime":240_000}),
            3_000_000,
        ),
        (
            "timeline.split",
            json!({"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","splitAtTime":60_000,"rightElementId":"right","retainSide":"left"}),
            500_000,
        ),
        (
            "timeline.delete",
            json!({"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","removeConnectedTransitions":true}),
            0,
        ),
        (
            "timeline.insert",
            json!({"payloadVersion":1,"element":inserted,"elementData":inserted,"placement":{"mode":"explicit","trackId":"main"}}),
            2_000_000,
        ),
    ];
    for (kind, payload, expected_us) in edits {
        verify_round_trip(
            document(vec![scene("scene", true, 120_000)], 1_000_000, "scene"),
            command(kind, "scene", payload),
            expected_us,
        )
        .await;
    }
}

#[tokio::test]
async fn first_main_scene_wins_and_no_main_uses_first_scene() {
    let trim = || {
        command(
            "timeline.trim",
            "source",
            json!({"payloadVersion":1,"elementId":"clip","duration":24_000}),
        )
    };
    verify_round_trip(
        document(
            vec![
                scene("source", false, 120_000),
                scene("selected-main", true, 240_000),
            ],
            2_000_000,
            "source",
        ),
        trim(),
        2_000_000,
    )
    .await;
    verify_round_trip(
        document(
            vec![
                scene("source", false, 120_000),
                scene("other", false, 240_000),
            ],
            1_000_000,
            "source",
        ),
        trim(),
        200_000,
    )
    .await;
}

#[tokio::test]
async fn related_template_snapshot_and_duration_commit_as_one_history_unit() {
    let source = scene("source", false, 120_000);
    let mut main = scene("main-scene", true, 240_000);
    main["payload"]["tracks"]["main"]["elements"][0] = json!({
        "id":"template","type":"template-clip","name":"Template","templateId":"source",
        "startTime":0,"duration":240_000,"trimStart":0,"trimEnd":0,"params":{},
        "templateScene":source["payload"]
    });
    let result = verify_round_trip(
        document(vec![source, main], 2_000_000, "source"),
        command(
            "timeline.trim",
            "source",
            json!({"payloadVersion":1,"elementId":"clip","duration":24_000}),
        ),
        2_000_000,
    )
    .await;
    assert_eq!(
        result.scenes[1].payload["tracks"]["main"]["elements"][0]["templateScene"]["tracks"]
            ["main"]["elements"][0]["duration"],
        24_000
    );
}

#[tokio::test]
async fn unsafe_duration_rejection_preserves_the_complete_document_and_revision() {
    let seed = document(vec![scene("scene", true, 120_000)], 1_000_000, "scene");
    let session = open(seed.clone()).await;
    let result = session
        .execute_edit(command(
            "timeline.move",
            "scene",
            json!({
                "payloadVersion":1,"elementId":"clip","sourceTrackId":"main","toTrackId":"main",
                "startTime":9_007_199_254_740_000_u64
            }),
        ))
        .await
        .expect("execute transport");
    assert!(
        matches!(result, TimelineEditResult::Failed { .. }),
        "{result:?}"
    );
    assert_eq!(
        serde_json::to_value(session.snapshot().await.expect("unchanged snapshot"))
            .expect("snapshot wire"),
        serde_json::to_value(seed).expect("seed wire")
    );
    session.dispose().await.expect("dispose rejected session");
}
