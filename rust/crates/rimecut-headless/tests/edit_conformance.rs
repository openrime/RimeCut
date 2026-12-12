//! timeline.trim behavior conformance — Rust twin of
//! `packages/api/__tests__/timeline-edit-conformance.test.ts`
//! (Task 1.3). Consumes the same
//! `timeline-edit-conformance.golden.json`: every step's observable
//! outcome (status / revision counter / error code) must match. Drift
//! between the executors fails one of the twins.

use rimecut_headless::{
    parse_timeline_edit_command, BoxedEditFuture, EditExecution, EngineErrorCode, HeadlessEngine,
    InMemoryEngineOptions, InMemoryHeadlessEngine, ProjectDocument, SessionOpenOptions,
    TimelineEditCommand, TimelineEditExecutor, TimelineEditResult,
};
use rimecut_timeline::execute_edit_pair;

struct SdkExecutor;

impl TimelineEditExecutor for SdkExecutor {
    fn execute<'a>(
        &'a self,
        document: &'a serde_json::Value,
        command: &'a TimelineEditCommand,
    ) -> BoxedEditFuture<'a> {
        Box::pin(async move {
            let command_value = serde_json::to_value(command).unwrap_or(serde_json::Value::Null);
            match execute_edit_pair(document, &command_value) {
                Ok((scene_id, scene_payload)) => EditExecution::Applied {
                    scene_id,
                    scene_payload,
                },
                Err((reason, detail)) => EditExecution::Rejected { reason, detail },
            }
        })
    }
}

fn fixture() -> serde_json::Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json"
    );
    let raw = std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("read fixture {path}: {error}"));
    serde_json::from_str(&raw).unwrap_or_else(|error| panic!("parse fixture: {error}"))
}

#[tokio::test]
async fn runs_all_steps_against_the_golden_expectations() {
    let binding = fixture();
    let seed: ProjectDocument =
        serde_json::from_value(binding["seed"].clone()).expect("seed document");
    let engine = InMemoryHeadlessEngine::new(InMemoryEngineOptions {
        edit_executor: Some(std::sync::Arc::new(SdkExecutor)),
        ..Default::default()
    });
    let session = engine
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .expect("open session");

    let steps = binding["steps"].as_array().expect("steps array");
    assert!(!steps.is_empty());
    for step in steps {
        let name = step["name"].as_str().unwrap_or_default();
        let Some(command) = parse_timeline_edit_command(&step["command"]) else {
            // Strict parser rejection IS the wire-level failure for
            // malformed payloads (e.g. bad gapPolicy enum values).
            let expect_status = step["expect"]["status"].as_str().unwrap_or_default();
            assert_eq!(expect_status, "failed", "step {name} must expect failure");
            continue;
        };
        let result = session.execute_edit(command).await.expect("transport");
        let expect_status = step["expect"]["status"].as_str().unwrap_or_default();
        match (result, expect_status) {
            (TimelineEditResult::Applied { next_revision, .. }, "applied") => {
                assert_eq!(
                    next_revision.counter as u64,
                    step["expect"]["nextRevisionCounter"].as_u64().unwrap(),
                    "step {name} revision"
                );
            }
            (TimelineEditResult::Failed { error, .. }, "failed") => {
                let expected = step["expect"]["errorCode"].as_str().unwrap();
                let actual = match error.code {
                    EngineErrorCode::ProjectRevisionStale => "project-revision-stale",
                    EngineErrorCode::ProjectCommandRejected => "project-command-rejected",
                    EngineErrorCode::EditCommandUnsupported => "edit-command-unsupported",
                    other => panic!("step {name}: unexpected code {other:?}"),
                };
                assert_eq!(actual, expected, "step {name} error code");
            }
            (result, status) => {
                panic!("step {name}: status mismatch, got {result:?} expected {status}")
            }
        }
    }

    // Final document state: last applied trims won + inserts landed.
    let snapshot = session.snapshot().await.expect("snapshot");
    assert_eq!(snapshot.revision.counter, 24);
    let elements = &snapshot.scenes[0].payload["scenePayload"]["tracks"]["main"]["elements"];
    let ids: Vec<&str> = elements
        .as_array()
        .expect("elements array")
        .iter()
        .filter_map(|element| element["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["element-clip-a", "element-clip-d"]);
    let elements_ref = &snapshot.scenes[0].payload["scenePayload"]["tracks"]["main"]["elements"];
    let elements_arr = elements_ref.as_array().unwrap();
    let left = elements_arr
        .iter()
        .find(|e| e["id"].as_str() == Some("element-clip-a"))
        .unwrap();
    // Split left half survived; split-right ripple-deleted (leave),
    // clip-c ripple-deleted (close, on overlay).
    assert_eq!(left["duration"].as_i64(), Some(75_000));
    assert_eq!(left["trimEnd"].as_i64(), Some(75_000));
    let effects = left["effects"].as_array().expect("effects");
    assert_eq!(effects.len(), 1);
    assert_eq!(effects[0]["id"].as_str(), Some("fx-blur"));
    assert_eq!(effects[0]["params"]["radius"].as_i64(), Some(12));
    assert_eq!(effects[0]["enabled"].as_bool(), Some(false));
    // clip-c was ripple-deleted (close) from the overlay track; it
    // is asserted at its move step, not in the final state.
}
