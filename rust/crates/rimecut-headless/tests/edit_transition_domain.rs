use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, InMemoryEngineOptions,
    ProjectDocument, SessionOpenOptions, TimelineEditResult,
};
use rimecut_timeline::{execute_edit_on_document, EditExecOutcome};
use serde_json::{json, Value};

fn clip(id: &str, kind: &str, start: i64, duration: i64) -> Value {
    json!({"id":id,"type":kind,"name":id,"startTime":start,"duration":duration,
        "trimStart":0,"trimEnd":0,"mediaId":"media","sourceDuration":960000,
        "params":{"opaque":{"keep":[true,null]}},"vendor":{"element":id},
        "animations":{"opacity":{"keys":[{"id":"key","time":0,"value":1}]}}})
}
fn transition(id: &str, kind: &str, a: &str, b: &str) -> Value {
    json!({"id":id,"type":kind,"elementAId":a,"elementBId":b,"duration":18000,
        "params":{"old":{"nested":[1,true,null]}},"enabled":false,"vendor":{"transition":id}})
}
fn document() -> Value {
    let main = json!({"id":"main","name":"Main","type":"video","vendor":{"track":true},
        "elements":[clip("c","template-clip",48000,24000),clip("a","video",0,24000),clip("b","image",24000,24000)],
        "transitions":[transition("t","fade","a","b")]});
    let overlay = json!({"id":"overlay","type":"video","name":"Overlay",
        "elements":[clip("oa","video",0,24000),clip("ob","image",24000,24000)],
        "transitions":[transition("t","fade","oa","ob")]});
    let gauge = json!({"id":"graphic","type":"graphic","elements":[{"id":"g","type":"gauge","startTime":0,"duration":72000,"vendor":{"gauge":[null,true,{"unknown":4}]}}]});
    let tracks =
        json!({"main":main,"overlay":[overlay,gauge],"audio":[],"vendor":{"container":[1,2]}});
    let payload = json!({"id":"s","name":"Transition scene","isMain":true,"order":0,"bookmarks":[],
        "tracks":tracks,"vendor":{"scene":true},"animations":{"opaque":{"keep":true}}});
    let scene = json!({"sceneId":"s","ownerFeatureId":"rimecut.timeline","payloadSchemaVersion":1,
        "payloadHash":"0".repeat(64),"payload":{"scenePayload":payload,"vendor":{"wrapper":"keep"}}});
    json!({"projectId":"transition-acceptance","schemaVersion":2,"revision":{"counter":0,"hash":"0".repeat(64)},
        "metadata":{"title":"Transitions","createdAtMs":0,"updatedAtMs":0,"host":{"platform":"test","appVersion":"0.5.0"}},
        "providers":{},"timeline":{"durationMicroseconds":4000000,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2},"scenes":[scene]})
}
fn scene(doc: &Value) -> &Value {
    &doc["scenes"][0]["payload"]["scenePayload"]
}
fn scene_mut(doc: &mut Value) -> &mut Value {
    &mut doc["scenes"][0]["payload"]["scenePayload"]
}
fn target() -> Value {
    json!({"mode":"exact","sourceTrackId":"main","transitionId":"t"})
}
fn command(action: &str, fields: Value) -> Value {
    let mut payload = json!({"payloadVersion":1,"action":action});
    payload
        .as_object_mut()
        .expect("payload")
        .extend(fields.as_object().expect("fields").clone());
    json!({"kind":"timeline.edit-transition","commandId":"transition","expectedRevision":0,"sceneId":"s","payload":payload})
}
fn apply_fields() -> Value {
    json!({"transitionId":"host-stable","type":"wipe","params":{"default":{"nested":[null,true,0.25]}},
        "duration":36000,"selection":[],"playheadTime":48000,"existingPolicy":"change-type"})
}
fn add_fields() -> Value {
    json!({"sourceTrackId":"main","elementAId":"a","elementBId":"c","transitionId":"host-stable",
        "type":"wipe","params":{"default":{"nested":[null,true,0.25]}},"duration":36000})
}
fn new_transition(a: &str, b: &str) -> Value {
    json!({"id":"host-stable","type":"wipe","elementAId":a,"elementBId":b,"duration":36000,
        "params":{"default":{"nested":[null,true,0.25]}},"enabled":true})
}
fn applied(doc: &Value, raw: &Value) -> Value {
    let before = doc.clone();
    let typed = parse_timeline_edit_command(raw).expect("strict transition schema");
    assert_eq!(typed.kind_tag(), raw["kind"].as_str().expect("kind"));
    assert_eq!(typed.command_id(), "transition");
    assert_eq!(typed.expected_revision(), 0);
    assert_eq!(typed.scene_id(), "s");
    assert_eq!(typed.merge_key(), None);
    assert!(typed.records_history());
    let wire = serde_json::to_value(typed).expect("serialize");
    assert_eq!(wire, *raw);
    let result = match execute_edit_on_document(doc, &wire) {
        EditExecOutcome::Applied {
            scene_id,
            scene_payload,
        } => {
            assert_eq!(scene_id, "s");
            scene_payload
        }
        other => panic!("expected applied transition: {other:?}"),
    };
    assert_eq!(*doc, before);
    result
}
fn rejected(doc: &Value, raw: &Value, reason: &str, detail: Option<&str>) {
    let before = doc.clone();
    match execute_edit_on_document(doc, raw) {
        EditExecOutcome::Rejected(error) => {
            assert_eq!(error.reason, reason, "{error:?}");
            if let Some(detail) = detail {
                assert_eq!(error.detail, detail);
            }
        }
        other => panic!("expected rejection: {other:?}"),
    }
    assert_eq!(*doc, before);
}

