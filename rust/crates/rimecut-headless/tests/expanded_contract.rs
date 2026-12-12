use rimecut_headless::{
    CapabilityDescriptor, ExportJobRequest, HeadlessEngine, InMemoryEngineOptions,
    InMemoryHeadlessEngine, MediaSourceDescriptor, MediaSourceKind, ProjectDocument, ProjectHost,
    ProjectMetadata, ProjectRevision, ProjectTimeline, ProviderSelection, SelectProviderRequest,
    SessionOpenOptions,
};

fn document() -> ProjectDocument {
    ProjectDocument {
        extra: Default::default(),
        project_id: "expanded".into(),
        schema_version: 2,
        revision: ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: ProjectMetadata {
            extra: Default::default(),
            title: "expanded".into(),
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
        current_scene_id: None,
        render_settings: None,
        media: vec![],
        scenes: vec![],
    }
}

#[tokio::test]
async fn engine_and_session_expose_expanded_contract() {
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        capabilities: vec![CapabilityDescriptor {
            capability: "runtime.media.codec/v1".into(),
            providers: vec!["org.rimecut.web-codec".into()],
        }],
        ..Default::default()
    });
    assert_eq!(engine.list_capabilities().len(), 1);
    let session = engine
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    let selected = session
        .select_provider(SelectProviderRequest {
            capability: "runtime.media.codec/v1".into(),
            selection: ProviderSelection {
                extra: Default::default(),
                provider_id: "org.rimecut.web-codec".into(),
                capability_version: "v1".into(),
                config: None,
            },
        })
        .await
        .expect("select provider");
    assert!(matches!(
        selected,
        rimecut_headless::ProjectCommandResult::Applied { .. }
    ));
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(
        snapshot.providers["runtime.media.codec/v1"].provider_id,
        "org.rimecut.web-codec"
    );
    let job = session.export(ExportJobRequest {
        session_id: session.describe().session_id,
        job_id: "job-1".into(),
        scene_id: "scene-1".into(),
        destination: MediaSourceDescriptor {
            media_id: "out".into(),
            kind: MediaSourceKind::NativePath,
            locator: "/tmp/out.mp4".into(),
            mime_type: None,
            telemetry: None,
        },
        start_us: 0,
        end_us: 1,
        encoder_config: None,
        document_revision: None,
        provider_set_id: None,
    });
    let result = job.result().await.expect("result");
    assert_eq!(result.status, rimecut_headless::ExportResultStatus::Failed);
    assert!(result.output.is_none());
    assert_eq!(
        result.error.expect("missing export host error").code,
        rimecut_headless::EngineErrorCode::ProviderUnavailable
    );
}

#[tokio::test]
async fn provider_selection_without_config_round_trips_raw_acknowledged_document() {
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    for config in [None, Some(serde_json::json!({ "quality": "balanced" }))] {
        let result = session
            .select_provider(SelectProviderRequest {
                capability: "runtime.media.codec/v1".into(),
                selection: ProviderSelection {
                    extra: Default::default(),
                    provider_id: "org.rimecut.web-codec".into(),
                    capability_version: "v1".into(),
                    config,
                },
            })
            .await
            .expect("select provider");
        let acknowledged = match result {
            rimecut_headless::ProjectCommandResult::Applied { document, .. } => document,
            _ => panic!("provider selection must apply"),
        };
        let acknowledged = serde_json::to_value(acknowledged).expect("acknowledged JSON");
        let snapshot = serde_json::to_value(session.snapshot().await.expect("snapshot"))
            .expect("snapshot JSON");
        assert_eq!(
            acknowledged, snapshot,
            "raw ack must equal durable Session checkpoint"
        );
        let restored = engine
            .open_session(SessionOpenOptions {
                document: serde_json::from_value(acknowledged.clone()).expect("valid checkpoint"),
                user_providers: Default::default(),
            })
            .await
            .expect("restore checkpoint");
        assert_eq!(
            serde_json::to_value(restored.snapshot().await.expect("restored snapshot"))
                .expect("restored JSON"),
            acknowledged
        );
        restored.dispose().await.expect("dispose restored");
    }
    session.dispose().await.expect("dispose");
}
#[tokio::test]
async fn revision_hash_matches_ts_canonical_json() {
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    let result = session
        .apply(rimecut_headless::ProjectCommand {
            kind: rimecut_headless::ProjectCommandKind::ProjectUpdateMetadata,
            command_id: "hash-1".into(),
            expected_revision: 0,
            payload: serde_json::json!({ "title": "X" }),
        })
        .await
        .expect("apply");
    match result {
        rimecut_headless::ProjectCommandResult::Applied { next_revision, .. } => {
            assert_eq!(
                next_revision.hash,
                "a8646665f11e37ad8ec3d380edfe717ecee145ed1926c03d725ba7f228b9ce83"
            );
        }
        rimecut_headless::ProjectCommandResult::Failed(failure) => {
            panic!("unexpected failure: {:?}", failure);
        }
        rimecut_headless::ProjectCommandResult::Unchanged { .. } => {
            panic!("legacy command must retain applied or rejected status")
        }
    }
}

