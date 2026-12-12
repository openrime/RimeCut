use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::{Notify, Semaphore};

use rimecut_headless::{
    ProviderCatalog, ProviderDefinitionDescriptor, ProviderLease, ProviderSetRequest,
};
fn minimal_document(project_id: &str) -> rimecut_headless::ProjectDocument {
    rimecut_headless::ProjectDocument {
        extra: Default::default(),
        project_id: project_id.into(),
        schema_version: 2,
        revision: rimecut_headless::ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: rimecut_headless::ProjectMetadata {
            extra: Default::default(),
            title: project_id.into(),
            created_at_ms: 0,
            updated_at_ms: 0,
            host: rimecut_headless::ProjectHost {
                extra: Default::default(),
                platform: "web".into(),
                app_version: "0.4.0".into(),
            },
        },
        providers: Default::default(),
        timeline: rimecut_headless::ProjectTimeline {
            extra: Default::default(),
            duration_us: 1,
            frame_rate_numerator: 30,
            frame_rate_denominator: 1,
            sample_rate: 48_000,
            channels: 2,
        },
        render_settings: None,
        current_scene_id: None,
        media: Vec::new(),
        scenes: Vec::new(),
    }
}

fn descriptor(capability: &str, provider_id: &str) -> ProviderDefinitionDescriptor {
    ProviderDefinitionDescriptor {
        provider_id: provider_id.into(),
        capability: capability.into(),
        capability_version: "v1".into(),
        priority: "fallback".into(),
        platforms: vec!["web".into()],
        compatibility: None,
    }
}

struct TestLease {
    descriptor: ProviderDefinitionDescriptor,
    events: Arc<Mutex<Vec<String>>>,
    fail_dispose: bool,
}

impl ProviderLease for TestLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }

    fn activate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("activate".into());
            Ok(())
        })
    }

    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("drain".into());
            Ok(())
        })
    }

    fn deactivate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("deactivate".into());
            Ok(())
        })
    }

    fn dispose<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push(self.descriptor.capability.clone());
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
async fn catalog_acquires_independent_session_leases() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let descriptor = descriptor("compute.test.session/v1", "org.rimecut.test");
    let events_for_factory = events.clone();
    catalog
        .register(
            descriptor.clone(),
            Arc::new(move |_| {
                let events = events_for_factory.clone();
                let descriptor = descriptor.clone();
                Box::pin(async move {
                    Ok(Arc::new(TestLease {
                        descriptor,
                        events,
                        fail_dispose: false,
                    }) as Arc<dyn ProviderLease>)
                })
            }),
        )
        .expect("register provider");

    let first = catalog
        .acquire(ProviderSetRequest {
            session_id: "session-1".into(),
            platform: "web".into(),
            capabilities: vec!["compute.test.session/v1".into()],
            preferred: Default::default(),
        })
        .await
        .expect("first lease");
    let second = catalog
        .acquire(ProviderSetRequest {
            session_id: "session-2".into(),
            platform: "web".into(),
            capabilities: vec!["compute.test.session/v1".into()],
            preferred: Default::default(),
        })
        .await
        .expect("second lease");

    assert!(!Arc::ptr_eq(
        first.leases().get("compute.test.session/v1").unwrap(),
        second.leases().get("compute.test.session/v1").unwrap(),
    ));
    first.dispose().await.expect("dispose first");
    assert!(second.leases().contains_key("compute.test.session/v1"));
}

#[tokio::test]
async fn catalog_disposes_previously_acquired_leases_when_a_later_factory_fails() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let first = descriptor("compute.test.first/v1", "org.rimecut.first");
    let first_for_factory = first.clone();
    let first_events = events.clone();
    catalog
        .register(
            first,
            Arc::new(move |_| {
                let descriptor = first_for_factory.clone();
                let events = first_events.clone();
                Box::pin(async move {
                    Ok(Arc::new(TestLease {
                        descriptor,
                        events,
                        fail_dispose: true,
                    }) as Arc<dyn ProviderLease>)
                })
            }),
        )
        .expect("register first provider");
    let second = descriptor("compute.test.second/v1", "org.rimecut.second");
    catalog
        .register(
            second,
            Arc::new(|_| {
                Box::pin(async {
                    Err(rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderInitFailed,
                        "factory failed",
                    ))
                })
            }),
        )
        .expect("register failing provider");

    let result = catalog
        .acquire(ProviderSetRequest {
            session_id: "partial-acquire".into(),
            platform: "web".into(),
            capabilities: vec![
                "compute.test.first/v1".into(),
                "compute.test.second/v1".into(),
            ],
            preferred: Default::default(),
        })
        .await;

    let error = match result {
        Ok(_) => panic!("cleanup failure must be returned"),
        Err(error) => error,
    };
    assert_eq!(
        error.code,
        rimecut_headless::EngineErrorCode::ProviderRuntimeError
    );
    assert_eq!(
        error.detail.get("cleanupFailure"),
        Some(&serde_json::Value::Bool(true))
    );
    assert_eq!(events.lock().as_slice(), ["compute.test.first/v1"]);
}

#[tokio::test]
async fn provider_set_dispose_is_in_capability_order() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let mut leases: std::collections::HashMap<String, Arc<dyn ProviderLease>> =
        std::collections::HashMap::new();
    for capability in ["compute.test.z/v1", "compute.test.a/v1"] {
        leases.insert(
            capability.into(),
            Arc::new(TestLease {
                descriptor: descriptor(capability, capability),
                events: events.clone(),
                fail_dispose: false,
            }),
        );
    }
    rimecut_headless::ProviderSetLease::from_leases(leases)
        .dispose()
        .await
        .expect("dispose leases");
    assert_eq!(
        events.lock().as_slice(),
        ["compute.test.a/v1", "compute.test.z/v1"]
    );
}

#[tokio::test]
async fn engine_open_session_acquires_and_disposes_provider_lease() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, ProjectDocument, SessionOpenOptions,
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let provider_descriptor = descriptor("compute.test.session/v1", "org.rimecut.test");
    let events_for_factory = events.clone();
    catalog
        .register(
            provider_descriptor.clone(),
            Arc::new(move |_| {
                let events = events_for_factory.clone();
                let descriptor = provider_descriptor.clone();
                Box::pin(async move {
                    Ok(Arc::new(TestLease {
                        descriptor,
                        events,
                        fail_dispose: false,
                    }) as Arc<dyn ProviderLease>)
                })
            }),
        )
        .expect("register provider");
    let document = ProjectDocument {
        extra: Default::default(),
        project_id: "provider-engine".into(),
        schema_version: 2,
        revision: rimecut_headless::ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: rimecut_headless::ProjectMetadata {
            extra: Default::default(),
            title: "provider-engine".into(),
            created_at_ms: 0,
            updated_at_ms: 0,
            host: rimecut_headless::ProjectHost {
                extra: Default::default(),
                platform: "web".into(),
                app_version: "0.4.0".into(),
            },
        },
        providers: [(
            "compute.test.session/v1".into(),
            rimecut_headless::ProviderSelection {
                extra: Default::default(),
                provider_id: "org.rimecut.test".into(),
                capability_version: "v1".into(),
                config: None,
            },
        )]
        .into_iter()
        .collect(),
        timeline: rimecut_headless::ProjectTimeline {
            extra: Default::default(),
            duration_us: 1,
            frame_rate_numerator: 30,
            frame_rate_denominator: 1,
            sample_rate: 48_000,
            channels: 2,
        },
        render_settings: None,
        media: Vec::new(),
        current_scene_id: None,
        scenes: Vec::new(),
    };
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    session.dispose().await.expect("dispose");
    assert_eq!(
        events.lock().as_slice(),
        ["activate", "deactivate", "compute.test.session/v1"]
    );
}