#[test]
fn six_actions_have_independent_full_raw_scene_oracles() {
    let doc = document();
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"]
        .as_array_mut()
        .expect("list")
        .push(new_transition("a", "c"));
    assert_eq!(applied(&doc, &command("add", add_fields())), expected);
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"]
        .as_array_mut()
        .expect("list")
        .push(new_transition("b", "c"));
    assert_eq!(applied(&doc, &command("apply", apply_fields())), expected);
    for (action, fields, field, value) in [
        (
            "change-type",
            json!({"target":target(),"type":"iris","params":{"complete":[null,{"x":true}]}}),
            "type",
            json!("iris"),
        ),
        (
            "set-duration",
            json!({"target":target(),"duration":1,"policy":"direct"}),
            "duration",
            json!(1),
        ),
        (
            "set-params",
            json!({"target":target(),"params":{"complete":[null,{"x":true}]}}),
            "params",
            json!({"complete":[null,{"x":true}]}),
        ),
    ] {
        let mut expected = scene(&doc).clone();
        expected["tracks"]["main"]["transitions"][0][field] = value;
        if action == "change-type" {
            expected["tracks"]["main"]["transitions"][0]["params"] = fields["params"].clone();
        }
        assert_eq!(applied(&doc, &command(action, fields)), expected);
    }
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"] = json!([]);
    assert_eq!(
        applied(&doc, &command("remove", json!({"target":target()}))),
        expected
    );
}

#[test]
fn exact_updates_all_same_ids_on_only_source_track_and_validates_every_record() {
    let mut doc = document();
    let duplicate = scene(&doc)["tracks"]["main"]["transitions"][0].clone();
    scene_mut(&mut doc)["tracks"]["main"]["transitions"]
        .as_array_mut()
        .expect("list")
        .push(duplicate);
    let mut expected = scene(&doc).clone();
    for item in expected["tracks"]["main"]["transitions"]
        .as_array_mut()
        .expect("list")
    {
        item["params"] = json!({"replaced":true});
    }
    let raw = command(
        "set-params",
        json!({"target":target(),"params":{"replaced":true}}),
    );
    assert_eq!(applied(&doc, &raw), expected);
    scene_mut(&mut doc)["tracks"]["main"]["transitions"][1]["enabled"] = json!("invalid");
    rejected(&doc, &raw, "payload-invalid", None);
}

