use rimecut_headless::{ProjectCanvasSizeMode, ProjectDocument, ProjectRenderSettings};
use serde_json::{json, Value};

#[test]
fn document_envelopes_round_trip_unknown_fields_and_nullable_canvas_sizes() {
    let value = json!({
        "projectId":"p", "schemaVersion":1, "revision":{"counter":0,"hash":"h"},
        "metadata":{"title":"t","createdAtMs":1,"updatedAtMs":1,"host":{"platform":"x","appVersion":"1","hostExtra":null},"metaExtra":[1]},
        "providers":{"cap":{"providerId":"id","capabilityVersion":"v1","providerExtra":true}},
        "timeline":{"durationMicroseconds":0,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2,"timelineExtra":{"x":1}},
        "renderSettings":{"width":1920,"height":1080,"background":{},"originalCanvasSize":null,"lastCustomCanvasSize":{"width":1280,"height":720,"canvasExtra":null},"canvasSizeMode":"custom","extensions":{"x":null},"renderExtra":false},
        "currentSceneId":"s","media":[{"mediaId":"m","descriptorVersion":1,"metadata":{},"mediaExtra":"e"}],
        "scenes":[{"sceneId":"s","ownerFeatureId":"f","payloadSchemaVersion":1,"payloadHash":"h","payload":{},"sceneExtra":null}],"documentExtra":[null]
    });
    let document: ProjectDocument = serde_json::from_value(value.clone()).unwrap();
    assert!(matches!(
        document.render_settings.as_ref().unwrap().canvas_size_mode,
        Some(ProjectCanvasSizeMode::Custom)
    ));
    let round_trip = serde_json::to_value(document).unwrap();
    assert_eq!(round_trip, value);
}

#[test]
fn render_settings_distinguish_missing_and_null_canvas_sizes() {
    let base = json!({"width":1,"height":1,"background":{}});
    let missing: ProjectRenderSettings = serde_json::from_value(base.clone()).unwrap();
    assert!(missing.original_canvas_size.is_none());
    let mut explicit = base;
    explicit["originalCanvasSize"] = Value::Null;
    let explicit: ProjectRenderSettings = serde_json::from_value(explicit).unwrap();
    assert!(matches!(explicit.original_canvas_size, Some(None)));
}

#[test]
fn revision_rejects_unknown_authority_fields() {
    assert!(serde_json::from_value::<rimecut_headless::ProjectRevision>(
        json!({"counter":0,"hash":"h","extra":null})
    )
    .is_err());
}
