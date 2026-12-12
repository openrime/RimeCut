//! Headless animation numeric precision contract: `value.precision:
//! "continuous"` opts one numeric descriptor into exact f64 writes, while the
//! default step-snapping contract and every panel/tool descriptor stay
//! unchanged. Exercises the real Session so validation, base writes, keyframe
//! writes, history and malformed rejection are covered end to end.

use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, HeadlessSession,
    InMemoryEngineOptions, ProjectDocument, SessionOpenOptions, TimelineEditCommand,
    TimelineEditResult,
};
use serde_json::{json, Value};

const PAN_EXACT: f64 = 91.24999999999676;
const TILT_EXACT: f64 = 89.18842787498681;
const ROLL_EXACT: f64 = 361.25;
const OPACITY_EXACT: f64 = 0.5000000000000001;
const CAPTURED_TICKS: i64 = 120_000;
const ROLL_CAPTURED_TICKS: i64 = 24_000;

fn seed_document() -> ProjectDocument {
    serde_json::from_value(json!({
        "projectId": "prj-precision",
        "schemaVersion": 2,
        "revision": {"counter": 0, "hash": "0".repeat(64)},
        "metadata": {
            "title": "precision",
            "createdAtMs": 0,
            "updatedAtMs": 0,
            "host": {"platform": "web", "appVersion": "0.5.0"}
        },
        "providers": {},
        "timeline": {
            "durationMicroseconds": 4_000_000,
            "frameRateNumerator": 30,
            "frameRateDenominator": 1,
            "sampleRate": 48_000,
            "channels": 2
        },
        "currentSceneId": "scene-main",
        "scenes": [{
            "sceneId": "scene-main",
            "ownerFeatureId": "rimecut.timeline",
            "payloadSchemaVersion": 1,
            "payloadHash": "0".repeat(64),
            "payload": {
                "id": "scene-main",
                "name": "main",
                "isMain": true,
                "order": 0,
                "tracks": {
                    "main": {
                        "type": "video",
                        "id": "main",
                        "name": "Main",
                        "muted": false,
                        "hidden": false,
                        "elements": [{
                            "type": "video",
                            "id": "el-1",
                            "name": "A",
                            "startTime": 0,
                            "duration": 240_000,
                            "trimStart": 0,
                            "trimEnd": 0,
                            "params": {
                                "panorama.pan": 0,
                                "panorama.tilt": 0,
                                "panorama.roll": 0,
                                "panorama.fov": 100
                            },
                            "mediaId": "m1",
                            "sourceDuration": 2_400_000
                        }]
                    },
                    "overlay": [],
                    "audio": []
                },
                "bookmarks": [],
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z"
            }
        }]
    }))
    .expect("precision seed document")
}

async fn open() -> std::sync::Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: seed_document(),
            user_providers: Default::default(),
        })
        .await
        .expect("open precision session")
}

fn number_value(default: f64, step: f64, precision: Option<&str>) -> Value {
    let mut value = json!({"type": "number", "defaultValue": default, "step": step});
    if let Some(precision) = precision {
        value["precision"] = json!(precision);
    }
    value
}

fn descriptor(param_key: &str, value: Value) -> Value {
    json!({
        "version": 1,
        "target": {"kind": "element-param", "elementType": "video", "paramKey": param_key},
        "codec": "scalar-number-v1",
        "value": value
    })
}

fn animation_payload(action: Value, descriptor: Value, property_path: &str) -> Value {
    let mut payload = action;
    payload["payloadVersion"] = json!(1);
    payload["sourceTrackId"] = json!("main");
    payload["elementId"] = json!("el-1");
    payload["propertyPath"] = json!(property_path);
    payload["descriptor"] = descriptor;
    payload
}

fn batch(revision: u64, command_id: &str, operations: Vec<Value>) -> TimelineEditCommand {
    parse_timeline_edit_command(&json!({
        "kind": "timeline.batch",
        "commandId": command_id,
        "expectedRevision": revision,
        "sceneId": "scene-main",
        "payload": {"payloadVersion": 1, "operations": operations}
    }))
    .unwrap_or_else(|| panic!("batch command must parse: {command_id}"))
}

fn edit(revision: u64, command_id: &str, payload: Value) -> TimelineEditCommand {
    parse_timeline_edit_command(&json!({
        "kind": "timeline.edit-animation",
        "commandId": command_id,
        "expectedRevision": revision,
        "sceneId": "scene-main",
        "payload": payload
    }))
    .unwrap_or_else(|| panic!("animation command must parse: {command_id}"))
}

fn element(document: &ProjectDocument) -> Value {
    let document = serde_json::to_value(document).expect("document to JSON");
    document["scenes"][0]["payload"]["tracks"]["main"]["elements"][0].clone()
}

fn revision(document: &ProjectDocument) -> u64 {
    serde_json::to_value(document).expect("document to JSON")["revision"]["counter"]
        .as_u64()
        .expect("revision counter")
}