#[test]
fn first_match_uses_stored_order_without_global_exact_priority_and_casefolds_type() {
    let mut doc = document();
    scene_mut(&mut doc)["tracks"]["main"]["transitions"] = json!([
        transition("prefix-first", "CrossDissolve", "a", "b"),
        transition("prefix", "other", "b", "c")
    ]);
    for query in ["prefix", "DISSOLVE"] {
        let mut expected = scene(&doc).clone();
        expected["tracks"]["main"]["transitions"]
            .as_array_mut()
            .expect("list")
            .remove(0);
        assert_eq!(
            applied(
                &doc,
                &command(
                    "remove",
                    json!({"target":{"mode":"first-match","query":query}})
                )
            ),
            expected
        );
    }
    scene_mut(&mut doc)["tracks"]["main"]["transitions"] = json!([]);
    let mut expected = scene(&doc).clone();
    expected["tracks"]["overlay"][0]["transitions"] = json!([]);
    assert_eq!(
        applied(
            &doc,
            &command(
                "remove",
                json!({"target":{"mode":"first-match","query":"FADE"}})
            )
        ),
        expected
    );
}

#[test]
fn automatic_selection_sorts_stably_uses_first_selection_and_last_uses_previous() {
    let mut doc = document();
    scene_mut(&mut doc)["tracks"]["main"]["transitions"] = json!([]);
    for (selection, a, b) in [
        (
            json!([{"trackId":"main","elementId":"a"},{"trackId":"main","elementId":"c"}]),
            "a",
            "b",
        ),
        (json!([{"trackId":"main","elementId":"c"}]), "b", "c"),
    ] {
        let mut fields = apply_fields();
        fields["selection"] = selection;
        let mut expected = scene(&doc).clone();
        expected["tracks"]["main"]["transitions"] = json!([new_transition(a, b)]);
        assert_eq!(applied(&doc, &command("apply", fields)), expected);
    }
    scene_mut(&mut doc)["tracks"]["main"]["elements"] = json!([
        clip("b", "image", 0, 24000),
        clip("a", "video", 0, 24000),
        clip("c", "image", 48000, 24000)
    ]);
    let mut fields = apply_fields();
    fields["selection"] = json!([{"trackId":"main","elementId":"b"}]);
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"] = json!([new_transition("b", "a")]);
    assert_eq!(applied(&doc, &command("apply", fields)), expected);
}

#[test]
fn automatic_playhead_ties_keep_first_track_and_pair_and_do_not_bridge_barriers() {
    let mut doc = document();
    scene_mut(&mut doc)["tracks"]["main"]["transitions"] = json!([]);
    let mut fields = apply_fields();
    fields["playheadTime"] = json!(36000);
    fields["selection"] =
        json!([{"trackId":"missing","elementId":"missing"},{"trackId":"main","elementId":"c"}]);
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"] = json!([new_transition("a", "b")]);
    assert_eq!(applied(&doc, &command("apply", fields)), expected);
    scene_mut(&mut doc)["tracks"]["main"]["elements"] = json!([
        clip("a", "video", 0, 24000),
        clip("barrier", "gauge", 24000, 24000),
        clip("c", "video", 48000, 24000)
    ]);
    scene_mut(&mut doc)["tracks"]["overlay"][0]["elements"] = json!([]);
    rejected(
        &doc,
        &command("apply", apply_fields()),
        "element-not-found",
        Some("transition pair not found"),
    );
}