#[tokio::test]
async fn update_settings_matches_portable_contract() {
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document: document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");
    let result = session
        .apply(rimecut_headless::ProjectCommand {
            kind: rimecut_headless::ProjectCommandKind::ProjectUpdateSettings,
            command_id: "settings-1".into(),
            expected_revision: 0,
            payload: serde_json::json!({
                "frameRateNumerator": 60,
                "frameRateDenominator": 1,
                "width": 1280,
                "height": 720,
                "background": { "type": "color", "color": "#112233" }
            }),
        })
        .await
        .expect("apply");
    let rimecut_headless::ProjectCommandResult::Applied {
        document, patch, ..
    } = result
    else {
        panic!("settings must apply")
    };
    assert_eq!(document.timeline.frame_rate_numerator, 60);
    assert_eq!(
        document
            .render_settings
            .as_ref()
            .map(|settings| settings.width),
        Some(1280)
    );
    assert_eq!(patch.ops.len(), 2);
}

#[tokio::test]
async fn reorder_scenes_matches_portable_contract() {
    let mut seed = document();
    seed.scenes = vec![
        rimecut_headless::ProjectSceneRef {
            extra: Default::default(),
            scene_id: "a".into(),
            owner_feature_id: "timeline".into(),
            payload_schema_version: 1,
            payload_hash: "0".repeat(64),
            payload: serde_json::json!({ "id": "a", "order": 0 }),
        },
        rimecut_headless::ProjectSceneRef {
            extra: Default::default(),
            scene_id: "b".into(),
            owner_feature_id: "timeline".into(),
            payload_schema_version: 1,
            payload_hash: "0".repeat(64),
            payload: serde_json::json!({ "id": "b", "order": 1 }),
        },
    ];
    let session = InMemoryHeadlessEngine::default()
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let result = session
        .apply(rimecut_headless::ProjectCommand {
            kind: rimecut_headless::ProjectCommandKind::ProjectReorderScenes,
            command_id: "reorder-1".into(),
            expected_revision: 0,
            payload: serde_json::json!({ "sceneIds": ["b", "a"] }),
        })
        .await
        .expect("apply");
    let rimecut_headless::ProjectCommandResult::Applied {
        document, patch, ..
    } = result
    else {
        panic!("reorder must apply")
    };
    assert_eq!(document.scenes[0].scene_id, "b");
    assert_eq!(document.scenes[0].payload["order"], 0);
    assert_eq!(patch.ops.len(), 1);
}

#[tokio::test]
async fn upsert_scenes_matches_atomic_portable_contract() {
    let mut seed = document();
    seed.scenes = vec![
        rimecut_headless::ProjectSceneRef {
            extra: Default::default(),
            scene_id: "main".into(),
            owner_feature_id: "timeline".into(),
            payload_schema_version: 1,
            payload_hash: "0".repeat(64),
            payload: serde_json::json!({ "id": "main", "tracks": { "value": 1 } }),
        },
        rimecut_headless::ProjectSceneRef {
            extra: Default::default(),
            scene_id: "nested".into(),
            owner_feature_id: "timeline".into(),
            payload_schema_version: 1,
            payload_hash: "0".repeat(64),
            payload: serde_json::json!({ "id": "nested", "tracks": { "value": 1 } }),
        },
    ];
    let session = InMemoryHeadlessEngine::default()
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let result = session
        .apply(rimecut_headless::ProjectCommand {
            kind: rimecut_headless::ProjectCommandKind::ProjectCommitTimeline,
            command_id: "scenes-1".into(),
            expected_revision: 0,
            payload: serde_json::json!({
                "scenes": [
                    { "sceneId": "main", "ownerFeatureId": "timeline", "payloadSchemaVersion": 1, "payloadHash": "1".repeat(64), "scenePayload": { "id": "main", "tracks": { "value": 2 } } },
                    { "sceneId": "nested", "ownerFeatureId": "timeline", "payloadSchemaVersion": 1, "payloadHash": "2".repeat(64), "scenePayload": { "id": "nested", "tracks": { "value": 2 } } }
                ]
            }),
        })
        .await
        .expect("apply");
    let rimecut_headless::ProjectCommandResult::Applied {
        document, patch, ..
    } = result
    else {
        panic!("atomic scene update must apply")
    };
    assert_eq!(document.revision.counter, 1);
    assert_eq!(document.scenes[0].payload["tracks"]["value"], 2);
    assert_eq!(document.scenes[1].payload["tracks"]["value"], 2);
    assert_eq!(patch.ops.len(), 2);
}

