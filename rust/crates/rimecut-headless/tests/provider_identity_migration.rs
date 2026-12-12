//! Provider identity normalization at Rust document/command boundaries.
//!
//! The identity table and the document fixture are the shared artifacts
//! consumed by `@rimecut/api`; these regressions prove the Rust side reads
//! exactly that data and preserves authored intent.

use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use rimecut_headless::{
    fork_project_document, normalize_project_document, normalize_provider_id,
    normalize_provider_set, BoxedFuture, EngineError, EngineErrorCode, HeadlessEngine,
    InMemoryEngineOptions, InMemoryHeadlessEngine, ProjectCommand, ProjectCommandKind,
    ProjectCommandResult, ProjectDocument, ProjectForkIdentity, ProviderCatalog,
    ProviderDefinitionDescriptor, ProviderLease, ProviderSelection, ProviderSet,
    SelectProviderRequest, SessionOpenOptions,
};

const IDENTITY_FIXTURE: &str =
    include_str!("../../../../packages/api/__tests__/fixtures/provider-identity-migration.json");

#[test]
fn shared_identity_table_normalizes_exactly_and_idempotently() {
    let fixture: Value = serde_json::from_str(IDENTITY_FIXTURE).expect("identity fixture");
    let identities = fixture["identities"].as_array().expect("identities array");
    assert!(!identities.is_empty());
    for identity in identities {
        let input = identity["input"].as_str().expect("input identity");
        let expected = identity["expected"].as_str().expect("expected identity");
        let normalized = normalize_provider_id(input).expect("normalize identity");
        assert_eq!(normalized.as_ref(), expected, "identity {input}");
        assert_eq!(
            normalize_provider_id(&normalized)
                .expect("idempotent identity")
                .as_ref(),
            expected,
            "identity {input} is idempotent"
        );
    }
}

#[test]
fn shared_document_fixture_keeps_config_revision_and_unknown_envelopes() {
    let fixture: Value = serde_json::from_str(IDENTITY_FIXTURE).expect("identity fixture");
    let input: ProjectDocument =
        serde_json::from_value(fixture["document"]["input"].clone()).expect("input document");
    let revision = input.revision.clone();
    let created_at_ms = input.metadata.created_at_ms;
    let updated_at_ms = input.metadata.updated_at_ms;
    let config = input.providers["compute.tracking.track/v1"].config.clone();
    let extra = input.providers["compute.tracking.track/v1"].extra.clone();
    let unknown_envelope = input.extra.clone();

    let mut normalized = input;
    assert!(normalize_project_document(&mut normalized).expect("normalize document"));
    let expected: ProjectDocument =
        serde_json::from_value(fixture["document"]["expected"].clone()).expect("expected document");
    assert_eq!(
        serde_json::to_value(&normalized).expect("normalized document"),
        serde_json::to_value(&expected).expect("expected document value"),
    );
    assert_eq!(
        serde_json::to_value(&normalized.revision).expect("revision"),
        fixture["document"]["expected"]["revision"],
    );
    assert_eq!(
        serde_json::to_value(&normalized.metadata).expect("metadata"),
        fixture["document"]["expected"]["metadata"],
    );
    assert_eq!(
        serde_json::to_value(&normalized.providers).expect("providers"),
        fixture["document"]["expected"]["providers"],
    );
    assert_eq!(
        normalized.extra.get("unknownEnvelope").cloned(),
        Some(fixture["document"]["expected"]["unknownEnvelope"].clone()),
        "unknown top-level envelopes survive normalization"
    );
    assert_eq!(normalized.revision, revision);
    assert_eq!(normalized.metadata.created_at_ms, created_at_ms);
    assert_eq!(normalized.metadata.updated_at_ms, updated_at_ms);
    assert_eq!(normalized.extra, unknown_envelope);
    let migrated = &normalized.providers["compute.tracking.track/v1"];
    assert_eq!(migrated.config, config);
    assert_eq!(migrated.extra, extra);
    assert_eq!(migrated.provider_id, "org.rimecut.tracking-yolov8n");
    assert!(!normalize_project_document(&mut normalized).expect("second normalization"));
}

