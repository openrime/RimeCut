use rimecut_headless::{
    HeadlessEngine, InMemoryHeadlessEngine, MediaSourceDescriptor, MediaSourceKind,
    ProjectDocument, ProjectHost, ProjectMetadata, ProjectRevision, ProjectTimeline,
    SessionOpenOptions,
};

fn document() -> ProjectDocument {
    ProjectDocument {
        extra: Default::default(),
        project_id: "resources".into(),
        schema_version: 2,
        revision: ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: ProjectMetadata {
            extra: Default::default(),
            title: "resources".into(),
            created_at_ms: 0,
            updated_at_ms: 0,
            host: ProjectHost {
                extra: Default::default(),
                platform: "web".into(),
                app_version: "0.4.0".into(),
            },
        },
        providers: Default::default(),
        timeline: ProjectTimeline {
            extra: Default::default(),
            duration_us: 1,
            frame_rate_numerator: 30,
            frame_rate_denominator: 1,
            sample_rate: 48_000,
            channels: 2,
        },
        render_settings: None,
        current_scene_id: None,
        media: vec![],
        scenes: vec![],
    }
}

#[tokio::test]
async fn explicit_media_and_frame_lifetimes_match_ts_contract() {
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    let handle = session
        .open_media(MediaSourceDescriptor {
            media_id: "m1".into(),
            kind: MediaSourceKind::Pool,
            locator: "asset-1".into(),
            mime_type: Some("video/mp4".into()),
            telemetry: None,
        })
        .await
        .expect("open media");
    assert_eq!(handle.media_id, "m1");
    assert_eq!(handle.descriptor_version, 1);
    session
        .update_media_metadata(
            "m1",
            serde_json::from_value(serde_json::json!({ "telemetryStatus": "ready" })).unwrap(),
        )
        .await
        .expect("update open media metadata");
    session.close_media("m1").await.expect("close media");
    assert!(session.close_media("m1").await.is_err());
    assert!(session
        .update_media_metadata("m1", Default::default())
        .await
        .is_err());
    session
        .release_frame("frame-1")
        .await
        .expect("idempotent frame release");
    session.dispose().await.expect("dispose");
}
