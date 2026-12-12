use rimecut_headless::{parse_project_file, serialize_project_file, EngineErrorCode};
use serde_json::{json, Value};

fn bundle() -> Value {
    json!({"bundleVersion":1,"document":{
        "projectId":"project-file", "schemaVersion":2,
        "revision":{"counter":4,"hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
        "metadata":{"title":"Film","createdAtMs":0,"updatedAtMs":0,"host":{"platform":"web","appVersion":"1.2.3"}},
        "providers":{"runtime.media.codec/v1":{"providerId":"org.example.codec","capabilityVersion":"v1","config":{"vendorData":{"keep":true}}}},
        "timeline":{"durationMicroseconds":0,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2},
        "media":[{"mediaId":"clip","descriptorVersion":1,"metadata":{"name":"clip.mp4","size":12},"source":{"version":1,"kind":"native-path","locator":"C:/private/clip.mp4"}}],
        "scenes":[{"sceneId":"scene","ownerFeatureId":"example.timeline","payloadSchemaVersion":1,"payloadHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","payload":{"unknown":{"keep":42}}}],
        "futureEnvelope":{"keep":"yes"}
    }})
}

#[test]
fn project_file_roundtrip_preserves_unknown_envelopes_and_authored_providers() {
    let input = bundle();
    let document = parse_project_file(&input.to_string()).expect("valid bundle");
    let text = serialize_project_file(&document, true).expect("local file");
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), input);
    assert_eq!(text, serialize_project_file(&document, true).unwrap());
}

#[test]
fn sharing_removes_source_locators_without_mutating_the_snapshot() {
    let input = bundle();
    let document = parse_project_file(&input.to_string()).unwrap();
    let shared: Value =
        serde_json::from_str(&serialize_project_file(&document, false).unwrap()).unwrap();
    assert!(shared["document"]["media"][0].get("source").is_none());
    assert_eq!(shared["document"]["scenes"], input["document"]["scenes"]);
    assert_eq!(
        shared["document"]["providers"],
        input["document"]["providers"]
    );
    assert_eq!(serde_json::to_value(document).unwrap(), input["document"]);
}