#[test]
fn selection_normalization_copies_only_the_changed_identity() {
    let mut providers = ProviderSet::new();
    providers.insert(
        "compute.unknown/v1".into(),
        ProviderSelection {
            provider_id: "com.example.unknown".into(),
            capability_version: "v2".into(),
            config: Some(json!({"nested": "com.rimecut.rimeflow-gyro"})),
            extra: [("keep".into(), json!({"value": 1}))].into_iter().collect(),
        },
    );
    providers.insert(
        "compute.tracking.track/v1".into(),
        ProviderSelection {
            provider_id: "com.rimecut.tracking-yolov8n".into(),
            capability_version: "v1".into(),
            config: None,
            extra: Default::default(),
        },
    );
    assert!(normalize_provider_set(&mut providers).expect("normalize set"));
    assert_eq!(
        providers["compute.tracking.track/v1"].provider_id,
        "org.rimecut.tracking-yolov8n"
    );
    let untouched = &providers["compute.unknown/v1"];
    assert_eq!(untouched.provider_id, "com.example.unknown");
    assert_eq!(untouched.capability_version, "v2");
    assert_eq!(
        untouched.config,
        Some(json!({"nested": "com.rimecut.rimeflow-gyro"}))
    );
    assert_eq!(untouched.extra.get("keep"), Some(&json!({"value": 1})));
    assert!(!normalize_provider_set(&mut providers).expect("idempotent set"));
}

struct StableLease {
    descriptor: ProviderDefinitionDescriptor,
}

impl ProviderLease for StableLease {
    fn descriptor(&self) -> &ProviderDefinitionDescriptor {
        &self.descriptor
    }
    fn activate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn deactivate<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn dispose<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
}

fn register_provider(
    catalog: &ProviderCatalog,
    acquired: Arc<Mutex<Vec<String>>>,
    capability: &str,
    provider_id: &str,
) {
    let descriptor = ProviderDefinitionDescriptor {
        provider_id: provider_id.into(),
        capability: capability.into(),
        capability_version: "v1".into(),
        priority: "fallback".into(),
        platforms: vec!["web".into()],
        compatibility: None,
    };
    let factory_descriptor = descriptor.clone();
    let acquired_id = provider_id.to_string();
    catalog
        .register(
            descriptor,
            Arc::new(move |_| {
                acquired.lock().push(acquired_id.clone());
                let descriptor = factory_descriptor.clone();
                Box::pin(async move {
                    Ok(Arc::new(StableLease { descriptor }) as Arc<dyn ProviderLease>)
                })
            }),
        )
        .expect("register provider");
}

fn sorted(mut values: Vec<String>) -> Vec<String> {
    values.sort();
    values
}

fn document_with(project_id: &str, providers: Value) -> ProjectDocument {
    serde_json::from_value(json!({
        "projectId": project_id,
        "schemaVersion": 2,
        "revision": { "counter": 7, "hash": "authored-hash" },
        "metadata": {
            "title": "Identity",
            "createdAtMs": 11,
            "updatedAtMs": 12,
            "host": { "platform": "web", "appVersion": "0.5.0" }
        },
        "timeline": {
            "durationMicroseconds": 0,
            "frameRateNumerator": 30,
            "frameRateDenominator": 1,
            "sampleRate": 48000,
            "channels": 2
        },
        "providers": providers,
        "scenes": [],
        "opaqueEnvelope": { "providerId": "com.rimecut.rimeflow-tracking" }
    }))
    .expect("document")
}

fn legacy_document(project_id: &str) -> ProjectDocument {
    document_with(
        project_id,
        json!({
            "compute.tracking.track/v1": {
                "providerId": "com.rimecut.tracking-yolov8n",
                "capabilityVersion": "v1",
                "config": { "schemaVersion": 3, "label": "com.rimecut.tracking-yolov8n" },
                "extension": { "keep": true }
            }
        }),
    )
}