#[test]
fn automatic_existing_pair_policies_preserve_identity_and_explicit_add_appends() {
    let doc = document();
    let mut fields = apply_fields();
    fields["selection"] = json!([{"trackId":"main","elementId":"a"}]);
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"][0]["type"] = json!("wipe");
    expected["tracks"]["main"]["transitions"][0]["params"] = fields["params"].clone();
    assert_eq!(applied(&doc, &command("apply", fields.clone())), expected);
    fields["existingPolicy"] = json!("reject-different");
    rejected(
        &doc,
        &command("apply", fields.clone()),
        "payload-invalid",
        Some("transition already exists"),
    );
    fields["type"] = json!("fade");
    rejected(
        &doc,
        &command("apply", fields),
        "payload-invalid",
        Some("transition type unchanged"),
    );
    let mut fields = add_fields();
    fields["elementBId"] = json!("b");
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"]
        .as_array_mut()
        .expect("list")
        .push(new_transition("a", "b"));
    assert_eq!(applied(&doc, &command("add", fields)), expected);
}

#[test]
fn duration_policies_round_and_use_current_spans_with_short_clip_minimum_winning() {
    let doc = document();
    for (policy, proposal, duration) in [
        ("direct", json!(1), 1),
        ("properties", json!(1.2), 12000),
        ("properties", json!(2400000.6), 2400001),
        ("drag", json!(999999.8), 24000),
        ("drag", json!(18000.6), 18001),
        ("drag", json!(-9.7), 12000),
    ] {
        let mut expected = scene(&doc).clone();
        expected["tracks"]["main"]["transitions"][0]["duration"] = json!(duration);
        assert_eq!(
            applied(
                &doc,
                &command(
                    "set-duration",
                    json!({"target":target(),"duration":proposal,"policy":policy})
                )
            ),
            expected
        );
    }
    let mut short = doc;
    scene_mut(&mut short)["tracks"]["main"]["elements"][1]["duration"] = json!(900);
    let mut expected = scene(&short).clone();
    expected["tracks"]["main"]["transitions"][0]["duration"] = json!(12000);
    assert_eq!(
        applied(
            &short,
            &command(
                "set-duration",
                json!({"target":target(),"duration":999999.5,"policy":"drag"})
            )
        ),
        expected
    );
}

#[test]
fn strict_action_fields_target_selection_and_portability_reject_before_publication() {
    let doc = document();
    for raw in [
        command(
            "remove",
            json!({"target":{"mode":"exact","sourceTrackId":"main","transitionId":"t","query":"x"}}),
        ),
        command(
            "remove",
            json!({"target":{"mode":"first-match","query":"t","sourceTrackId":"main"}}),
        ),
        command("remove", json!({"target":target(),"params":{}})),
        command(
            "set-duration",
            json!({"target":target(),"duration":1.5,"policy":"direct"}),
        ),
        command(
            "set-duration",
            json!({"target":target(),"duration":9007199254740992_u64,"policy":"drag"}),
        ),
        command(
            "set-params",
            json!({"target":target(),"params":{"nested":{"nativeHandle":"opaque"}}}),
        ),
        command(
            "set-params",
            json!({"target":target(),"params":{"nested":["data:video/mp4;base64,AA"]}}),
        ),
        command(
            "set-params",
            json!({"target":target(),"params":{"nested":{"pixels":[]}}}),
        ),
    ] {
        assert!(parse_timeline_edit_command(&raw).is_none(), "{raw}");
        rejected(&doc, &raw, "payload-invalid", None);
    }
    let mut fields = apply_fields();
    fields["selection"] = json!([{"trackId":"main","elementId":"a","extra":true}]);
    assert!(parse_timeline_edit_command(&command("apply", fields)).is_none());
    for (key, value) in [
        ("sourceTrackId", json!("graphic")),
        ("elementBId", json!("a")),
        ("elementBId", json!("oa")),
        ("transitionId", json!("t")),
    ] {
        let mut fields = add_fields();
        fields[key] = value;
        let before = doc.clone();
        assert!(matches!(
            execute_edit_on_document(&doc, &command("add", fields)),
            EditExecOutcome::Rejected(_)
        ));
        assert_eq!(doc, before);
    }
}