#[tokio::test]
async fn engine_activation_failure_does_not_publish_session() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, ProjectDocument, SessionOpenOptions,
    };
    let catalog = ProviderCatalog::new();
    let provider_descriptor = descriptor("compute.test.failure/v1", "org.rimecut.failure");
    let descriptor_for_factory = provider_descriptor.clone();
    catalog
        .register(
            provider_descriptor,
            Arc::new(move |_| {
                let descriptor = descriptor_for_factory.clone();
                Box::pin(async move {
                    Ok(Arc::new(FailingLease { descriptor }) as Arc<dyn ProviderLease>)
                })
            }),
        )
        .expect("register provider");
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    });
    let mut document = ProjectDocument {
        extra: Default::default(),
        project_id: "failure".into(),
        schema_version: 2,
        revision: rimecut_headless::ProjectRevision {
            counter: 0,
            hash: "0".repeat(64),
        },
        metadata: rimecut_headless::ProjectMetadata {
            extra: Default::default(),
            title: "failure".into(),
            created_at_ms: 0,
            updated_at_ms: 0,
            host: rimecut_headless::ProjectHost {
                extra: Default::default(),
                platform: "web".into(),
                app_version: "0.4.0".into(),
            },
        },
        providers: Default::default(),
        timeline: rimecut_headless::ProjectTimeline {
            extra: Default::default(),
            duration_us: 1,
            frame_rate_numerator: 30,
            frame_rate_denominator: 1,
            sample_rate: 48_000,
            channels: 2,
        },
        render_settings: None,
        current_scene_id: None,
        media: Vec::new(),
        scenes: Vec::new(),
    };
    document.providers.insert(
        "compute.test.failure/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: "org.rimecut.failure".into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let result = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await;
    assert!(result.is_err());
    assert!(engine.list_sessions().is_empty());
}

#[tokio::test]
async fn provider_switch_rejects_candidate_that_breaks_active_provider_set_compatibility() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, SelectProviderRequest, SessionOpenOptions,
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let codec = "runtime.test.switch-codec/v1";
    let gpu = "runtime.test.switch-gpu/v1";
    for (capability, provider_id, binding) in [
        (codec, "org.rimecut.web-codec", "web"),
        (codec, "org.rimecut.native-codec", "native"),
        (gpu, "org.rimecut.web-gpu", "web"),
    ] {
        let mut item = descriptor(capability, provider_id);
        item.compatibility = Some(serde_json::json!({"gpuBinding": binding}));
        let factory_descriptor = item.clone();
        let factory_events = events.clone();
        catalog
            .register(
                item,
                Arc::new(move |_| {
                    let descriptor = factory_descriptor.clone();
                    let events = factory_events.clone();
                    Box::pin(async move {
                        events
                            .lock()
                            .push(format!("acquire:{}", descriptor.provider_id));
                        Ok(Arc::new(SwitchLease { descriptor, events }) as Arc<dyn ProviderLease>)
                    })
                }),
            )
            .expect("register switch provider");
    }
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    });
    let mut document = minimal_document("incompatible-provider-switch");
    for (capability, provider_id) in [
        (codec, "org.rimecut.web-codec"),
        (gpu, "org.rimecut.web-gpu"),
    ] {
        document.providers.insert(
            capability.into(),
            rimecut_headless::ProviderSelection {
                extra: Default::default(),
                provider_id: provider_id.into(),
                capability_version: "v1".into(),
                config: None,
            },
        );
    }
    let session = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open compatible set");
    events.lock().clear();

    let result = session
        .select_provider(SelectProviderRequest {
            capability: codec.into(),
            selection: rimecut_headless::ProviderSelection {
                extra: Default::default(),
                provider_id: "org.rimecut.native-codec".into(),
                capability_version: "v1".into(),
                config: None,
            },
        })
        .await
        .expect("selection result");

    assert!(matches!(
        result,
        rimecut_headless::ProjectCommandResult::Failed(_)
    ));
    assert_eq!(session.describe().revision.counter, 0);
    assert_eq!(
        session.describe().providers[codec].provider_id,
        "org.rimecut.web-codec"
    );
    assert_eq!(
        events.lock().as_slice(),
        [
            "acquire:org.rimecut.native-codec",
            "dispose:org.rimecut.native-codec",
        ]
    );
    session.dispose().await.expect("dispose session");
}

#[tokio::test]
async fn engine_provider_switch_commits_after_lifecycle_transition() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, SelectProviderRequest, SessionOpenOptions,
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    for next_provider in ["org.rimecut.old", "org.rimecut.next"] {
        let item = descriptor("compute.test.switch/v1", next_provider);
        let descriptor_for_factory = item.clone();
        let events_for_factory = events.clone();
        catalog
            .register(
                item,
                Arc::new(move |_| {
                    let descriptor = descriptor_for_factory.clone();
                    let events = events_for_factory.clone();
                    Box::pin(async move {
                        events
                            .lock()
                            .push(format!("acquire:{}", descriptor.provider_id));
                        Ok(Arc::new(SwitchLease { descriptor, events }) as Arc<dyn ProviderLease>)
                    })
                }),
            )
            .expect("register switch provider");
    }
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    });
    let mut document = minimal_document("switch");
    document.providers.insert(
        "compute.test.switch/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: "org.rimecut.old".into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let session = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    events.lock().clear();
    let observed_events = events.clone();
    let observed_session = session.clone();
    let _subscription = session.subscribe(Arc::new(move |event| {
        let name = match event {
            rimecut_headless::SessionEvent::ProjectPatched { .. } => "event:project-patched",
            rimecut_headless::SessionEvent::ProviderChanged { .. } => "event:provider-changed",
            _ => return,
        };
        let descriptor = observed_session.describe();
        assert_eq!(
            descriptor.revision.counter, 1,
            "callback observes committed revision"
        );
        assert_eq!(
            descriptor.providers["compute.test.switch/v1"].provider_id,
            "org.rimecut.next"
        );
        assert!(
            !observed_events
                .lock()
                .contains(&"dispose:org.rimecut.old".to_string()),
            "old lease is not disposed during callback"
        );
        observed_events.lock().push(name.into());
    }));
    let result = session
        .select_provider(SelectProviderRequest {
            capability: "compute.test.switch/v1".into(),
            selection: rimecut_headless::ProviderSelection {
                extra: Default::default(),
                provider_id: "org.rimecut.next".into(),
                capability_version: "v1".into(),
                config: None,
            },
        })
        .await
        .expect("switch");
    assert!(matches!(
        result,
        rimecut_headless::ProjectCommandResult::Applied { .. }
    ));
    assert_eq!(session.describe().revision.counter, 1);
    assert_eq!(
        events.lock().as_slice(),
        [
            "acquire:org.rimecut.next",
            "drain:org.rimecut.old",
            "deactivate:org.rimecut.old",
            "activate:org.rimecut.next",
            "event:project-patched",
            "event:provider-changed",
            "dispose:org.rimecut.old",
        ]
    );
}

struct GatedSessionRenderDriver {
    events: Arc<Mutex<Vec<String>>>,
    render_entered: Semaphore,
    render_release: Semaphore,
}

impl GatedSessionRenderDriver {
    fn new(events: Arc<Mutex<Vec<String>>>) -> Self {
        Self {
            events,
            render_entered: Semaphore::new(0),
            render_release: Semaphore::new(0),
        }
    }
}