#[tokio::test]
async fn open_normalizes_document_and_user_providers_before_resolution() {
    let acquired = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let document_capability = "compute.tracking.track/v1";
    let user_capability = "compute.gyro/v1";
    register_provider(
        &catalog,
        acquired.clone(),
        document_capability,
        "org.rimecut.tracking-yolov8n",
    );
    register_provider(
        &catalog,
        acquired.clone(),
        user_capability,
        "org.rimecut.rimeflow-gyro",
    );
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        platform: Some("web".into()),
        ..Default::default()
    });
    let mut user_providers = ProviderSet::new();
    user_providers.insert(
        user_capability.into(),
        ProviderSelection {
            provider_id: "com.rimecut.rimeflow-gyro".into(),
            capability_version: "v1".into(),
            config: Some(json!({"sensitivity": 0.5})),
            extra: [("userExtension".into(), json!(true))]
                .into_iter()
                .collect(),
        },
    );

    let session = engine
        .open_session(SessionOpenOptions {
            document: legacy_document("identity-open"),
            user_providers,
        })
        .await
        .expect("open normalized session");

    assert_eq!(
        sorted(acquired.lock().clone()),
        vec![
            "org.rimecut.rimeflow-gyro".to_string(),
            "org.rimecut.tracking-yolov8n".to_string()
        ]
    );
    let described = session.describe().providers;
    assert_eq!(
        described[document_capability].provider_id,
        "org.rimecut.tracking-yolov8n"
    );
    assert_eq!(
        described[user_capability].provider_id,
        "org.rimecut.rimeflow-gyro"
    );
    assert_eq!(
        described[user_capability].config,
        Some(json!({"sensitivity": 0.5}))
    );
    let resolution = session
        .describe()
        .provider_resolution
        .expect("catalog resolution is reported");
    assert_eq!(
        resolution.kind,
        rimecut_headless::ProviderResolutionKind::Resolved
    );
    assert_eq!(resolution.reason, None);
    assert_eq!(
        resolution.providers[document_capability],
        "org.rimecut.tracking-yolov8n"
    );
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.revision.counter, 7);
    assert_eq!(snapshot.revision.hash, "authored-hash");
    assert_eq!(snapshot.metadata.created_at_ms, 11);
    assert_eq!(snapshot.metadata.updated_at_ms, 12);
    assert_eq!(
        snapshot.providers[document_capability].provider_id,
        "org.rimecut.tracking-yolov8n"
    );
    assert_eq!(
        snapshot.providers[document_capability].config,
        Some(json!({"schemaVersion": 3, "label": "com.rimecut.tracking-yolov8n"}))
    );
    assert_eq!(
        snapshot.providers[document_capability]
            .extra
            .get("extension"),
        Some(&json!({"keep": true}))
    );
    assert_eq!(
        snapshot.extra.get("opaqueEnvelope"),
        Some(&json!({"providerId": "com.rimecut.rimeflow-tracking"}))
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn set_provider_command_acquires_canonical_identity_without_rewriting_hash_input() {
    let acquired = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let capability = "compute.tracking.track/v1";
    register_provider(
        &catalog,
        acquired.clone(),
        capability,
        "org.rimecut.tracking-yolov8n",
    );
    let hash_inputs = Arc::new(Mutex::new(Vec::new()));
    let hash_inputs_for_factory = hash_inputs.clone();
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        platform: Some("web".into()),
        hash_factory: Some(Arc::new(move |input| {
            hash_inputs_for_factory.lock().push(input.to_string());
            "hashed".to_string()
        })),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: document_with("identity-command", json!({})),
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    let command = ProjectCommand {
        kind: ProjectCommandKind::ProjectSetProvider,
        command_id: "set-legacy".into(),
        expected_revision: 7,
        payload: json!({
            "capability": capability,
            "providerId": "com.rimecut.tracking-yolov8n",
            "capabilityVersion": "v1",
            "config": { "threshold": 0.4 }
        }),
    };
    let result = session.apply(command.clone()).await.expect("apply command");
    let ProjectCommandResult::Applied {
        document, patch, ..
    } = result
    else {
        panic!("set-provider must apply");
    };
    assert_eq!(
        document.providers[capability].provider_id,
        "org.rimecut.tracking-yolov8n"
    );
    assert_eq!(
        document.providers[capability].config,
        Some(json!({"threshold": 0.4}))
    );
    let patch_value = serde_json::to_value(&patch).expect("patch");
    assert_eq!(
        patch_value["ops"][0]["value"]["providerId"],
        "org.rimecut.tracking-yolov8n"
    );
    assert_eq!(
        *acquired.lock(),
        vec!["org.rimecut.tracking-yolov8n".to_string()],
        "the canonical identity is the only acquisition"
    );
    let recorded = hash_inputs.lock();
    assert_eq!(recorded.len(), 1);
    assert!(
        recorded[0].contains("com.rimecut.tracking-yolov8n"),
        "raw command payload still feeds the revision hash"
    );
    drop(recorded);

    let replay = session.apply(command).await.expect("replay command");
    assert_eq!(
        *acquired.lock(),
        vec!["org.rimecut.tracking-yolov8n".to_string()],
        "idempotent replay does not re-acquire"
    );
    assert!(matches!(replay, ProjectCommandResult::Applied { .. }));
    let selected = session
        .select_provider(SelectProviderRequest {
            capability: capability.into(),
            selection: ProviderSelection {
                provider_id: "com.rimecut.tracking-yolov8n".into(),
                capability_version: "v1".into(),
                config: None,
                extra: Default::default(),
            },
        })
        .await
        .expect("select provider");
    assert!(matches!(
        selected,
        ProjectCommandResult::Applied { .. } | ProjectCommandResult::Unchanged { .. }
    ));
    assert_eq!(
        session.describe().providers[capability].provider_id,
        "org.rimecut.tracking-yolov8n"
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn fallback_keeps_authored_pin_while_descriptor_reports_actual_lease() {
    let acquired = Arc::new(Mutex::new(Vec::new()));
    let catalog = ProviderCatalog::new();
    let capability = "compute.test.primary/v1";
    register_provider(
        &catalog,
        acquired.clone(),
        capability,
        "org.rimecut.public-fallback",
    );
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        platform: Some("web".into()),
        public_fallback: [(
            capability.to_string(),
            "org.rimecut.public-fallback".to_string(),
        )]
        .into_iter()
        .collect(),
        ..Default::default()
    });
    let authored_pin = document_with(
        "identity-fallback",
        json!({
            (capability): {
                "providerId": "org.rimecut.authored-primary",
                "capabilityVersion": "v1",
                "config": { "mode": "explicit" },
                "extension": { "pinned": true }
            }
        }),
    );
    let session = engine
        .open_session(SessionOpenOptions {
            document: authored_pin,
            user_providers: Default::default(),
        })
        .await
        .expect("open with complete fallback");

    let actual = session.describe().providers;
    assert_eq!(
        actual[capability].provider_id,
        "org.rimecut.public-fallback"
    );
    assert_eq!(
        actual[capability].config, None,
        "the fallback lease identity does not own the authored configuration"
    );
    assert!(actual[capability].extra.is_empty());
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
        Some(rimecut_headless::ProviderResolutionReason::Unavailable)
    );
    assert_eq!(
        resolution.providers[capability],
        "org.rimecut.public-fallback"
    );
    let descriptor_value = serde_json::to_value(session.describe()).expect("descriptor");
    assert_eq!(descriptor_value["providerResolution"]["kind"], "fallback");
    assert_eq!(
        descriptor_value["providerResolution"]["reason"],
        "unavailable"
    );
    assert_eq!(
        descriptor_value["providerResolution"]["providers"][capability],
        "org.rimecut.public-fallback"
    );
    assert_eq!(
        descriptor_value["providers"][capability]["providerId"],
        "org.rimecut.public-fallback"
    );
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(
        snapshot.providers[capability].provider_id, "org.rimecut.authored-primary",
        "runtime fallback must not overwrite the authored pin"
    );
    assert_eq!(
        snapshot.providers[capability].config,
        Some(json!({"mode": "explicit"}))
    );
    assert_eq!(
        snapshot.providers[capability].extra.get("extension"),
        Some(&json!({"pinned": true}))
    );
    assert_eq!(snapshot.revision.counter, 7);
    assert_eq!(snapshot.metadata.updated_at_ms, 12);

    let selected = session
        .select_provider(SelectProviderRequest {
            capability: capability.into(),
            selection: ProviderSelection {
                provider_id: "org.rimecut.public-fallback".into(),
                capability_version: "v1".into(),
                config: None,
                extra: Default::default(),
            },
        })
        .await
        .expect("select actual provider");
    assert!(matches!(selected, ProjectCommandResult::Applied { .. }));
    let after = session
        .describe()
        .provider_resolution
        .expect("resolution remains reported after a catalog set ran");
    assert_eq!(
        after.kind,
        rimecut_headless::ProviderResolutionKind::Resolved,
        "a successful explicit selection supersedes the startup fallback"
    );
    assert_eq!(
        after.reason, None,
        "the startup fallback reason is not stale"
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn startup_fallback_diagnosis_survives_an_empty_authored_provider_set() {
    let capability = "compute.test.auto/v1";
    let provider_id = "org.rimecut.auto";
    let catalog = ProviderCatalog::new();
    let descriptor = ProviderDefinitionDescriptor {
        provider_id: provider_id.into(),
        capability: capability.into(),
        capability_version: "v1".into(),
        priority: "fallback".into(),
        platforms: vec!["web".into()],
        compatibility: None,
    };
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_for_factory = attempts.clone();
    let descriptor_for_factory = descriptor.clone();
    catalog
        .register(
            descriptor,
            Arc::new(move |_| {
                let attempt = attempts_for_factory.fetch_add(1, Ordering::SeqCst);
                let descriptor = descriptor_for_factory.clone();
                Box::pin(async move {
                    if attempt == 0 {
                        return Err(EngineError::new(
                            EngineErrorCode::ProviderUnavailable,
                            "transient primary acquire failure",
                        ));
                    }
                    Ok(Arc::new(StableLease { descriptor }) as Arc<dyn ProviderLease>)
                })
            }),
        )
        .expect("register transient provider");
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        provider_catalog: Some(Arc::new(catalog)),
        platform: Some("web".into()),
        public_fallback: [(capability.to_string(), provider_id.to_string())]
            .into_iter()
            .collect(),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: document_with("identity-auto-fallback", json!({})),
            user_providers: Default::default(),
        })
        .await
        .expect("open automatic fallback session");

    let snapshot = session.snapshot().await.expect("snapshot");
    assert!(
        snapshot.providers.is_empty(),
        "the runtime must not synthesize default pins into the authored document"
    );
    let resolution = session
        .describe()
        .provider_resolution
        .expect("catalog resolution is reported");
    assert_eq!(
        resolution.kind,
        rimecut_headless::ProviderResolutionKind::Fallback,
        "startup fallback survives an empty authored provider set"
    );
    assert_eq!(
        resolution.reason,
        Some(rimecut_headless::ProviderResolutionReason::Unavailable)
    );
    assert_eq!(resolution.providers[capability], provider_id);

    let selected = session
        .select_provider(SelectProviderRequest {
            capability: capability.into(),
            selection: ProviderSelection {
                provider_id: provider_id.into(),
                capability_version: "v1".into(),
                config: None,
                extra: Default::default(),
            },
        })
        .await
        .expect("select provider");
    assert!(matches!(selected, ProjectCommandResult::Applied { .. }));
    let after = session
        .describe()
        .provider_resolution
        .expect("resolution remains reported");
    assert_eq!(
        after.kind,
        rimecut_headless::ProviderResolutionKind::Resolved
    );
    assert_eq!(
        after.reason, None,
        "a successful explicit selection supersedes the startup fallback diagnosis"
    );
    session.dispose().await.expect("dispose");
}

