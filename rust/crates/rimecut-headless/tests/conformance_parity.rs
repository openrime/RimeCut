//! §14.3.6 cross-runtime conformance — Rust side.
//!
//! Loads the same fixture as `packages/api/__tests__/headless-conformance-parity.test.ts`,
//! applies the command sequence through `InMemoryHeadlessEngine`, and
//! asserts the resulting state matches the fixture. Behavioural drift
//! between the two reference implementations fails both language
//! suites simultaneously.
//!
//! Revision hashes are NOT asserted: TypeScript `JSON.stringify`
//! writes object keys in insertion order while `serde_json` sorts
//! them alphabetically, so the SHA-256 hash inputs diverge even
//! though every observable behaviour agrees.

use parking_lot::Mutex;
use rimecut_headless::{
    HeadlessEngine, InMemoryHeadlessEngine, ProjectCommand, ProjectCommandResult, ProjectDocument,
    SessionEvent, SessionOpenOptions,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

const FIXTURE: &str =
    include_str!("../../../../packages/api/__tests__/fixtures/headless-conformance.golden.json");

#[derive(Deserialize)]
struct Fixture {
    document: ProjectDocument,
    commands: Vec<ProjectCommand>,
    expected: Expected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expected {
    statuses: Vec<String>,
    revision_counters: Vec<u64>,
    patches: Vec<ExpectedPatch>,
    final_document: ExpectedFinalDocument,
    provider_changed_events: Vec<ExpectedProviderChanged>,
}

#[derive(Deserialize)]
struct ExpectedPatch {
    ops: Vec<ExpectedPatchOp>,
}

#[derive(Deserialize)]
struct ExpectedPatchOp {
    op: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedFinalDocument {
    schema_version: u32,
    metadata: Value,
    providers: Value,
    scenes: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedProviderChanged {
    capability: String,
    provider_id: String,
}

#[tokio::test]
async fn rust_reference_matches_the_shared_conformance_fixture() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("parse fixture");
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document: fixture.document,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    let provider_events: Arc<Mutex<Vec<ExpectedProviderChanged>>> =
        Arc::new(Mutex::new(Vec::new()));
    let provider_events_ref = provider_events.clone();
    let _sub = session.subscribe(Arc::new(move |event| {
        if let SessionEvent::ProviderChanged {
            capability,
            provider_id,
        } = event
        {
            provider_events_ref.lock().push(ExpectedProviderChanged {
                capability,
                provider_id,
            });
        }
    }));

    let mut statuses = Vec::new();
    let mut revision_counters = Vec::new();
    let mut patches = Vec::new();
    let mut last_document: Option<ProjectDocument> = None;
    for command in fixture.commands {
        let outcome = session.apply(command).await.expect("apply");
        match outcome {
            ProjectCommandResult::Applied {
                next_revision,
                patch,
                document,
                ..
            } => {
                statuses.push("applied".to_string());
                revision_counters.push(next_revision.counter);
                patches.push(ExpectedPatch {
                    ops: patch
                        .ops
                        .into_iter()
                        .map(|op| match op {
                            rimecut_headless::ProjectPatchOp::Add { path, .. } => ExpectedPatchOp {
                                op: "add".into(),
                                path,
                            },
                            rimecut_headless::ProjectPatchOp::Replace { path, .. } => {
                                ExpectedPatchOp {
                                    op: "replace".into(),
                                    path,
                                }
                            }
                            rimecut_headless::ProjectPatchOp::Remove { path } => ExpectedPatchOp {
                                op: "remove".into(),
                                path,
                            },
                        })
                        .collect(),
                });
                last_document = Some(document);
            }
            ProjectCommandResult::Failed(failure) => {
                statuses.push(format!("failed:{:?}", failure.error.code));
            }
            ProjectCommandResult::Unchanged { .. } => {
                panic!("legacy conformance commands must retain their applied or failed status")
            }
        }
    }

    assert_eq!(
        statuses, fixture.expected.statuses,
        "command statuses match"
    );
    assert_eq!(
        revision_counters, fixture.expected.revision_counters,
        "revision counters advance identically",
    );
    assert_eq!(
        patches.len(),
        fixture.expected.patches.len(),
        "patch count matches",
    );
    for (actual, expected) in patches.iter().zip(fixture.expected.patches.iter()) {
        assert_eq!(
            actual.ops.len(),
            expected.ops.len(),
            "patch op count matches",
        );
        for (actual_op, expected_op) in actual.ops.iter().zip(expected.ops.iter()) {
            assert_eq!(actual_op.op, expected_op.op, "patch op kind matches");
            assert_eq!(actual_op.path, expected_op.path, "patch op path matches",);
        }
    }

    let last = last_document.expect("at least one applied command");
    assert_eq!(
        last.schema_version, fixture.expected.final_document.schema_version,
        "final schemaVersion matches",
    );
    assert_eq!(
        serde_json::to_value(&last.metadata).unwrap(),
        fixture.expected.final_document.metadata,
        "final metadata matches",
    );
    assert_eq!(
        serde_json::to_value(&last.providers).unwrap(),
        fixture.expected.final_document.providers,
        "final providers match",
    );
    assert_eq!(
        serde_json::to_value(&last.scenes).unwrap(),
        fixture.expected.final_document.scenes,
        "final scenes match",
    );

    let actual_events = provider_events.lock();
    assert_eq!(
        actual_events.len(),
        fixture.expected.provider_changed_events.len(),
        "provider-changed event count matches",
    );
    for (actual, expected) in actual_events
        .iter()
        .zip(fixture.expected.provider_changed_events.iter())
    {
        assert_eq!(actual.capability, expected.capability);
        assert_eq!(actual.provider_id, expected.provider_id);
    }
}

const NEGATIVE_FIXTURE: &str = include_str!(
    "../../../../packages/api/__tests__/fixtures/headless-conformance-negative.golden.json"
);

#[derive(Deserialize)]
struct NegativeFixture {
    document: ProjectDocument,
    commands: Vec<ProjectCommand>,
    expected: NegativeExpected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NegativeExpected {
    outcomes: Vec<NegativeOutcome>,
    final_revision_counter: u64,
    final_schema_version: u32,
    final_scene_ids: Vec<String>,
    final_provider_capabilities: Vec<String>,
}

#[derive(Deserialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "lowercase")]
enum NegativeOutcome {
    Applied {
        #[serde(rename = "revisionCounter")]
        revision_counter: u64,
    },
    Failed {
        code: String,
    },
}

#[tokio::test]
async fn rust_reference_matches_the_negative_conformance_fixture() {
    let fixture: NegativeFixture =
        serde_json::from_str(NEGATIVE_FIXTURE).expect("parse negative fixture");
    let engine = InMemoryHeadlessEngine::default();
    let session = engine
        .open_session(SessionOpenOptions {
            document: fixture.document,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    let mut outcomes: Vec<NegativeOutcome> = Vec::new();
    let mut latest_document: Option<ProjectDocument> = None;
    for command in fixture.commands {
        let result = session.apply(command).await.expect("apply must resolve");
        match result {
            ProjectCommandResult::Applied {
                next_revision,
                document,
                ..
            } => {
                outcomes.push(NegativeOutcome::Applied {
                    revision_counter: next_revision.counter,
                });
                latest_document = Some(document);
            }
            ProjectCommandResult::Failed(failure) => {
                let code_json =
                    serde_json::to_value(failure.error.code).expect("serialize error code");
                let code = code_json.as_str().expect("code is string").to_string();
                outcomes.push(NegativeOutcome::Failed { code });
            }
            ProjectCommandResult::Unchanged { .. } => {
                panic!("legacy negative commands must retain their applied or failed status")
            }
        }
    }

    assert_eq!(outcomes, fixture.expected.outcomes);

    let descriptor = session.describe();
    assert_eq!(
        descriptor.revision.counter,
        fixture.expected.final_revision_counter,
    );
    assert_eq!(
        descriptor.providers.keys().cloned().collect::<Vec<_>>(),
        fixture.expected.final_provider_capabilities,
    );

    let latest = latest_document.expect("at least one applied command");
    assert_eq!(latest.schema_version, fixture.expected.final_schema_version);
    let scene_ids: Vec<String> = latest.scenes.iter().map(|s| s.scene_id.clone()).collect();
    assert_eq!(scene_ids, fixture.expected.final_scene_ids);
}