fn applied_undo_depth(result: &TimelineEditResult) -> Option<usize> {
    match result {
        TimelineEditResult::Applied { history, .. } => history.as_ref().map(|h| h.undo_depth),
        _ => None,
    }
}

async fn setup_keyed_channels(session: &std::sync::Arc<dyn HeadlessSession>) -> (u64, usize) {
    let baseline = session.snapshot().await.expect("baseline").clone();
    let tilt = edit(
        revision(&baseline),
        "seed-tilt",
        animation_payload(
            json!({
                "action": "upsert",
                "time": CAPTURED_TICKS,
                "value": 10,
                "keyframeId": "tilt-key",
                "interpolation": "bezier"
            }),
            descriptor("panorama.tilt", number_value(0.0, 1.0, None)),
            "panorama.tilt",
        ),
    );
    let result = session.execute_edit(tilt).await.expect("seed tilt");
    applied_undo_depth(&result).expect("tilt seed applies");
    let current = session.snapshot().await.expect("after tilt seed");
    let roll = edit(
        revision(&current),
        "seed-roll",
        animation_payload(
            json!({
                "action": "upsert",
                "time": 0,
                "value": 0,
                "keyframeId": "roll-key"
            }),
            descriptor("panorama.roll", number_value(0.0, 1.0, None)),
            "panorama.roll",
        ),
    );
    let result = session.execute_edit(roll).await.expect("seed roll");
    assert!(applied_undo_depth(&result).is_some(), "roll seed applies");
    let current = session.snapshot().await.expect("after roll seed");
    let fov = edit(
        revision(&current),
        "seed-fov",
        animation_payload(
            json!({
                "action": "upsert",
                "time": CAPTURED_TICKS,
                "value": 100,
                "keyframeId": "fov-key",
                "interpolation": "hold"
            }),
            descriptor("panorama.fov", number_value(0.0, 1.0, None)),
            "panorama.fov",
        ),
    );
    let result = session.execute_edit(fov).await.expect("seed fov");
    let depth = applied_undo_depth(&result).expect("fov seed applies");
    (
        revision(&session.snapshot().await.expect("after fov seed")),
        depth,
    )
}

#[tokio::test]
async fn continuous_precision_persists_exact_base_and_keyframe_values_as_one_history() {
    let session = open().await;
    let (revision_after_setup, setup_history_depth) = setup_keyed_channels(&session).await;
    let baseline = session.snapshot().await.expect("baseline snapshot");

    let operations = vec![
        json!({
            "kind": "timeline.edit-animation",
            "payload": animation_payload(
                json!({
                    "action": "property-value",
                    "capturedTime": CAPTURED_TICKS,
                    "value": PAN_EXACT,
                    "keyframeId": "pan-static"
                }),
                descriptor("panorama.pan", number_value(0.0, 1.0, Some("continuous"))),
                "panorama.pan",
            )
        }),
        json!({
            "kind": "timeline.edit-animation",
            "payload": animation_payload(
                json!({
                    "action": "property-value",
                    "capturedTime": CAPTURED_TICKS,
                    "value": OPACITY_EXACT,
                    "keyframeId": "opacity-static"
                }),
                descriptor("opacity", json!({"type":"number","defaultValue":1,"min":0,"max":1,"step":0.01,"precision":"continuous"})),
                "opacity",
            )
        }),
        json!({
            "kind": "timeline.edit-animation",
            "payload": animation_payload(
                json!({
                    "action": "property-value",
                    "capturedTime": CAPTURED_TICKS,
                    "value": TILT_EXACT,
                    "keyframeId": "tilt-key"
                }),
                descriptor("panorama.tilt", number_value(0.0, 1.0, Some("continuous"))),
                "panorama.tilt",
            )
        }),
        json!({
            "kind": "timeline.edit-animation",
            "payload": animation_payload(
                json!({
                    "action": "property-value",
                    "capturedTime": CAPTURED_TICKS,
                    "value": 105.5,
                    "keyframeId": "fov-key"
                }),
                descriptor("panorama.fov", number_value(0.0, 1.0, Some("continuous"))),
                "panorama.fov",
            )
        }),
        json!({
            "kind": "timeline.edit-animation",
            "payload": animation_payload(
                json!({
                    "action": "property-value",
                    "capturedTime": ROLL_CAPTURED_TICKS,
                    "value": ROLL_EXACT,
                    "keyframeId": "roll-new"
                }),
                descriptor("panorama.roll", number_value(0.0, 1.0, Some("continuous"))),
                "panorama.roll",
            )
        }),
    ];
    let result = session
        .execute_edit(batch(revision_after_setup, "precision-batch", operations))
        .await
        .expect("precision batch transport");
    assert!(
        matches!(result, TimelineEditResult::Applied { .. }),
        "continuous batch applies: {result:?}"
    );
    assert_eq!(
        applied_undo_depth(&result),
        Some(setup_history_depth + 1),
        "the whole pose batch is one history entry"
    );

    let applied = session.snapshot().await.expect("applied snapshot");
    let applied_element = element(&applied);
    assert_eq!(applied_element["params"]["panorama.pan"], json!(PAN_EXACT));
    assert_eq!(applied_element["params"]["opacity"], json!(OPACITY_EXACT));
    let tilt_key = &applied_element["animations"]["panorama.tilt"]["keys"][0];
    assert_eq!(tilt_key["id"], json!("tilt-key"));
    assert_eq!(tilt_key["value"], json!(TILT_EXACT));
    assert_eq!(tilt_key["segmentToNext"], json!("bezier"));
    assert_eq!(tilt_key["tangentMode"], json!("flat"));
    let fov_key = &applied_element["animations"]["panorama.fov"]["keys"][0];
    assert_eq!(fov_key["id"], json!("fov-key"));
    assert_eq!(fov_key["value"], json!(105.5));
    assert_eq!(fov_key["segmentToNext"], json!("step"));
    let roll_keys = applied_element["animations"]["panorama.roll"]["keys"]
        .as_array()
        .expect("roll keys");
    let inserted = roll_keys
        .iter()
        .find(|key| key["id"] == json!("roll-new"))
        .expect("new roll key");
    assert_eq!(inserted["value"], json!(ROLL_EXACT));
    assert_eq!(inserted["segmentToNext"], json!("linear"));
    assert_eq!(revision(&applied), revision_after_setup + 1);

    let undo = session.undo_edit().await.expect("undo transport");
    assert!(matches!(undo, TimelineEditResult::Applied { .. }));
    assert_eq!(
        applied_undo_depth(&undo),
        Some(setup_history_depth),
        "undo restores the setup history depth"
    );
    let undone = session.snapshot().await.expect("undo snapshot");
    let mut baseline_without_revision = baseline.clone();
    let undone_without_revision = undone.clone();
    baseline_without_revision.revision = undone_without_revision.revision.clone();
    assert_eq!(
        serde_json::to_value(&undone_without_revision).unwrap(),
        serde_json::to_value(&baseline_without_revision).unwrap(),
        "undo restores the whole scene payload atomically"
    );

    let redo = session.redo_edit().await.expect("redo transport");
    assert!(matches!(redo, TimelineEditResult::Applied { .. }));
    let redone = session.snapshot().await.expect("redo snapshot");
    assert_eq!(element(&redone)["params"]["panorama.pan"], json!(PAN_EXACT));
    assert_eq!(
        element(&redone)["animations"]["panorama.tilt"]["keys"][0]["value"],
        json!(TILT_EXACT)
    );
    session.dispose().await.expect("dispose");
}