#[test]
fn fork_canonicalizes_providers_before_computing_its_new_hash() {
    let source = legacy_document("fork-source");
    let fork = fork_project_document(
        source,
        ProjectForkIdentity {
            project_id: "fork-target".into(),
            title: "Fork".into(),
            created_at_ms: 21,
            updated_at_ms: 22,
        },
    )
    .expect("fork document");

    assert_eq!(
        fork.providers["compute.tracking.track/v1"].provider_id,
        "org.rimecut.tracking-yolov8n"
    );
    assert_eq!(
        fork.providers["compute.tracking.track/v1"].config,
        Some(json!({"schemaVersion": 3, "label": "com.rimecut.tracking-yolov8n"}))
    );
    assert_eq!(
        fork.extra.get("opaqueEnvelope"),
        Some(&json!({"providerId": "com.rimecut.rimeflow-tracking"}))
    );

    let mut hashed = serde_json::to_value(&fork).expect("fork value");
    hashed.as_object_mut().expect("object").remove("revision");
    let expected_hash = hex::encode(Sha256::digest(
        rimecut_headless::canonical_json_string(&hashed).as_bytes(),
    ));
    assert_eq!(fork.revision.counter, 0);
    assert_eq!(fork.revision.hash, expected_hash);
}

#[test]
fn unknown_identity_and_invalid_inputs_are_not_reinterpreted() {
    assert_eq!(
        normalize_provider_id("com.example.tracker").expect("unknown"),
        "com.example.tracker"
    );
    assert_eq!(
        normalize_provider_id("com.rimecut.media-telemetry-rimv").expect("media id"),
        "com.rimecut.media-telemetry-rimv"
    );
    let mut providers = ProviderSet::new();
    providers.insert(
        "compute.unknown/v1".into(),
        ProviderSelection {
            provider_id: "toString".into(),
            capability_version: "v1".into(),
            config: None,
            extra: Default::default(),
        },
    );
    assert!(!normalize_provider_set(&mut providers).expect("unknown unchanged"));
    assert_eq!(providers["compute.unknown/v1"].provider_id, "toString");
}