#[test]
fn legacy_optional_transition_fields_and_all_opaque_metadata_survive_targeted_edits() {
    let mut doc = document();
    let transition = scene_mut(&mut doc)["tracks"]["main"]["transitions"][0]
        .as_object_mut()
        .expect("transition");
    transition.remove("enabled");
    transition.remove("params");
    let mut expected = scene(&doc).clone();
    expected["tracks"]["main"]["transitions"][0]["duration"] = json!(18000);
    assert_eq!(
        applied(
            &doc,
            &command(
                "set-duration",
                json!({"target":target(),"duration":18000,"policy":"direct"})
            )
        ),
        expected
    );
}

#[tokio::test]
async fn session_unchanged_missing_and_late_batch_failures_leave_no_revision_or_history() {
    let doc = document();
    let seed: ProjectDocument = serde_json::from_value(doc.clone()).expect("project");
    let engine = create_timeline_engine(InMemoryEngineOptions::default());
    let session = engine
        .open_session(SessionOpenOptions {
            document: seed,
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let before = session.snapshot().await.expect("snapshot");
    let unchanged = command(
        "change-type",
        json!({"target":target(),"type":"fade","params":{}}),
    );
    let missing = command(
        "remove",
        json!({"target":{"mode":"first-match","query":"absent"}}),
    );
    let batch = json!({"kind":"timeline.batch","commandId":"late-batch","expectedRevision":0,"sceneId":"s","payload":{"payloadVersion":1,"operations":[
        {"kind":"timeline.edit-transition","payload":command("set-params",json!({"target":target(),"params":{"changed":true}}))["payload"].clone()},
        {"kind":"timeline.edit-transition","payload":missing["payload"].clone()}
    ]}});
    for raw in [unchanged, missing, batch] {
        assert!(matches!(
            session
                .execute_edit(parse_timeline_edit_command(&raw).expect("parse"))
                .await
                .expect("execute"),
            TimelineEditResult::Failed { .. }
        ));
        assert_eq!(
            serde_json::to_value(session.snapshot().await.expect("snapshot")).expect("json"),
            serde_json::to_value(&before).expect("json")
        );
    }
    assert!(!matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(
        session.snapshot().await.expect("snapshot").revision.counter,
        before.revision.counter
    );
}

#[tokio::test]
async fn session_stable_host_identity_survives_undo_redo_and_reopen() {
    let doc = document();
    let engine = create_timeline_engine(InMemoryEngineOptions::default());
    let session = engine
        .open_session(SessionOpenOptions {
            document: serde_json::from_value(doc.clone()).expect("project"),
            user_providers: Default::default(),
        })
        .await
        .expect("open");
    let raw = command("add", add_fields());
    assert!(matches!(
        session
            .execute_edit(parse_timeline_edit_command(&raw).expect("parse"))
            .await
            .expect("execute"),
        TimelineEditResult::Applied { .. }
    ));
    let mut expected = doc["scenes"][0]["payload"].clone();
    expected["scenePayload"]["tracks"]["main"]["transitions"]
        .as_array_mut()
        .expect("list")
        .push(new_transition("a", "c"));
    assert_eq!(
        session.snapshot().await.expect("snapshot").scenes[0].payload,
        expected
    );
    assert!(matches!(
        session.undo_edit().await.expect("undo"),
        TimelineEditResult::Applied { .. }
    ));
    assert_eq!(
        session.snapshot().await.expect("snapshot").scenes[0].payload,
        doc["scenes"][0]["payload"]
    );
    assert!(matches!(
        session.redo_edit().await.expect("redo"),
        TimelineEditResult::Applied { .. }
    ));
    let saved = session.snapshot().await.expect("snapshot");
    assert_eq!(saved.scenes[0].payload, expected);
    let reopened = engine
        .open_session(SessionOpenOptions {
            document: saved,
            user_providers: Default::default(),
        })
        .await
        .expect("reopen");
    assert_eq!(
        reopened.snapshot().await.expect("snapshot").scenes[0].payload,
        expected
    );
}