#[tokio::test]
async fn default_step_descriptor_still_snaps_fractional_values() {
    let session = open().await;
    let baseline = session.snapshot().await.expect("baseline snapshot");
    let command = edit(
        revision(&baseline),
        "panel-snap",
        animation_payload(
            json!({
                "action": "property-value",
                "capturedTime": CAPTURED_TICKS,
                "value": PAN_EXACT,
                "keyframeId": "panel-static"
            }),
            descriptor("panorama.pan", number_value(0.0, 1.0, None)),
            "panorama.pan",
        ),
    );
    let result = session
        .execute_edit(command)
        .await
        .expect("panel transport");
    assert!(matches!(result, TimelineEditResult::Applied { .. }));
    let applied = session.snapshot().await.expect("applied snapshot");
    assert_eq!(element(&applied)["params"]["panorama.pan"], json!(91.0));
    session.dispose().await.expect("dispose");
}

#[test]
fn malformed_precision_contracts_reject_at_protocol_boundary() {
    for (name, value) in [
        ("unknown-precision", json!({"step": 1, "precision": "fast"})),
        ("non-string-precision", json!({"step": 1, "precision": 7})),
        ("zero-step", json!({"step": 0, "precision": "continuous"})),
        (
            "negative-step",
            json!({"step": -1, "precision": "continuous"}),
        ),
    ] {
        let payload = animation_payload(
            json!({
                "action": "property-value",
                "capturedTime": CAPTURED_TICKS,
                "value": PAN_EXACT,
                "keyframeId": "precision-bad"
            }),
            descriptor("panorama.pan", {
                let mut malformed = json!({"type": "number", "defaultValue": 0});
                for (key, entry) in value.as_object().expect("malformed value").clone() {
                    malformed
                        .as_object_mut()
                        .expect("malformed object")
                        .insert(key, entry);
                }
                malformed
            }),
            "panorama.pan",
        );
        let parsed = parse_timeline_edit_command(&json!({
            "kind": "timeline.edit-animation",
            "commandId": name,
            "expectedRevision": 0,
            "sceneId": "scene-main",
            "payload": payload,
        }));
        assert!(parsed.is_none(), "{name} must reject at protocol parsing");
    }
}