impl rimecut_headless::SessionRenderDriver for GatedSessionRenderDriver {
    fn render<'a>(
        &'a self,
        _document: &'a rimecut_headless::ProjectDocument,
        _request: &'a rimecut_headless::SessionRenderRequest,
    ) -> rimecut_headless::BoxedFuture<'a, Vec<rimecut_headless::FrameResult>> {
        Box::pin(async move {
            self.events.lock().push("render-entered".into());
            self.render_entered.add_permits(1);
            self.render_release
                .acquire()
                .await
                .expect("render release semaphore")
                .forget();
            self.events.lock().push("render-exited".into());
            Ok(vec![rimecut_headless::FrameResult {
                handle: rimecut_headless::OpaqueFrameHandle {
                    frame_id: "gated-render-frame".into(),
                    owner_provider_id: "org.rimecut.render-old".into(),
                    handle_kind: "test".into(),
                    handle_version: 1,
                    width: 1,
                    height: 1,
                    pts_us: 0,
                    sample_index: 0,
                    lifetime_token: "gated-render-frame".into(),
                    compatible_capabilities: Vec::new(),
                    gpu_interop: "test".into(),
                },
                capability: "compute.test.render-switch/v1".into(),
                provider_id: "org.rimecut.render-old".into(),
                diagnostics: None,
            }])
        })
    }

    fn release_frame<'a>(
        &'a self,
        _session_id: &'a str,
        _frame_id: &'a str,
    ) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }

    fn dispose_session<'a>(
        &'a self,
        _session_id: &'a str,
    ) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn provider_switch_waits_for_a_real_session_render_to_finish() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, ProjectCommandResult, SelectProviderRequest,
        SessionOpenOptions, SessionRenderRequest,
    };

    let events = Arc::new(Mutex::new(Vec::new()));
    let render_driver = Arc::new(GatedSessionRenderDriver::new(events.clone()));
    let catalog = ProviderCatalog::new();
    for provider_id in ["org.rimecut.render-old", "org.rimecut.render-next"] {
        let item = descriptor("compute.test.render-switch/v1", provider_id);
        let descriptor_for_factory = item.clone();
        let events_for_factory = events.clone();
        catalog
            .register(
                item,
                Arc::new(move |_| {
                    let descriptor = descriptor_for_factory.clone();
                    let events = events_for_factory.clone();
                    Box::pin(async move {
                        Ok(Arc::new(SwitchLease { descriptor, events }) as Arc<dyn ProviderLease>)
                    })
                }),
            )
            .expect("register render switch provider");
    }

    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        render_driver: Some(render_driver.clone()),
        ..Default::default()
    });
    let mut document = minimal_document("render-provider-switch");
    document.providers.insert(
        "compute.test.render-switch/v1".into(),
        rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: "org.rimecut.render-old".into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let session = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let session_id = session.describe().session_id;
    session
        .attach_surface(rimecut_headless::RenderSurfaceDescriptor {
            surface_id: "preview".into(),
            kind: "headless".into(),
            width: 1,
            height: 1,
            version: 1,
        })
        .await
        .expect("attach surface");

    let render = tokio::spawn({
        let session = session.clone();
        let request = SessionRenderRequest {
            session_id: session_id.clone(),
            surface_id: "preview".into(),
            scene_id: None,
            time_us: 0,
            width: 1,
            height: 1,
            render_payload: None,
            scale: None,
            sources: Vec::new(),
            cancelled: false,
        };
        async move { session.render(request).await }
    });
    render_driver
        .render_entered
        .acquire()
        .await
        .expect("render started")
        .forget();

    // Starting the switch while the driver is held must not drain or activate
    // anything. Releasing the driver lets the shared apply lock make progress.
    let switch_started = Arc::new(Notify::new());
    let switch = tokio::spawn({
        let session = session.clone();
        let switch_started = switch_started.clone();
        async move {
            switch_started.notify_one();
            session
                .select_provider(SelectProviderRequest {
                    capability: "compute.test.render-switch/v1".into(),
                    selection: rimecut_headless::ProviderSelection {
                        extra: Default::default(),
                        provider_id: "org.rimecut.render-next".into(),
                        capability_version: "v1".into(),
                        config: None,
                    },
                })
                .await
        }
    });
    switch_started.notified().await;
    let before_release = events.lock().clone();
    assert!(
        !before_release.iter().any(|event| {
            event == "drain:org.rimecut.render-old" || event == "activate:org.rimecut.render-next"
        }),
        "switch must remain blocked behind the gated render"
    );
    render_driver.render_release.add_permits(1);

    assert!(render.await.expect("render join").is_ok());
    let result = switch.await.expect("switch join").expect("switch result");
    assert!(matches!(result, ProjectCommandResult::Applied { .. }));
    let recorded = events.lock().clone();
    let render_exit = recorded
        .iter()
        .position(|event| event == "render-exited")
        .expect("render completion");
    let drain = recorded
        .iter()
        .position(|event| event == "drain:org.rimecut.render-old")
        .expect("old provider drain");
    let activate = recorded
        .iter()
        .position(|event| event == "activate:org.rimecut.render-next")
        .expect("new provider activation");
    assert!(
        render_exit < drain,
        "switch must not drain an active render"
    );
    assert!(drain < activate);
    session.dispose().await.expect("dispose");
}

struct SwitchLease {
    descriptor: ProviderDefinitionDescriptor,
    events: Arc<Mutex<Vec<String>>>,
}
impl ProviderLease for SwitchLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }
    fn activate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("activate:{}", self.descriptor.provider_id));
            Ok(())
        })
    }
    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("drain:{}", self.descriptor.provider_id));
            Ok(())
        })
    }
    fn deactivate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("deactivate:{}", self.descriptor.provider_id));
            Ok(())
        })
    }
    fn dispose<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("dispose:{}", self.descriptor.provider_id));
            Ok(())
        })
    }
}

struct RecoveryLease {
    descriptor: ProviderDefinitionDescriptor,
    events: Arc<Mutex<Vec<String>>>,
    activations: std::sync::atomic::AtomicUsize,
    fail_recovery: bool,
}
impl ProviderLease for RecoveryLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }
    fn activate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("activate:{}", self.descriptor.provider_id));
            let count = self
                .activations
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.descriptor.provider_id.ends_with("next") || (self.fail_recovery && count > 0) {
                return Err(rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ProviderInitFailed,
                    "activation failed",
                ));
            }
            Ok(())
        })
    }
    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn deactivate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn dispose<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("dispose:{}", self.descriptor.provider_id));
            if self.descriptor.provider_id.ends_with("next") {
                return Err(rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                    "candidate cleanup failed",
                ));
            }
            Ok(())
        })
    }
}

