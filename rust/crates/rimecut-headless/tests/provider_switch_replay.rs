use parking_lot::Mutex;
use rimecut_headless::{
    HeadlessEngine, InMemoryEngineOptions, ProjectCommand, ProjectCommandKind,
    ProjectCommandResult, ProviderCatalog, ProviderDefinitionDescriptor, ProviderLease,
    SessionOpenOptions,
};
use std::sync::Arc;

struct Lease {
    descriptor: ProviderDefinitionDescriptor,
    fail_dispose: bool,
    events: Arc<Mutex<Vec<String>>>,
}
impl ProviderLease for Lease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }
    fn activate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn deactivate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn dispose<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push(self.descriptor.provider_id.clone());
            if self.fail_dispose {
                Err(rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                    "dispose failed",
                ))
            } else {
                Ok(())
            }
        })
    }
}

#[tokio::test]
async fn committed_dispose_failure_replays_cached_failed_result() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    for (id, fail) in [("org.test.old", true), ("org.test.next", false)] {
        let d = ProviderDefinitionDescriptor {
            provider_id: id.into(),
            capability: "compute.test.switch/v1".into(),
            capability_version: "v1".into(),
            priority: "fallback".into(),
            platforms: vec!["web".into()],
            compatibility: None,
        };
        let factory_d = d.clone();
        let e = events.clone();
        catalog
            .register(
                d,
                Arc::new(move |_| {
                    let d = factory_d.clone();
                    let e = e.clone();
                    Box::pin(async move {
                        Ok(Arc::new(Lease {
                            descriptor: d,
                            fail_dispose: fail,
                            events: e,
                        }) as Arc<dyn ProviderLease>)
                    })
                }),
            )
            .unwrap();
    }
    let mut doc = rimecut_headless::ProjectDocument {
        extra: Default::default(),
        project_id: "p".into(),
        schema_version: 2,
        revision: rimecut_headless::ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: rimecut_headless::ProjectMetadata {
            extra: Default::default(),
            title: "p".into(),
            created_at_ms: 0,
            updated_at_ms: 0,
            host: rimecut_headless::ProjectHost {
                extra: Default::default(),
                platform: "web".into(),
                app_version: "0.5.0".into(),
            },
        },
        providers: Default::default(),
        timeline: rimecut_headless::ProjectTimeline {
            extra: Default::default(),
            duration_us: 1,
            frame_rate_numerator: 30,
            frame_rate_denominator: 1,
            sample_rate: 48000,
            channels: 2,
        },
        render_settings: None,
        current_scene_id: None,
        media: vec![],
        scenes: vec![],
    };
    doc.providers.insert(
        "compute.test.switch/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: "org.test.old".into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: doc,
            user_providers: Default::default(),
        })
        .await
        .unwrap();
    let cmd = |id: &str, payload: serde_json::Value| ProjectCommand {
        command_id: id.into(),
        kind: ProjectCommandKind::ProjectSetProvider,
        expected_revision: 0,
        payload,
    };
    let payload = serde_json::json!({"capability":"compute.test.switch/v1","providerId":"org.test.next","capabilityVersion":"v1"});
    let first = session.apply(cmd("switch", payload.clone())).await.unwrap();
    let replay = session.apply(cmd("switch", payload)).await.unwrap();
    let (ProjectCommandResult::Failed(first), ProjectCommandResult::Failed(replay)) =
        (first, replay)
    else {
        panic!("expected cached failure")
    };
    assert_eq!(first.command_id, replay.command_id);
    assert_eq!(first.error.code, replay.error.code);
    assert_eq!(first.error.detail, replay.error.detail);
    assert_eq!(session.describe().revision.counter, 1);
    let rejected=session.apply(cmd("new",serde_json::json!({"capability":"compute.test.switch/v1","providerId":"org.test.old","capabilityVersion":"v1"}))).await.unwrap_err();
    assert_eq!(
        rejected.code,
        rimecut_headless::EngineErrorCode::SessionDisposed
    );
    assert!(events.lock().contains(&"org.test.next".to_string()));
}
