use rimecut_headless::{fork_project_document, ProjectDocument, ProjectForkIdentity};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn seed() -> Value {
    serde_json::from_str::<Value>(include_str!(
        "../../../../packages/api/__tests__/fixtures/project-transaction-matrix.json"
    ))
    .unwrap()["seed"]
        .clone()
}
fn identity(project_id: &str) -> ProjectForkIdentity {
    ProjectForkIdentity {
        project_id: project_id.into(),
        title: "Duplicate".into(),
        created_at_ms: 123,
        updated_at_ms: 124,
    }
}

#[test]
fn fork_retains_all_feature_envelopes_and_resets_identity_and_revision() {
    let source = seed();
    let document: ProjectDocument = serde_json::from_value(source.clone()).unwrap();
    let fork = fork_project_document(document, identity("duplicate-id")).unwrap();
    let value = serde_json::to_value(&fork).unwrap();
    let mut expected = source;
    expected["projectId"] = json!("duplicate-id");
    expected["metadata"]["title"] = json!("Duplicate");
    expected["metadata"]["createdAtMs"] = json!(123);
    expected["metadata"]["updatedAtMs"] = json!(124);
    expected.as_object_mut().unwrap().remove("revision");
    let hash = hex::encode(Sha256::digest(
        rimecut_headless::canonical_json_string(&expected).as_bytes(),
    ));
    expected["revision"] = json!({"counter":0,"hash":hash});
    assert_eq!(value, expected);
    assert_eq!(value["scenes"], seed()["scenes"]);
}

#[test]
fn fork_rejects_alias_identity_and_nonportable_timestamps() {
    let source: ProjectDocument = serde_json::from_value(seed()).unwrap();
    assert!(fork_project_document(source.clone(), identity("")).is_err());
    assert!(fork_project_document(source.clone(), identity(&source.project_id)).is_err());
    let mut invalid = identity("duplicate-id");
    invalid.updated_at_ms = 9_007_199_254_740_992;
    assert!(fork_project_document(source, invalid).is_err());
}