#[tokio::test]
async fn failed_candidate_cleanup_still_restores_old_and_failed_recovery_releases_session() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, SelectProviderRequest, SessionLifecycleState,
        SessionOpenOptions,
    };
    for fail_recovery in [false, true] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let catalog = ProviderCatalog::new();
        for id in ["org.test.old", "org.test.next"] {
            let item = descriptor("compute.test.switch/v1", id);
            let lease_descriptor = item.clone();
            let events = events.clone();
            catalog
                .register(
                    item,
                    Arc::new(move |_| {
                        let lease = RecoveryLease {
                            descriptor: lease_descriptor.clone(),
                            events: events.clone(),
                            activations: std::sync::atomic::AtomicUsize::new(0),
                            fail_recovery,
                        };
                        Box::pin(async move { Ok(Arc::new(lease) as Arc<dyn ProviderLease>) })
                    }),
                )
                .unwrap();
        }
        let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
            provider_catalog: Some(Arc::new(catalog)),
            ..Default::default()
        });
        let mut document = minimal_document("failed-switch");
        let selection = |id: &str| rimecut_headless::ProviderSelection {
            provider_id: id.into(),
            capability_version: "v1".into(),
            config: None,
            extra: Default::default(),
        };
        document
            .providers
            .insert("compute.test.switch/v1".into(), selection("org.test.old"));
        let session = engine
            .open_session(SessionOpenOptions {
                document,
                user_providers: Default::default(),
            })
            .await
            .unwrap();
        events.lock().clear();
        let result = session
            .select_provider(SelectProviderRequest {
                capability: "compute.test.switch/v1".into(),
                selection: selection("org.test.next"),
            })
            .await
            .unwrap();
        let rimecut_headless::ProjectCommandResult::Failed(failure) = result else {
            panic!("expected failed switch")
        };
        assert_eq!(
            failure
                .error
                .detail
                .get("cleanupError")
                .and_then(serde_json::Value::as_str),
            Some("candidate cleanup failed")
        );
        assert_eq!(
            failure
                .error
                .detail
                .get("recoveryFailed")
                .and_then(serde_json::Value::as_bool),
            fail_recovery.then_some(true)
        );
        assert_eq!(session.describe().revision.counter, 0);
        assert!(
            events.lock().contains(&"activate:org.test.old".to_string()),
            "cleanup failure must not skip recovery"
        );
        if fail_recovery {
            assert_eq!(
                failure
                    .error
                    .detail
                    .get("recoveryError")
                    .and_then(serde_json::Value::as_str),
                Some("activation failed")
            );
            assert_eq!(session.describe().state, SessionLifecycleState::Disposed);
            assert!(
                events.lock().contains(&"dispose:org.test.old".to_string()),
                "fatal recovery must release old lease"
            );
            let rejected = session
                .select_provider(SelectProviderRequest {
                    capability: "compute.test.switch/v1".into(),
                    selection: selection("org.test.old"),
                })
                .await
                .unwrap_err();
            assert_eq!(
                rejected.code,
                rimecut_headless::EngineErrorCode::SessionDisposed
            );
        } else {
            assert_eq!(session.describe().state, SessionLifecycleState::Ready);
        }
        session.dispose().await.unwrap();
        assert_eq!(
            events
                .lock()
                .iter()
                .filter(|event| event.as_str() == "dispose:org.test.old")
                .count(),
            1
        );
    }
}

struct FailingLease {
    descriptor: ProviderDefinitionDescriptor,
}
impl ProviderLease for FailingLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }
    fn activate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async {
            Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::ProviderInitFailed,
                "activation failed",
            ))
        })
    }
    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn deactivate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn dispose<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn in_process_readback_catalog_owns_a_real_session_lease() {
    use rimecut_headless::{
        create_in_process_readback_provider_catalog, EngineErrorCode,
        IN_PROCESS_READBACK_PROVIDER_ID, READBACK_CAPABILITY_ID,
    };
    let catalog =
        create_in_process_readback_provider_catalog(1024 * 1024).expect("catalog registration");
    assert!(catalog.has(READBACK_CAPABILITY_ID));
    let acquired = catalog
        .acquire(ProviderSetRequest {
            session_id: "readback-session".into(),
            platform: "web".into(),
            capabilities: vec![READBACK_CAPABILITY_ID.into()],
            preferred: [(
                READBACK_CAPABILITY_ID.into(),
                IN_PROCESS_READBACK_PROVIDER_ID.into(),
            )]
            .into_iter()
            .collect(),
        })
        .await
        .expect("acquire readback provider");
    let lease = acquired
        .leases()
        .get(READBACK_CAPABILITY_ID)
        .expect("readback lease");
    assert_eq!(
        lease.descriptor().provider_id,
        IN_PROCESS_READBACK_PROVIDER_ID
    );
    lease.activate().await.expect("activate readback provider");
    lease
        .deactivate()
        .await
        .expect("deactivate readback provider");
    lease.dispose().await.expect("dispose readback provider");
    let error = lease
        .activate()
        .await
        .expect_err("disposed provider must not reactivate");
    assert_eq!(error.code, EngineErrorCode::ProviderDisposed);
}

#[tokio::test]
async fn catalog_rejects_a_missing_preferred_provider() {
    let catalog = rimecut_headless::create_in_process_readback_provider_catalog(1024 * 1024)
        .expect("catalog registration");
    let result = catalog
        .acquire(ProviderSetRequest {
            session_id: "missing-readback".into(),
            platform: "web".into(),
            capabilities: vec![rimecut_headless::READBACK_CAPABILITY_ID.into()],
            preferred: [(
                rimecut_headless::READBACK_CAPABILITY_ID.into(),
                "org.rimecut.missing-readback".into(),
            )]
            .into_iter()
            .collect(),
        })
        .await;
    let error = match result {
        Ok(_) => panic!("missing preferred provider must not silently fall back"),
        Err(error) => error,
    };
    assert_eq!(
        error.code,
        rimecut_headless::EngineErrorCode::ProviderUnavailable
    );
}

fn register_event_provider(
    catalog: &ProviderCatalog,
    capability: &str,
    provider_id: &str,
    fail_activation: bool,
    events: Arc<Mutex<Vec<String>>>,
) {
    let item = descriptor(capability, provider_id);
    catalog
        .register(
            item.clone(),
            Arc::new(move |_| {
                let item = item.clone();
                let events = events.clone();
                Box::pin(async move {
                    events.lock().push(format!("acquire:{}", item.provider_id));
                    Ok(Arc::new(EventLease {
                        descriptor: item,
                        events,
                        fail_activation,
                    }) as Arc<dyn ProviderLease>)
                })
            }),
        )
        .expect("register event provider");
}

struct EventLease {
    descriptor: ProviderDefinitionDescriptor,
    events: Arc<Mutex<Vec<String>>>,
    fail_activation: bool,
}

impl ProviderLease for EventLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }

    fn activate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("activate:{}", self.descriptor.provider_id));
            if self.fail_activation {
                return Err(rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ProviderInitFailed,
                    "activation failed",
                ));
            }
            Ok(())
        })
    }

    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("drain:{}", self.descriptor.provider_id));
            Ok(())
        })
    }

    fn deactivate<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("deactivate:{}", self.descriptor.provider_id));
            Ok(())
        })
    }

    fn dispose<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events
                .lock()
                .push(format!("dispose:{}", self.descriptor.provider_id));
            Ok(())
        })
    }
}

fn count_events(events: &[String], expected: &str) -> usize {
    events
        .iter()
        .filter(|event| event.as_str() == expected)
        .count()
}

#[tokio::test]
async fn engine_zero_plugin_session_acquires_public_baseline_and_reports_actual_providers() {
    use rimecut_headless::{HeadlessEngine, InMemoryEngineOptions, SessionOpenOptions};
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let codec_capability = "runtime.media.codec/v1";
    let gpu_capability = "runtime.gpu.device/v1";
    let codec_provider = "org.rimecut.web-codec";
    let gpu_provider = "org.rimecut.web-gpu";
    for (capability, provider_id) in [
        (codec_capability, codec_provider),
        (gpu_capability, gpu_provider),
    ] {
        register_event_provider(&catalog, capability, provider_id, false, events.clone());
    }
    let public_fallback = [
        (codec_capability.to_string(), codec_provider.to_string()),
        (gpu_capability.to_string(), gpu_provider.to_string()),
    ]
    .into_iter()
    .collect();
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        public_fallback,
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: minimal_document("zero-plugin-public"),
            user_providers: Default::default(),
        })
        .await
        .expect("open zero-plugin session");

    let providers = session.describe().providers;
    assert_eq!(providers[codec_capability].provider_id, codec_provider);
    assert_eq!(providers[gpu_capability].provider_id, gpu_provider);
    let snapshot = session.snapshot().await.expect("snapshot");
    assert!(
        snapshot.providers.is_empty(),
        "the zero-plugin document authored no provider pins; baseline defaults stay runtime-only"
    );
    let resolution = session
        .describe()
        .provider_resolution
        .expect("baseline acquisition reports resolution");
    assert_eq!(
        resolution.kind,
        rimecut_headless::ProviderResolutionKind::Resolved
    );
    assert_eq!(resolution.providers[codec_capability], codec_provider);
    {
        let recorded = events.lock();
        for provider in [codec_provider, gpu_provider] {
            assert_eq!(
                count_events(&recorded, &format!("acquire:{provider}")),
                1,
                "acquire exactly once: {provider}"
            );
            assert_eq!(
                count_events(&recorded, &format!("activate:{provider}")),
                1,
                "activate exactly once: {provider}"
            );
        }
    }

    session.dispose().await.expect("dispose");
    let events = events.lock().clone();
    for provider in [codec_provider, gpu_provider] {
        assert_eq!(
            count_events(&events, &format!("deactivate:{provider}")),
            1,
            "deactivate exactly once: {provider}"
        );
        assert_eq!(
            count_events(&events, &format!("dispose:{provider}")),
            1,
            "dispose exactly once: {provider}"
        );
    }
}