#[test]
fn future_schema_is_rejected_before_decoding_its_unknown_shape() {
    let error =
        parse_project_file(r#"{"bundleVersion":1,"document":{"schemaVersion":999}}"#).unwrap_err();
    assert_eq!(error.code, EngineErrorCode::ProjectSchemaOutdated);
    assert_eq!(error.detail["schemaVersion"], 999);
}

#[test]
fn rejects_bad_bundle_sources_and_media_bytes() {
    for mutate in [
        |v: &mut Value| {
            v["bundleVersion"] = json!(2);
        },
        |v: &mut Value| {
            v["document"]["media"][0]["source"]["version"] = json!(2);
        },
        |v: &mut Value| {
            v["document"]["media"][0]["source"]["locator"] = json!("");
        },
        |v: &mut Value| {
            v["document"]["media"][0]["source"]["kind"] = json!("unknown");
        },
        |v: &mut Value| {
            v["document"]["media"][0]["source"]["locator"] = json!("relative.mp4");
        },
        |v: &mut Value| {
            v["document"]["revision"]["counter"] = json!(9_007_199_254_740_992u64);
        },
        |v: &mut Value| {
            v["document"]["providers"] =
                json!({"invalid":{"providerId":"example","capabilityVersion":"v1"}});
        },
        |v: &mut Value| {
            v["document"]["media"][0]["metadata"]["bytes"] = json!([1, 2, 3]);
        },
        |v: &mut Value| {
            v["document"]["media"][0]["metadata"]["url"] = json!("data:video/mp4;base64,AAAA");
        },
    ] {
        let mut input = bundle();
        mutate(&mut input);
        assert_eq!(
            parse_project_file(&input.to_string()).unwrap_err().code,
            EngineErrorCode::ProjectSchemaInvalid
        );
    }
}

#[test]
fn sharing_rejects_private_paths_in_unknown_metadata_without_erasing_it() {
    let mut input = bundle();
    input["document"]["media"][0]["metadata"]["absolutePath"] = json!("C:/Users/private/clip.mp4");
    let document = parse_project_file(&input.to_string()).unwrap();
    assert_eq!(
        serialize_project_file(&document, false).unwrap_err().code,
        EngineErrorCode::ProjectSchemaInvalid
    );
    assert!(serialize_project_file(&document, true).is_ok());
}

#[test]
fn sharing_rejects_windows_drive_relative_and_case_insensitive_uri_locators() {
    for locator in [
        "C:relative\\clip.mp4",
        "FILE:///C:/Users/private/clip.mp4",
        "CONTENT://provider/private/clip.mp4",
    ] {
        let mut input = bundle();
        input["document"]["scenes"][0]["payload"]["vendorLocator"] = json!(locator);
        let document = parse_project_file(&input.to_string()).unwrap();
        assert_eq!(
            serialize_project_file(&document, false).unwrap_err().code,
            EngineErrorCode::ProjectSchemaInvalid,
            "{locator}"
        );
        assert!(
            serialize_project_file(&document, true).is_ok(),
            "opt-in preserves {locator}"
        );
    }
}

#[test]
fn existing_bare_document_input_remains_readable() {
    assert!(parse_project_file(&bundle()["document"].to_string()).is_ok());
}

#[test]
fn rejects_invalid_owned_envelopes() {
    let cases = [
        ("/revision/hash", json!("authored")),
        ("/revision/hash", json!("A".repeat(64))),
        ("/metadata/host/platform", json!("cli")),
        ("/metadata/host/appVersion", json!("test")),
        ("/metadata/host/appVersion", json!("1.2.3+")),
        ("/metadata/createdAtMs", json!(9_007_199_254_740_992u64)),
        ("/metadata/updatedAtMs", json!(9_007_199_254_740_992u64)),
        ("/timeline/channels", json!(33)),
        ("/timeline/channels", json!(0)),
        ("/scenes/0/sceneId", json!("")),
        ("/scenes/0/ownerFeatureId", json!("Example..timeline")),
        ("/scenes/0/payloadSchemaVersion", json!(0)),
        ("/scenes/0/payloadHash", json!("opaque")),
        ("/scenes/0/payloadHash", json!("f".repeat(63))),
        ("/scenes/0/payload", json!(42)),
        ("/scenes/0/payload", json!([])),
        ("/scenes/0/payload", Value::Null),
        ("/media/0/descriptorVersion", json!(0)),
        ("/media/0/source", Value::Null),
        (
            "/providers/runtime.media.codec~1v1/providerId",
            json!("example"),
        ),
        (
            "/providers/runtime.media.codec~1v1/providerId",
            json!("org.Example"),
        ),
        (
            "/providers/runtime.media.codec~1v1/capabilityVersion",
            json!("1"),
        ),
        ("/providers/runtime.media.codec~1v1/config", json!([])),
        ("/providers/runtime.media.codec~1v1/config", Value::Null),
    ];
    for (pointer, value) in cases {
        let mut input = bundle();
        *input["document"].pointer_mut(pointer).unwrap() = value;
        assert_eq!(
            parse_project_file(&input.to_string()).unwrap_err().code,
            EngineErrorCode::ProjectSchemaInvalid,
            "{pointer}"
        );
    }
    for (key, value) in [
        ("renderSettings", Value::Null),
        ("currentSceneId", Value::Null),
        (
            "renderSettings",
            json!({"width":0,"height":1,"background":{}}),
        ),
        (
            "renderSettings",
            json!({"width":1,"height":0,"background":{}}),
        ),
        (
            "renderSettings",
            json!({"width":1,"height":1,"background":[]}),
        ),
        (
            "renderSettings",
            json!({"width":1,"height":1,"background":{},"originalCanvasSize":{"width":0,"height":1}}),
        ),
        (
            "renderSettings",
            json!({"width":1,"height":1,"background":{},"lastCustomCanvasSize":{"width":1,"height":0}}),
        ),
        (
            "renderSettings",
            json!({"width":1,"height":1,"background":{},"canvasSizeMode":null}),
        ),
        (
            "renderSettings",
            json!({"width":1,"height":1,"background":{},"extensions":null}),
        ),
    ] {
        let mut input = bundle();
        input["document"][key] = value;
        assert_eq!(
            parse_project_file(&input.to_string()).unwrap_err().code,
            EngineErrorCode::ProjectSchemaInvalid,
            "{key}"
        );
    }
}

#[test]
fn accepts_boundary_values_and_future_descriptors_offline_without_interpreting_payloads() {
    let mut input = bundle();
    let doc = &mut input["document"];
    doc["revision"]["counter"] = json!(9_007_199_254_740_991u64);
    doc["metadata"]["createdAtMs"] = json!(9_007_199_254_740_991u64);
    doc["metadata"]["updatedAtMs"] = json!(9_007_199_254_740_991u64);
    doc["timeline"]["channels"] = json!(32);
    doc["media"][0]["descriptorVersion"] = json!(2);
    doc["media"][0].as_object_mut().unwrap().remove("source");
    doc["renderSettings"] = json!({
        "width":1,"height":4294967295u32,"background":{"vendor": [null,42]},
        "originalCanvasSize":null,"lastCustomCanvasSize":{"width":4294967295u32,"height":1},
        "canvasSizeMode":"custom","extensions":{"anything": [false, null]}
    });
    doc["scenes"][0]["payload"] =
        json!({"ownerFeatureId":42,"payloadSchemaVersion":0,"nested":[null, false, "anything"]});
    doc["providers"]["runtime.media.codec/v1"]["config"] =
        json!({"providerId":42,"nested":[null,3]});
    for platform in ["web", "macos", "windows", "linux", "ios", "android"] {
        for version in ["0.0.0", "1.2.3-alpha.1", "1.2.3+build.4"] {
            input["document"]["metadata"]["host"] =
                json!({"platform":platform,"appVersion":version});
            let document = parse_project_file(&input.to_string()).unwrap();
            let output: Value =
                serde_json::from_str(&serialize_project_file(&document, true).unwrap()).unwrap();
            assert_eq!(output, input);
        }
    }
    input["document"]["timeline"]["channels"] = json!(1);
    assert!(parse_project_file(&input.to_string()).is_ok());
}

#[test]
fn serializer_enforces_owned_envelopes_for_typed_documents() {
    let mut document = parse_project_file(&bundle().to_string()).unwrap();
    document.scenes[0].payload = json!(42);
    assert_eq!(
        serialize_project_file(&document, true).unwrap_err().code,
        EngineErrorCode::ProjectSchemaInvalid
    );
}
