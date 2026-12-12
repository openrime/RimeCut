use rimecut_headless::{
    HeadlessEngine, InMemoryHeadlessEngine, ProjectCommand, ProjectCommandKind,
    ProjectCommandResult, SessionOpenOptions,
};
use serde_json::json;

#[tokio::test]
async fn commit_timeline_updates_export_duration_atomically(
) -> Result<(), Box<dyn std::error::Error>> {
    let document = serde_json::from_value(json!({
        "projectId":"retime-duration", "schemaVersion":2,
        "revision":{"counter":0,"hash":"0".repeat(64)},
        "metadata":{"title":"Retime", "createdAtMs":0,"updatedAtMs":0,"host":{"platform":"test","appVersion":"0.5.0"}},
        "providers":{}, "timeline":{"durationMicroseconds":1_000_000,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2}, "scenes":[]
    }))?;
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await?;
    let payload = json!({"durationMicroseconds":2_000_000,"scenes":[{"sceneId":"main","ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,"payloadHash":"0".repeat(64),"scenePayload":{"id":"main"}}]});
    let result = session
        .apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectCommitTimeline,
            command_id: "duration-1".into(),
            expected_revision: 0,
            payload: payload.clone(),
        })
        .await?;
    match result {
        ProjectCommandResult::Applied {
            document,
            next_revision,
            patch,
            ..
        } => {
            assert_eq!(document.timeline.duration_us, 2_000_000);
            assert_eq!(next_revision.counter, 1);
            assert!(serde_json::to_value(patch)?["ops"]
                .as_array()
                .is_some_and(|ops| ops
                    .iter()
                    .any(|op| op["path"] == "/timeline/durationMicroseconds")));
        }
        ProjectCommandResult::Failed(failure) => return Err(failure.error.to_string().into()),
        ProjectCommandResult::Unchanged { .. } => {
            panic!("legacy command must retain applied or rejected status")
        }
    }
    let stale = session
        .apply(ProjectCommand {
            kind: ProjectCommandKind::ProjectCommitTimeline,
            command_id: "duration-stale".into(),
            expected_revision: 0,
            payload,
        })
        .await?;
    assert!(matches!(stale, ProjectCommandResult::Failed(_)));
    assert_eq!(session.snapshot().await?.timeline.duration_us, 2_000_000);
    session.dispose().await?;
    Ok(())
}
