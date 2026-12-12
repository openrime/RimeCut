use compositor::CompositorError;

#[test]
fn missing_texture_keeps_identity_without_claiming_publication_or_retry() {
    let error = CompositorError::MissingTexture {
        texture_id: "opaque-id".into(),
    };
    let wire = serde_json::to_value(error.diagnostic()).unwrap();
    assert_eq!(wire["code"], "missing-texture");
    assert_eq!(wire["textureId"], "opaque-id");
    assert_eq!(wire["retryable"], false);
    assert!(wire.get("publicationState").is_none());
}

#[test]
fn program_error_classification_does_not_depend_on_message() {
    for text in ["old text", "translated or changed message"] {
        let wire = serde_json::to_value(CompositorError::ProgramResource(text.into()).diagnostic())
            .unwrap();
        assert_eq!(wire["code"], "program-resource-failed");
        assert_eq!(wire["retryable"], false);
    }
}
