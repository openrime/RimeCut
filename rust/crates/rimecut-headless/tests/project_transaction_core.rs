use rimecut_headless::{
    canonical_json_string, execute_project_transaction, validate_project_transaction_payload,
    ProjectDocument, ProjectTransactionExecution, ProjectTransactionPayload,
};
use rimecut_headless::{
    reapply_project_document_delta, DocumentDelta, DocumentDeltaDirection, JsonPresence,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const DATE: &str = "2026-10-20T12:34:56.000Z";
fn scene(id: &str, main: bool, order: i64, ticks: i64) -> Value {
    json!({"sceneId":id,"ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,"payloadHash":"old", "refExtra":{"keep":null},"payload":{"id":id,"name":id,"isMain":main,"order":order,"createdAt":DATE,"updatedAt":DATE,"futureScene":[null,{"x":1}],"tracks":{"main":{"id":format!("track-{id}"),"name":"Main Track","type":"video","muted":false,"hidden":false,"elements":if ticks == 0 {json!([])} else {json!([{"id":"unknown","type":"future-kind","startTime":0,"duration":ticks,"opaque":{"keep":true}}])},"trackExtra":7},"overlay":[],"audio":[],"tracksExtra":true},"bookmarks":[]}})
}
fn document() -> ProjectDocument {
    serde_json::from_value(json!({"projectId":"project","schemaVersion":2,"revision":{"counter":7,"hash":"rev"},"metadata":{"title":"Before","createdAtMs":0,"updatedAtMs":0,"host":{"platform":"test","appVersion":"1","hostExtra":true},"metadataExtra":true},"providers":{},"timeline":{"durationMicroseconds":5000000,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2,"timelineExtra":true},"currentSceneId":"a","media":[],"scenes":[scene("a",true,0,600000),scene("b",false,1,0),scene("c",false,2,0)],"documentExtra":{"keep":[null,1]}})).unwrap()
}
fn payload(ops: Value) -> ProjectTransactionPayload {
    serde_json::from_value(json!({"payloadVersion":1,"history":"record","operations":ops})).unwrap()
}
fn changed(doc: ProjectDocument, ops: Value) -> (ProjectDocument, Value) {
    match execute_project_transaction(doc, &payload(ops)).unwrap() {
        ProjectTransactionExecution::Changed { document, delta } => {
            (document, serde_json::to_value(delta).unwrap())
        }
        ProjectTransactionExecution::Unchanged => panic!("expected changed"),
    }
}
fn create(id: &str, main: bool) -> Value {
    json!({"op":"scene.create","sceneId":id,"mainTrackId":"new-track","name":"New","isMain":main,"createdAt":DATE,"updatedAt":DATE})
}
fn hash(value: &Value) -> String {
    hex::encode(Sha256::digest(canonical_json_string(value).as_bytes()))
}

#[test]
fn create_and_activate_preserves_every_unowned_field_and_revision() {
    let input = document();
    let before = serde_json::to_value(&input).unwrap();
    let (output, delta) = changed(
        input,
        json!([create("d",false),{"op":"scene.set-current","sceneId":"d"}]),
    );
    let value = serde_json::to_value(&output).unwrap();
    assert_eq!(value["revision"], before["revision"]);
    assert_eq!(value["documentExtra"], before["documentExtra"]);
    assert_eq!(value["scenes"][0], before["scenes"][0]);
    assert_eq!(value["currentSceneId"], "d");
    let created = &value["scenes"][3];
    assert_eq!(created["payload"]["order"], 3);
    assert_eq!(created["payload"]["tracks"]["main"]["name"], "Main Track");
    assert_eq!(created["payloadHash"], hash(&created["payload"]));
    assert_eq!(delta["changes"].as_array().unwrap().len(), 2);
}
#[test]
fn insert_preserves_wrappers_and_updates_both_owned_hashes() {
    let mut entry = scene("d", false, 999, 0);
    let inner = entry["payload"].take();
    entry["payload"] = json!({"scenePayload":inner,"ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,"payloadHash":"wrapped-old","wrapperExtra":[1,null]});
    let (output, _) = changed(document(), json!([{"op":"scene.insert","scene":entry}]));
    let entry = serde_json::to_value(&output.scenes[3]).unwrap();
    assert_eq!(entry["payload"]["wrapperExtra"], json!([1, null]));
    assert_eq!(entry["payload"]["scenePayload"]["order"], 3);
    assert_eq!(
        entry["payload"]["payloadHash"],
        hash(&entry["payload"]["scenePayload"])
    );
    assert_eq!(entry["payloadHash"], hash(&entry["payload"]));
}
#[test]
fn rename_updates_only_two_inner_fields_and_hash() {
    let before = document();
    let mut expected = serde_json::to_value(&before).unwrap();
    expected["scenes"][1]["payload"]["name"] = json!("");
    expected["scenes"][1]["payload"]["updatedAt"] = json!("2024-02-29T00:00:00Z");
    expected["scenes"][1]["payloadHash"] = json!(hash(&expected["scenes"][1]["payload"]));
    let (output, _) = changed(
        before,
        json!([{"op":"scene.rename","sceneId":"b","name":"","updatedAt":"2024-02-29T00:00:00Z"}]),
    );
    assert_eq!(serde_json::to_value(output).unwrap(), expected);
}
#[test]
fn remove_cleans_all_linked_ids_and_incident_transitions_only_on_main_track() {
    let mut doc = document();
    doc.current_scene_id = Some("b".into());
    let main = &mut doc.scenes[0].payload["tracks"]["main"];
    main["elements"] = json!([{"id":"linked","type":"template-clip","templateId":"b","startTime":0,"duration":1200000},{"id":"linked","type":"future","startTime":0,"duration":600000},{"id":"keep","type":"future","startTime":0,"duration":300000}]);
    main["transitions"] = json!([{"id":"bad","elementAId":"linked","elementBId":"keep"},{"id":"good","elementAId":"keep","elementBId":"keep","extra":true}]);
    let (output, _) = changed(doc, json!([{"op":"scene.remove","sceneIds":["b","c"]}]));
    assert_eq!(output.scenes.len(), 1);
    assert_eq!(output.current_scene_id.as_deref(), Some("a"));
    assert_eq!(output.timeline.duration_us, 2500000);
    assert_eq!(
        output.scenes[0].payload["tracks"]["main"]["elements"],
        json!([{"id":"keep","type":"future","startTime":0,"duration":300000}])
    );
    assert_eq!(
        output.scenes[0].payload["tracks"]["main"]["transitions"],
        json!([{"id":"good","elementAId":"keep","elementBId":"keep","extra":true}])
    );
}
#[test]
fn reorder_uses_negative_splice_indices_and_normalizes_orders() {
    let (out, _) = changed(
        document(),
        json!([{"op":"scene.reorder","fromIndex":-1,"toIndex":-1}]),
    );
    assert_eq!(
        out.scenes
            .iter()
            .map(|s| s.scene_id.as_str())
            .collect::<Vec<_>>(),
        vec!["a", "c", "b"]
    );
    for (i, s) in out.scenes.iter().enumerate() {
        assert_eq!(s.payload["order"], i);
    }
}

#[test]
fn out_of_range_reorder_does_not_sort_stored_scene_references() {
    let mut input = document();
    input.scenes.swap(0, 1);
    let before = serde_json::to_value(&input).unwrap();
    let result = execute_project_transaction(
        input,
        &payload(json!([{"op":"scene.reorder","fromIndex":99,"toIndex":0}])),
    )
    .unwrap();
    assert!(matches!(result, ProjectTransactionExecution::Unchanged));
    assert_eq!(before["scenes"][0]["sceneId"], "b");
    assert_eq!(before["scenes"][1]["sceneId"], "a");
}
#[test]
fn repair_keeps_first_main_and_demotes_later_main_and_fixes_current() {
    let mut doc = document();
    doc.scenes[2].payload["isMain"] = json!(true);
    doc.current_scene_id = Some("missing".into());
    let (out, _) = changed(doc, json!([{"op":"scene.repair"}]));
    assert_eq!(out.scenes[0].payload["isMain"], true);
    assert_eq!(out.scenes[2].payload["isMain"], false);
    assert_eq!(out.current_scene_id.as_deref(), Some("a"));
}
#[test]
fn repair_creates_main_only_when_needed_and_keeps_existing_current() {
    let mut doc = document();
    doc.scenes[0].payload["isMain"] = json!(false);
    let (out, _) = changed(
        doc,
        json!([{"op":"scene.repair","createMain":{"sceneId":"main","mainTrackId":"m","createdAt":DATE,"updatedAt":DATE}}]),
    );
    assert_eq!(out.scenes[0].scene_id, "main");
    assert_eq!(out.scenes[0].payload["name"], "Main Scene");
    assert_eq!(out.current_scene_id.as_deref(), Some("a"));
    assert_eq!(out.timeline.duration_us, 0);
}
#[test]
fn settings_fps_does_not_create_render_and_metadata_is_explicit() {
    let (out, delta) = changed(
        document(),
        json!([{"op":"project.update-settings","updates":{"frameRateNumerator":24}},{"op":"project.update-metadata","updates":{"title":"After","updatedAtMs":99}}]),
    );
    assert!(out.render_settings.is_none());
    assert_eq!(out.timeline.frame_rate_numerator, 24);
    assert_eq!(out.metadata.title, "After");
    assert_eq!(out.metadata.updated_at_ms, 99);
    assert_eq!(delta["changes"].as_array().unwrap().len(), 3);
}
#[test]
fn settings_preserve_options_extras_and_distinguish_null_from_absent() {
    let mut raw = serde_json::to_value(document()).unwrap();
    raw["renderSettings"] = json!({"width":800,"height":600,"background":{"type":"color","color":"black"},"canvasSizeMode":"custom","lastCustomCanvasSize":{"width":3,"height":4,"canvasExtra":true},"renderExtra":{"keep":true},"extensions":{"old":1}});
    let (out, delta) = changed(
        serde_json::from_value(raw).unwrap(),
        json!([{"op":"project.update-settings","updates":{"width":1920,"originalCanvasSize":null,"extensions":{"replacement":null}}}]),
    );
    let out = serde_json::to_value(out).unwrap();
    assert_eq!(out["renderSettings"]["height"], 600);
    assert_eq!(out["renderSettings"]["renderExtra"], json!({"keep":true}));
    assert_eq!(
        out["renderSettings"]["lastCustomCanvasSize"]["canvasExtra"],
        true
    );
    assert!(out["renderSettings"]["originalCanvasSize"].is_null());
    let change = delta["changes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["path"] == "/renderSettings/originalCanvasSize")
        .unwrap();
    assert_eq!(change["before"], json!({"present":false}));
    assert_eq!(change["after"], json!({"present":true,"value":null}));
}
#[test]
fn duplicate_insert_and_net_revert_are_unchanged() {
    let doc = document();
    assert!(matches!(
        execute_project_transaction(
            doc.clone(),
            &payload(json!([{"op":"scene.insert","scene":scene("a",false,99,0)}]))
        )
        .unwrap(),
        ProjectTransactionExecution::Unchanged
    ));
    assert!(matches!(execute_project_transaction(doc,&payload(json!([{"op":"project.update-metadata","updates":{"title":"Temp"}},{"op":"project.update-metadata","updates":{"title":"Before"}}]))).unwrap(),ProjectTransactionExecution::Unchanged));
}
#[test]
fn late_failure_main_protection_and_id_collision_are_atomic_and_indexed() {
    let doc = document();
    let original = serde_json::to_value(&doc).unwrap();
    let err = execute_project_transaction(
        doc.clone(),
        &payload(json!([create("d",false),{"op":"scene.remove","sceneIds":["a"]}])),
    )
    .unwrap_err();
    assert_eq!(err.operation_index, Some(1));
    assert_eq!(serde_json::to_value(doc.clone()).unwrap(), original);
    assert!(
        execute_project_transaction(doc.clone(), &payload(json!([create("b", false)]))).is_err()
    );
    assert!(execute_project_transaction(
        doc,
        &payload(json!([{"op":"scene.set-current","sceneId":"missing"}]))
    )
    .is_err());
}
#[test]
fn strict_payload_validation_rejects_unknown_null_unsafe_and_invalid_dates() {
    let bad = vec![
        json!([]),
        json!([{"op":"scene.set-current","sceneId":"a","extra":true}]),
        json!([{"op":"scene.remove","sceneIds":["a","a"]}]),
        json!([{"op":"scene.reorder","fromIndex":9007199254740992u64,"toIndex":0}]),
        json!([{"op":"project.update-settings","updates":{"width":null}}]),
        json!([{"op":"project.update-settings","updates":{}}]),
        json!([{"op":"project.update-metadata","updates":{"title":null}}]),
        json!([{"op":"scene.rename","sceneId":"a","name":"x","updatedAt":"2023-02-29T00:00:00Z"}]),
        json!([{"op":"scene.repair","createMain":null}]),
        json!([{"op":"project.update-settings","updates":{"background":{"textureHandle":"runtime"}}}]),
    ];
    for operations in bad {
        let value = json!({"payloadVersion":1,"history":"record","operations":operations});
        assert!(
            validate_project_transaction_payload(&value).is_err(),
            "accepted {value}"
        );
        assert!(serde_json::from_value::<ProjectTransactionPayload>(value).is_err());
    }
    let value = json!({"payloadVersion":1,"history":"none","operations":[{"op":"scene.set-current","sceneId":"a"}],"extra":true});
    assert!(validate_project_transaction_payload(&value).is_err());
}
#[test]
fn insertion_rejects_owner_schema_and_inner_id_mismatches() {
    for field in ["ownerFeatureId", "payloadSchemaVersion", "id"] {
        let mut entry = scene("d", false, 0, 0);
        match field {
            "ownerFeatureId" => entry[field] = json!("other"),
            "payloadSchemaVersion" => entry[field] = json!(2),
            _ => entry["payload"][field] = json!("wrong"),
        }
        assert!(validate_project_transaction_payload(&json!({"payloadVersion":1,"history":"record","operations":[{"op":"scene.insert","scene":entry}]})).is_err());
    }
}
#[test]
fn first_scene_duration_rounds_and_finalizer_errors_have_no_leaf_index() {
    let mut doc = document();
    doc.scenes[0].payload["isMain"] = json!(false);
    doc.scenes[0].payload["tracks"]["main"]["elements"][0]["duration"] = json!(1);
    let (out, _) = changed(
        doc,
        json!([{"op":"project.update-metadata","updates":{"title":"new"}}]),
    );
    assert_eq!(out.timeline.duration_us, 8);
    let mut doc = document();
    doc.scenes[0].payload["tracks"]["main"]["elements"][0]["duration"] = json!(9007199254740991i64);
    let error = execute_project_transaction(
        doc,
        &payload(json!([{"op":"project.update-metadata","updates":{"title":"new"}}])),
    )
    .unwrap_err();
    assert_eq!(error.operation_index, None);
}
#[test]
fn operation_count_is_bounded_and_empty_scene_duration_is_zero() {
    let ops = vec![json!({"op":"scene.set-current","sceneId":"a"}); 1025];
    assert!(validate_project_transaction_payload(
        &json!({"payloadVersion":1,"history":"none","operations":ops})
    )
    .is_err());
    let mut doc = document();
    doc.scenes.clear();
    doc.current_scene_id = None;
    let (out, _) = changed(
        doc,
        json!([{"op":"project.update-metadata","updates":{"title":"empty"}}]),
    );
    assert_eq!(out.timeline.duration_us, 0);
}

#[test]
fn wire_bounds_cover_removal_lists_and_new_numeric_extension_values() {
    let ids: Vec<_> = (0..1025).map(|index| format!("scene-{index}")).collect();
    let oversized = json!({"payloadVersion":1,"history":"record","operations":[{"op":"scene.remove","sceneIds":ids}]});
    assert!(validate_project_transaction_payload(&oversized).is_err());
    for value in [json!(9007199254740992_u64), json!(1e100)] {
        let input = json!({"payloadVersion":1,"history":"record","operations":[{"op":"project.update-settings","updates":{"extensions":{"number":value}}}]});
        assert!(validate_project_transaction_payload(&input).is_err());
    }
    for value in [json!(9007199254740991_u64), json!(0.25)] {
        let input = json!({"payloadVersion":1,"history":"record","operations":[{"op":"project.update-settings","updates":{"extensions":{"number":value}}}]});
        assert!(validate_project_transaction_payload(&input).is_ok());
    }
}

#[test]
fn document_delta_replay_preserves_later_navigation_and_timestamp() {
    let (mut edited, delta) = changed(
        document(),
        json!([{"op":"project.update-metadata","updates":{"title":"Edited","updatedAtMs":100}},{"op":"scene.set-current","sceneId":"b"}]),
    );
    edited.current_scene_id = Some("c".into());
    edited.metadata.updated_at_ms = 200;
    let delta: DocumentDelta = serde_json::from_value(delta).unwrap();
    let undone = match reapply_project_document_delta(edited, &delta, DocumentDeltaDirection::Undo)
        .unwrap()
    {
        ProjectTransactionExecution::Changed { document, .. } => document,
        _ => panic!("expected change"),
    };
    assert_eq!(undone.metadata.title, "Before");
    assert_eq!(undone.metadata.updated_at_ms, 200);
    assert_eq!(undone.current_scene_id.as_deref(), Some("c"));
}
#[test]
fn document_delta_replay_preflights_conflicts_and_rejects_unowned_paths() {
    let (mut edited, delta) = changed(
        document(),
        json!([{"op":"project.update-metadata","updates":{"title":"Edited"}}]),
    );
    edited.metadata.title = "Concurrent".into();
    let delta: DocumentDelta = serde_json::from_value(delta).unwrap();
    let error =
        reapply_project_document_delta(edited, &delta, DocumentDeltaDirection::Undo).unwrap_err();
    assert_eq!(error.reason, "history-conflict");
    let forged:DocumentDelta=serde_json::from_value(json!({"changes":[{"path":"/providers","before":{"present":true,"value":{}},"after":{"present":true,"value":{}}}]})).unwrap();
    assert!(
        reapply_project_document_delta(document(), &forged, DocumentDeltaDirection::Undo).is_err()
    );
}
#[test]
fn document_delta_replay_restores_scene_and_nullable_setting_presence() {
    let (edited, delta) = changed(
        document(),
        json!([{"op":"scene.remove","sceneIds":["b"]},{"op":"project.update-settings","updates":{"originalCanvasSize":null}}]),
    );
    let delta: DocumentDelta = serde_json::from_value(delta).unwrap();
    let undone = match reapply_project_document_delta(edited, &delta, DocumentDeltaDirection::Undo)
        .unwrap()
    {
        ProjectTransactionExecution::Changed { document, .. } => document,
        _ => panic!("expected change"),
    };
    assert_eq!(
        serde_json::to_value(undone).unwrap(),
        serde_json::to_value(document()).unwrap()
    );
}
#[test]
fn json_presence_enforces_null_and_absent_invariant() {
    assert_eq!(
        serde_json::to_value(JsonPresence::present(Value::Null)).unwrap(),
        json!({"present":true,"value":null})
    );
    for bad in [
        json!({"present":false,"value":null}),
        json!({"present":true}),
        json!({"present":true,"value":null,"extra":1}),
    ] {
        assert!(serde_json::from_value::<JsonPresence>(bad).is_err());
    }
    assert_eq!(
        serde_json::from_value::<JsonPresence>(json!({"present":true,"value":null})).unwrap(),
        JsonPresence::present(Value::Null)
    );
}
#[test]
fn rename_then_revert_restores_original_hash_and_same_navigation_is_noop() {
    assert!(matches!(execute_project_transaction(document(),&payload(json!([{"op":"scene.rename","sceneId":"b","name":"Temporary","updatedAt":DATE},{"op":"scene.rename","sceneId":"b","name":"b","updatedAt":DATE}]))).unwrap(),ProjectTransactionExecution::Unchanged));
    assert!(matches!(
        execute_project_transaction(
            document(),
            &payload(json!([{"op":"scene.set-current","sceneId":"a"}]))
        )
        .unwrap(),
        ProjectTransactionExecution::Unchanged
    ));
}