#[tokio::test]
async fn engine_user_providers_are_acquired_for_a_zero_plugin_document() {
    use rimecut_headless::{HeadlessEngine, InMemoryEngineOptions, SessionOpenOptions};
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let capability = "compute.test.user-default/v1";
    let provider_id = "org.rimecut.user-default";
    register_event_provider(&catalog, capability, provider_id, false, events.clone());
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: minimal_document("zero-plugin-user-default"),
            user_providers: [(
                capability.to_string(),
                rimecut_headless::ProviderSelection {
                    extra: Default::default(),
                    provider_id: provider_id.into(),
                    capability_version: "v1".into(),
                    config: None,
                },
            )]
            .into_iter()
            .collect(),
        })
        .await
        .expect("open with user default");

    assert_eq!(
        session.describe().providers[capability].provider_id,
        provider_id
    );
    assert_eq!(
        events.lock().as_slice(),
        [
            format!("acquire:{provider_id}"),
            format!("activate:{provider_id}"),
        ]
    );
    session.dispose().await.expect("dispose");
    let events = events.lock().clone();
    assert_eq!(count_events(&events, &format!("dispose:{provider_id}")), 1);
}

#[tokio::test]
async fn engine_zero_plugin_public_fallback_diagnoses_a_missing_provider() {
    use rimecut_headless::{
        EngineErrorCode, HeadlessEngine, InMemoryEngineOptions, SessionOpenOptions,
    };
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(ProviderCatalog::new())),
        public_fallback: [(
            "runtime.media.codec/v1".to_string(),
            "org.rimecut.missing-codec".to_string(),
        )]
        .into_iter()
        .collect(),
        ..Default::default()
    });
    let error = engine
        .open_session(SessionOpenOptions {
            document: minimal_document("missing-public-fallback"),
            user_providers: Default::default(),
        })
        .await
        .err()
        .expect("missing public provider must fail diagnostics");
    assert_eq!(error.code, EngineErrorCode::ProviderUnavailable);
    assert!(engine.list_sessions().is_empty());
}

#[tokio::test]
async fn engine_activation_failure_uses_complete_public_fallback_and_reports_actual_providers() {
    use rimecut_headless::{HeadlessEngine, InMemoryEngineOptions, SessionOpenOptions};
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let first_capability = "compute.test.fallback-first/v1";
    let second_capability = "compute.test.fallback-second/v1";
    let first_primary = "org.rimecut.fallback-primary-first";
    let second_primary = "org.rimecut.fallback-primary-second";
    let first_fallback = "org.rimecut.fallback-public-first";
    let second_fallback = "org.rimecut.fallback-public-second";
    register_event_provider(
        &catalog,
        first_capability,
        first_primary,
        true,
        events.clone(),
    );
    register_event_provider(
        &catalog,
        second_capability,
        second_primary,
        false,
        events.clone(),
    );
    register_event_provider(
        &catalog,
        first_capability,
        first_fallback,
        false,
        events.clone(),
    );
    register_event_provider(
        &catalog,
        second_capability,
        second_fallback,
        false,
        events.clone(),
    );
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        public_fallback: [
            (first_capability.to_string(), first_fallback.to_string()),
            (second_capability.to_string(), second_fallback.to_string()),
        ]
        .into_iter()
        .collect(),
        ..Default::default()
    });
    let mut document = minimal_document("activation-fallback");
    document.providers.insert(
        first_capability.into(),
        rimecut_headless::ProviderSelection {
            extra: [("retained".to_string(), serde_json::json!("first"))]
                .into_iter()
                .collect(),
            provider_id: first_primary.into(),
            capability_version: "v1".into(),
            config: Some(serde_json::json!({ "mode": "preferred" })),
        },
    );
    document.providers.insert(
        second_capability.into(),
        rimecut_headless::ProviderSelection {
            extra: [("retained".to_string(), serde_json::json!("second"))]
                .into_iter()
                .collect(),
            provider_id: second_primary.into(),
            capability_version: "v1".into(),
            config: None,
        },
    );
    let session = engine
        .open_session(SessionOpenOptions {
            document,
            user_providers: Default::default(),
        })
        .await
        .expect("open with activation fallback");

    let providers = session.describe().providers;
    assert_eq!(providers[first_capability].provider_id, first_fallback);
    assert_eq!(providers[second_capability].provider_id, second_fallback);
    assert_eq!(
        providers[first_capability].config, None,
        "fallback descriptor does not borrow the authored configuration"
    );
    assert!(
        providers[first_capability].extra.is_empty(),
        "fallback descriptor carries only the live identity"
    );
    let resolution = session
        .describe()
        .provider_resolution
        .expect("catalog resolution is reported");
    assert_eq!(
        resolution.kind,
        rimecut_headless::ProviderResolutionKind::Fallback
    );
    assert_eq!(
        resolution.reason,
        Some(rimecut_headless::ProviderResolutionReason::ActivationFailed)
    );
    assert_eq!(
        resolution.providers[first_capability], first_fallback,
        "resolution names the actual lease"
    );
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(
        snapshot.providers[first_capability].provider_id, first_primary,
        "fallback must not overwrite the authored pin"
    );
    assert_eq!(
        snapshot.providers[second_capability].provider_id, second_primary,
        "fallback must not overwrite the authored pin"
    );
    assert_eq!(
        snapshot.providers[first_capability].config,
        Some(serde_json::json!({ "mode": "preferred" }))
    );
    assert_eq!(
        snapshot.providers[first_capability].extra.get("retained"),
        Some(&serde_json::json!("first"))
    );
    {
        let recorded = events.lock();
        for provider in [
            first_primary,
            second_primary,
            first_fallback,
            second_fallback,
        ] {
            assert_eq!(
                count_events(&recorded, &format!("acquire:{provider}")),
                1,
                "acquire exactly once: {provider}"
            );
        }
        assert_eq!(
            count_events(&recorded, &format!("dispose:{first_primary}")),
            1
        );
        assert_eq!(
            count_events(&recorded, &format!("dispose:{second_primary}")),
            1
        );
        assert_eq!(
            count_events(&recorded, &format!("activate:{first_fallback}")),
            1
        );
        assert_eq!(
            count_events(&recorded, &format!("activate:{second_fallback}")),
            1
        );
    }
    let select = |capability: &str, provider_id: &str| rimecut_headless::SelectProviderRequest {
        capability: capability.into(),
        selection: rimecut_headless::ProviderSelection {
            provider_id: provider_id.into(),
            capability_version: "v1".into(),
            config: None,
            extra: Default::default(),
        },
    };
    assert!(matches!(
        session
            .select_provider(select(first_capability, first_fallback))
            .await
            .expect("select first fallback explicitly"),
        rimecut_headless::ProjectCommandResult::Applied { .. }
    ));
    assert_eq!(
        session
            .describe()
            .provider_resolution
            .expect("resolution")
            .kind,
        rimecut_headless::ProviderResolutionKind::Fallback,
        "the second capability still runs the startup fallback lease"
    );
    assert!(matches!(
        session
            .select_provider(select(second_capability, second_fallback))
            .await
            .expect("select second fallback explicitly"),
        rimecut_headless::ProjectCommandResult::Applied { .. }
    ));
    let resolved = session.describe().provider_resolution.expect("resolution");
    assert_eq!(
        resolved.kind,
        rimecut_headless::ProviderResolutionKind::Resolved
    );
    assert_eq!(resolved.reason, None);
    session.dispose().await.expect("dispose");
    let recorded = events.lock().clone();
    for provider in [first_fallback, second_fallback] {
        assert_eq!(
            count_events(&recorded, &format!("deactivate:{provider}")),
            1,
            "deactivate fallback exactly once: {provider}"
        );
        assert_eq!(
            count_events(&recorded, &format!("dispose:{provider}")),
            1,
            "dispose fallback exactly once: {provider}"
        );
    }
}