#[tokio::test]
async fn set_current_scene_matches_portable_contract() {
    let mut seed = document();
    seed.scenes = vec![rimecut_headless::ProjectSceneRef {
        extra: Default::default(),
        scene_id: "scene-a".into(),
        owner_feature_id: "timeline".into(),
        payload_schema_version: 1,
        payload_hash: "0".repeat(64),
        payload: serde_json::json!({ "id": "scene-a" }),
    }];
    let session = InMemoryHeadlessEngine::default()
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let result = session
        .apply(rimecut_headless::ProjectCommand {
            kind: rimecut_headless::ProjectCommandKind::ProjectSetCurrentScene,
            command_id: "current-1".into(),
            expected_revision: 0,
            payload: serde_json::json!({ "sceneId": "scene-a" }),
        })
        .await
        .expect("apply");
    let rimecut_headless::ProjectCommandResult::Applied {
        document, patch, ..
    } = result
    else {
        panic!("current scene must apply")
    };
    assert_eq!(document.current_scene_id.as_deref(), Some("scene-a"));
    assert_eq!(patch.ops.len(), 1);
}

#[tokio::test]
async fn media_catalog_matches_portable_contract() {
    let session = InMemoryHeadlessEngine::default()
        .open_session(SessionOpenOptions {
            document: {
                let mut document = document();
                document.scenes = vec![rimecut_headless::ProjectSceneRef {
                    extra: Default::default(),
                    scene_id: "scene-1".into(),
                    owner_feature_id: "timeline".into(),
                    payload_schema_version: 1,
                    payload_hash: "0".repeat(64),
                    payload: serde_json::json!({ "elements": [{ "mediaId": "media-1" }] }),
                }];
                document
            },
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let imported = session
        .apply(rimecut_headless::ProjectCommand {
            kind: rimecut_headless::ProjectCommandKind::ProjectImportMedia,
            command_id: "media-import".into(),
            expected_revision: 0,
            payload: serde_json::json!({
                "mediaId": "media-1",
                "descriptorVersion": 1,
                "metadata": { "name": "clip.mp4", "type": "video", "size": 1024 }
            }),
        })
        .await
        .expect("import");
    let rimecut_headless::ProjectCommandResult::Applied {
        document, patch, ..
    } = imported
    else {
        panic!("media import must apply")
    };
    assert_eq!(document.media.len(), 1);
    assert_eq!(document.media[0].media_id, "media-1");
    assert_eq!(document.scenes.len(), 1);
    assert_eq!(patch.ops.len(), 1);

    let removed = session
        .apply(rimecut_headless::ProjectCommand {
            kind: rimecut_headless::ProjectCommandKind::ProjectRemoveMedia,
            command_id: "media-remove".into(),
            expected_revision: 1,
			payload: serde_json::json!({
				"mediaId": "media-1",
				"scenes": [{ "sceneId": "scene-1", "ownerFeatureId": "timeline", "payloadSchemaVersion": 1, "payloadHash": "1".repeat(64), "scenePayload": { "elements": [] } }]
			}),
        })
        .await
        .expect("remove");
    let rimecut_headless::ProjectCommandResult::Applied {
        document, patch, ..
    } = removed
    else {
        panic!("media remove must apply")
    };
    assert!(document.media.is_empty());
    assert_eq!(
        document.scenes[0].payload["elements"],
        serde_json::json!([])
    );
    assert_eq!(patch.ops.len(), 2);
}