#[tokio::test]
async fn engine_zero_plugin_session_without_public_fallback_keeps_empty_baseline() {
    use rimecut_headless::{HeadlessEngine, InMemoryEngineOptions, SessionOpenOptions};
    let events = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    register_event_provider(
        &catalog,
        "compute.test.unused/v1",
        "org.rimecut.unused",
        false,
        events.clone(),
    );
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: minimal_document("zero-plugin-empty"),
            user_providers: Default::default(),
        })
        .await
        .expect("open without public fallback");
    assert!(session.describe().providers.is_empty());
    assert!(
        session.describe().provider_resolution.is_none(),
        "no provider set was acquired, so resolution is omitted"
    );
    assert!(events.lock().is_empty());
    session.dispose().await.expect("dispose");
    assert!(events.lock().is_empty());
}

const EXPORT_DRIVER_PROVIDER_ID: &str = "org.rimecut.test-export-driver";

fn export_document() -> rimecut_headless::ProjectDocument {
    serde_json::from_value(serde_json::json!({
        "projectId": "export-lifecycle",
        "schemaVersion": 2,
        "revision": { "counter": 0, "hash": "0".repeat(64) },
        "metadata": {
            "title": "export-lifecycle",
            "createdAtMs": 0,
            "updatedAtMs": 0,
            "host": { "platform": "web", "appVersion": "0.4.0" }
        },
        "providers": {
            "runtime.media.codec/v1": {
                "providerId": EXPORT_DRIVER_PROVIDER_ID,
                "capabilityVersion": "v1"
            }
        },
        "timeline": {
            "durationMicroseconds": 1_000_000,
            "frameRateNumerator": 10,
            "frameRateDenominator": 1,
            "sampleRate": 48_000,
            "channels": 2
        },
        "scenes": [{
            "sceneId": "scene-1",
            "ownerFeatureId": "rimecut.timeline",
            "payloadSchemaVersion": 1,
            "payloadHash": "0".repeat(64),
            "payload": {
                "id": "scene-1",
                "name": "Main",
                "isMain": true,
                "order": 0,
                "tracks": {
                    "overlay": [],
                    "main": { "id": "track-1", "type": "video", "elements": [] },
                    "audio": []
                },
                "bookmarks": [],
                "createdAt": "2026-10-13T00:00:00Z",
                "updatedAt": "2026-10-13T00:00:00Z"
            }
        }],
        "currentSceneId": "scene-1"
    }))
    .expect("export document")
}

fn export_request(session_id: &str, job_id: &str) -> rimecut_headless::ExportJobRequest {
    rimecut_headless::ExportJobRequest {
        session_id: session_id.into(),
        job_id: job_id.into(),
        scene_id: "scene-1".into(),
        destination: rimecut_headless::MediaSourceDescriptor {
            media_id: format!("out-{job_id}"),
            kind: rimecut_headless::MediaSourceKind::NativePath,
            locator: "out.mp4".into(),
            mime_type: None,
            telemetry: None,
        },
        start_us: 0,
        end_us: 200_000,
        document_revision: None,
        provider_set_id: None,
        encoder_config: None,
    }
}

struct TrackingExportDriver {
    events: Arc<Mutex<Vec<String>>>,
    initialized: AtomicBool,
    cancel_requested: AtomicBool,
    gated: bool,
    drive_entered: Semaphore,
    drive_release: Semaphore,
}

impl TrackingExportDriver {
    fn new(events: Arc<Mutex<Vec<String>>>, gated: bool) -> Self {
        Self {
            events,
            initialized: AtomicBool::new(false),
            cancel_requested: AtomicBool::new(false),
            gated,
            drive_entered: Semaphore::new(0),
            drive_release: Semaphore::new(0),
        }
    }
}

impl rimecut_headless::AsyncExportJobDriver for TrackingExportDriver {
    fn provider_id(&self) -> &str {
        EXPORT_DRIVER_PROVIDER_ID
    }

    fn initialize<'a>(
        &'a self,
        _document_snapshot: &'a serde_json::Value,
    ) -> rimecut_headless::BoxedFuture<'a, rimecut_headless::ExportStepResult> {
        Box::pin(async move {
            self.initialized.store(true, Ordering::SeqCst);
            self.events.lock().push("driver-initialize".into());
            Ok(rimecut_headless::ExportStepResult::bytes(0))
        })
    }

    fn drive<'a>(
        &'a self,
        _step: rimecut_headless::ExportStep,
        _document_snapshot: &'a serde_json::Value,
    ) -> rimecut_headless::BoxedFuture<'a, rimecut_headless::ExportStepResult> {
        Box::pin(async move {
            self.events.lock().push("driver-drive".into());
            if self.gated {
                self.drive_entered.add_permits(1);
                self.drive_release
                    .acquire()
                    .await
                    .expect("drive release semaphore")
                    .forget();
            }
            Ok(rimecut_headless::ExportStepResult::bytes(1))
        })
    }

    fn finalize<'a>(
        &'a self,
        _document_snapshot: &'a serde_json::Value,
    ) -> rimecut_headless::BoxedFuture<'a, rimecut_headless::ExportStepResult> {
        Box::pin(async move {
            self.events.lock().push("driver-finalize".into());
            Ok(rimecut_headless::ExportStepResult::bytes(1))
        })
    }

    fn request_cancel(&self) {
        self.cancel_requested.store(true, Ordering::SeqCst);
        self.events.lock().push("driver-cancel-request".into());
    }

    fn drain<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.events.lock().push("driver-drain".into());
            Ok(())
        })
    }
}

fn export_engine(
    events: Arc<Mutex<Vec<String>>>,
    driver: Arc<TrackingExportDriver>,
) -> rimecut_headless::InMemoryHeadlessEngine {
    use rimecut_headless::{AsyncExportJobDriver, InMemoryEngineOptions};
    let catalog = ProviderCatalog::new();
    register_event_provider(
        &catalog,
        "runtime.media.codec/v1",
        EXPORT_DRIVER_PROVIDER_ID,
        false,
        events,
    );
    rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        export_driver_factory:
            Some(
                Arc::new(
                    move |_,
                          _,
                          _|
                          -> Result<
                        Arc<dyn AsyncExportJobDriver>,
                        rimecut_headless::EngineError,
                    > { Ok(driver.clone() as Arc<dyn AsyncExportJobDriver>) },
                ),
            ),
        ..Default::default()
    })
}

async fn wait_until(mut predicate: impl FnMut() -> bool) {
    for _ in 0..10_000 {
        if predicate() {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("condition was not reached");
}

fn provider_event_index(events: &[String], event: &str) -> Option<usize> {
    events.iter().position(|recorded| recorded == event)
}

#[tokio::test]
async fn session_dispose_cancels_a_queued_export_before_releasing_providers() {
    use rimecut_headless::{
        ExportJobStatus, ExportResultStatus, HeadlessEngine, SessionOpenOptions,
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(TrackingExportDriver::new(events.clone(), false));
    let engine = export_engine(events.clone(), driver.clone());
    let session = engine
        .open_session(SessionOpenOptions {
            document: export_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open export session");
    let job = session.export(export_request(&session.describe().session_id, "queued-job"));
    assert_eq!(job.status(), ExportJobStatus::Queued);

    let disposal = tokio::spawn({
        let session = session.clone();
        async move { session.dispose().await }
    });

    disposal.await.expect("dispose join").expect("dispose");
    assert!(
        !driver.initialized.load(Ordering::SeqCst),
        "queued cancellation must not start host IO"
    );
    let result = job.result().await.expect("cancelled result");
    assert_eq!(result.status, ExportResultStatus::Cancelled);
    let recorded = events.lock().clone();
    let cancel_index =
        provider_event_index(&recorded, "driver-cancel-request").expect("driver cancel request");
    let deactivate_index = provider_event_index(
        &recorded,
        &format!("deactivate:{EXPORT_DRIVER_PROVIDER_ID}"),
    )
    .expect("provider deactivate");
    assert!(cancel_index < deactivate_index);
}

#[tokio::test]
async fn session_dispose_drains_an_active_export_before_releasing_providers() {
    use rimecut_headless::{ExportResultStatus, HeadlessEngine, SessionOpenOptions};
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(TrackingExportDriver::new(events.clone(), true));
    let engine = export_engine(events.clone(), driver.clone());
    let session = engine
        .open_session(SessionOpenOptions {
            document: export_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open export session");
    let job = session.export(export_request(&session.describe().session_id, "active-job"));
    let runner = tokio::spawn({
        let job = job.clone();
        async move { job.result().await }
    });
    driver
        .drive_entered
        .acquire()
        .await
        .expect("drive entered")
        .forget();

    let disposal = tokio::spawn({
        let session = session.clone();
        async move { session.dispose().await }
    });
    wait_until(|| driver.cancel_requested.load(Ordering::SeqCst)).await;
    assert!(
        events
            .lock()
            .iter()
            .all(|event| !event.starts_with("deactivate:")),
        "providers must not be released while an active export drains"
    );
    driver.drive_release.add_permits(1);

    disposal.await.expect("dispose join").expect("dispose");
    let result = runner.await.expect("runner join").expect("job result");
    assert_eq!(result.status, ExportResultStatus::Cancelled);
    let recorded = events.lock().clone();
    let cancel_index =
        provider_event_index(&recorded, "driver-cancel-request").expect("driver cancel request");
    let drain_index = provider_event_index(&recorded, "driver-drain").expect("driver drain");
    let deactivate_index = provider_event_index(
        &recorded,
        &format!("deactivate:{EXPORT_DRIVER_PROVIDER_ID}"),
    )
    .expect("provider deactivate");
    assert!(cancel_index < drain_index);
    assert!(drain_index < deactivate_index);
}

#[tokio::test]
async fn completed_export_is_removed_before_dispose_releases_providers() {
    use rimecut_headless::{ExportResultStatus, HeadlessEngine, SessionOpenOptions};
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(TrackingExportDriver::new(events.clone(), false));
    let engine = export_engine(events.clone(), driver.clone());
    let session = engine
        .open_session(SessionOpenOptions {
            document: export_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open export session");
    let job = session.export(export_request(
        &session.describe().session_id,
        "completed-job",
    ));
    let result = job.result().await.expect("completed result");
    assert_eq!(result.status, ExportResultStatus::Succeeded);
    session.dispose().await.expect("dispose");
    assert!(
        !driver.cancel_requested.load(Ordering::SeqCst),
        "a completed export must not be cancelled again on dispose"
    );
    let recorded = events.lock().clone();
    assert!(provider_event_index(
        &recorded,
        &format!("deactivate:{EXPORT_DRIVER_PROVIDER_ID}")
    )
    .is_some());
}

#[tokio::test]
async fn duplicate_live_export_id_fails_without_a_second_factory_call_and_keeps_original_cancellable(
) {
    use rimecut_headless::{
        ExportJobStatus, ExportResultStatus, HeadlessEngine, SessionOpenOptions,
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(TrackingExportDriver::new(events.clone(), true));
    let calls = Arc::new(AtomicUsize::new(0));
    let catalog = ProviderCatalog::new();
    register_event_provider(
        &catalog,
        "runtime.media.codec/v1",
        EXPORT_DRIVER_PROVIDER_ID,
        false,
        events.clone(),
    );
    let factory_driver = driver.clone();
    let factory_calls = calls.clone();
    let engine =
        rimecut_headless::InMemoryHeadlessEngine::new(rimecut_headless::InMemoryEngineOptions {
            provider_catalog: Some(Arc::new(catalog)),
            export_driver_factory: Some(Arc::new(move |_, _, _| {
                factory_calls.fetch_add(1, Ordering::SeqCst);
                Ok(factory_driver.clone() as Arc<dyn rimecut_headless::AsyncExportJobDriver>)
            })),
            ..Default::default()
        });
    let session = engine
        .open_session(SessionOpenOptions {
            document: export_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open export session");
    let session_id = session.describe().session_id;
    let first = session.export(export_request(&session_id, "shared-job"));
    let runner = tokio::spawn({
        let first = first.clone();
        async move { first.result().await }
    });
    driver
        .drive_entered
        .acquire()
        .await
        .expect("drive entered")
        .forget();

    let duplicate = session.export(export_request(&session_id, "shared-job"));
    assert_eq!(duplicate.status(), ExportJobStatus::Failed);
    let duplicate_result = duplicate.result().await.expect("duplicate result");
    assert_eq!(duplicate_result.status, ExportResultStatus::Failed);
    assert_eq!(
        duplicate_result.error.expect("duplicate error").code,
        rimecut_headless::EngineErrorCode::ExportFailed
    );
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "duplicate must not build a host"
    );
    assert!(matches!(
        first.status(),
        ExportJobStatus::Queued | ExportJobStatus::Running
    ));

    let disposal = tokio::spawn({
        let session = session.clone();
        async move { session.dispose().await }
    });
    wait_until(|| driver.cancel_requested.load(Ordering::SeqCst)).await;
    assert!(
        events
            .lock()
            .iter()
            .all(|event| !event.starts_with("deactivate:")),
        "providers must not be released while the original job drains"
    );
    driver.drive_release.add_permits(1);
    disposal.await.expect("dispose join").expect("dispose");
    let result = runner.await.expect("runner join").expect("job result");
    assert_eq!(result.status, ExportResultStatus::Cancelled);
    let recorded = events.lock().clone();
    let cancel_index =
        provider_event_index(&recorded, "driver-cancel-request").expect("driver cancel request");
    let deactivate_index = provider_event_index(
        &recorded,
        &format!("deactivate:{EXPORT_DRIVER_PROVIDER_ID}"),
    )
    .expect("provider deactivate");
    assert!(cancel_index < deactivate_index);
}

#[tokio::test]
async fn factory_failure_releases_export_id_and_terminal_result_permits_reuse() {
    use rimecut_headless::{
        ExportJobStatus, ExportResultStatus, HeadlessEngine, SessionOpenOptions,
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(AtomicUsize::new(0));
    let catalog = ProviderCatalog::new();
    register_event_provider(
        &catalog,
        "runtime.media.codec/v1",
        EXPORT_DRIVER_PROVIDER_ID,
        false,
        events.clone(),
    );
    let factory_events = events.clone();
    let factory_calls = calls.clone();
    let engine =
        rimecut_headless::InMemoryHeadlessEngine::new(rimecut_headless::InMemoryEngineOptions {
            provider_catalog: Some(Arc::new(catalog)),
            export_driver_factory: Some(Arc::new(move |_, _, _| {
                if factory_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Err(rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ExportFailed,
                        "host unavailable",
                    ));
                }
                Ok(
                    Arc::new(TrackingExportDriver::new(factory_events.clone(), false))
                        as Arc<dyn rimecut_headless::AsyncExportJobDriver>,
                )
            })),
            ..Default::default()
        });
    let session = engine
        .open_session(SessionOpenOptions {
            document: export_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open export session");
    let session_id = session.describe().session_id;

    let failed = session.export(export_request(&session_id, "reused-job"));
    assert_eq!(failed.status(), ExportJobStatus::Failed);
    assert_eq!(
        failed.result().await.expect("failed result").status,
        ExportResultStatus::Failed
    );

    let retried = session.export(export_request(&session_id, "reused-job"));
    assert_eq!(retried.status(), ExportJobStatus::Queued);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        retried.result().await.expect("retried result").status,
        ExportResultStatus::Succeeded
    );

    let reused = session.export(export_request(&session_id, "reused-job"));
    assert_eq!(reused.status(), ExportJobStatus::Queued);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(
        reused.result().await.expect("reused result").status,
        ExportResultStatus::Succeeded
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parallel_exports_with_the_same_id_reserve_exactly_one_host() {
    use rimecut_headless::{ExportJobStatus, HeadlessEngine, SessionOpenOptions};
    let events = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(AtomicUsize::new(0));
    let catalog = ProviderCatalog::new();
    register_event_provider(
        &catalog,
        "runtime.media.codec/v1",
        EXPORT_DRIVER_PROVIDER_ID,
        false,
        events.clone(),
    );
    let factory_events = events.clone();
    let factory_calls = calls.clone();
    let engine =
        rimecut_headless::InMemoryHeadlessEngine::new(rimecut_headless::InMemoryEngineOptions {
            provider_catalog: Some(Arc::new(catalog)),
            export_driver_factory: Some(Arc::new(move |_, _, _| {
                factory_calls.fetch_add(1, Ordering::SeqCst);
                Ok(
                    Arc::new(TrackingExportDriver::new(factory_events.clone(), false))
                        as Arc<dyn rimecut_headless::AsyncExportJobDriver>,
                )
            })),
            ..Default::default()
        });
    let session = engine
        .open_session(SessionOpenOptions {
            document: export_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open export session");
    let session_id = session.describe().session_id;

    let jobs = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let session = session.clone();
                let session_id = session_id.clone();
                scope.spawn(move || session.export(export_request(&session_id, "parallel-job")))
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().expect("export thread"))
            .collect::<Vec<_>>()
    });

    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "only one host may be built"
    );
    assert_eq!(
        jobs.iter()
            .filter(|job| job.status() == ExportJobStatus::Failed)
            .count(),
        1
    );
    for job in jobs {
        let _ = job.result().await;
    }
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn queued_export_keeps_its_provider_set_until_terminal() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, ProjectCommandResult, SelectProviderRequest,
        SessionOpenOptions,
    };
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = Arc::new(TrackingExportDriver::new(events.clone(), false));
    let catalog = ProviderCatalog::new();
    for id in [
        EXPORT_DRIVER_PROVIDER_ID,
        "org.rimecut.next-export-provider",
    ] {
        register_event_provider(
            &catalog,
            "runtime.media.codec/v1",
            id,
            false,
            events.clone(),
        );
    }
    let engine = rimecut_headless::InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        export_driver_factory: Some(Arc::new(move |_, _, _| {
            Ok(driver.clone() as Arc<dyn rimecut_headless::AsyncExportJobDriver>)
        })),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: export_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("session");
    let before = session.snapshot().await.expect("snapshot");
    let job = session.export(export_request(
        &session.describe().session_id,
        "bound-provider",
    ));
    let selection = SelectProviderRequest {
        capability: "runtime.media.codec/v1".into(),
        selection: rimecut_headless::ProviderSelection {
            extra: Default::default(),
            provider_id: "org.rimecut.next-export-provider".into(),
            capability_version: "v1".into(),
            config: None,
        },
    };
    let rejected = session
        .select_provider(selection.clone())
        .await
        .expect("selection result");
    assert!(matches!(rejected, ProjectCommandResult::Failed(_)));
    assert_eq!(
        serde_json::to_value(session.snapshot().await.expect("unchanged")).expect("after JSON"),
        serde_json::to_value(before).expect("before JSON")
    );
    assert!(!events
        .lock()
        .iter()
        .any(|event| event == &format!("deactivate:{EXPORT_DRIVER_PROVIDER_ID}")));
    job.cancel().await.expect("cancel");
    job.result().await.expect("terminal");
    assert!(matches!(
        session
            .select_provider(selection)
            .await
            .expect("selection after terminal"),
        ProjectCommandResult::Applied { .. }
    ));
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn complete_codec_gpu_switch_commits_one_revision_and_replays_without_lifecycle() {
    use rimecut_headless::{
        HeadlessEngine, InMemoryEngineOptions, InMemoryHeadlessEngine, ProjectCommand,
        ProjectCommandKind, ProjectCommandResult, ProviderSelection, SessionOpenOptions,
    };
    let catalog = ProviderCatalog::new();
    let events = Arc::new(Mutex::new(Vec::new()));
    let capabilities = ["runtime.media.codec/v1", "runtime.gpu.device/v1"];
    for capability in capabilities {
        for binding in ["web", "native"] {
            let mut item = descriptor(capability, &format!("org.test.{binding}"));
            item.compatibility = Some(serde_json::json!({"gpuBinding":binding}));
            let event = events.clone();
            catalog
                .register(
                    item.clone(),
                    Arc::new(move |_| {
                        let descriptor = item.clone();
                        let events = event.clone();
                        Box::pin(async move {
                            Ok(Arc::new(TestLease {
                                descriptor,
                                events,
                                fail_dispose: false,
                            }) as Arc<dyn ProviderLease>)
                        })
                    }),
                )
                .expect("factory");
        }
    }
    let mut document = minimal_document("pair");
    for capability in capabilities {
        document.providers.insert(
            capability.into(),
            ProviderSelection {
                provider_id: "org.test.web".into(),
                capability_version: "v1".into(),
                config: None,
                extra: Default::default(),
            },
        );
    }
    let session = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        ..Default::default()
    })
    .open_session(SessionOpenOptions {
        document,
        user_providers: Default::default(),
    })
    .await
    .expect("session");
    events.lock().clear();
    let command = ProjectCommand {
        kind: ProjectCommandKind::ProjectSetProviders,
        command_id: "pair".into(),
        expected_revision: 0,
        payload: serde_json::json!({"providers":{
            "runtime.media.codec/v1":{"providerId":"org.test.native","capabilityVersion":"v1"},
            "runtime.gpu.device/v1":{"providerId":"org.test.native","capabilityVersion":"v1"}
        }}),
    };
    let result = session.apply(command.clone()).await.expect("apply");
    assert!(matches!(result, ProjectCommandResult::Applied { .. }));
    assert_eq!(session.describe().revision.counter, 1);
    assert!(session
        .describe()
        .providers
        .values()
        .all(|s| s.provider_id == "org.test.native"));
    let recorded = events.lock().clone();
    let replay = session.apply(command).await.expect("replay");
    assert_eq!(
        serde_json::to_value(result).expect("result"),
        serde_json::to_value(replay).expect("replay")
    );
    assert_eq!(*events.lock(), recorded);
    session.dispose().await.expect("dispose");
}
