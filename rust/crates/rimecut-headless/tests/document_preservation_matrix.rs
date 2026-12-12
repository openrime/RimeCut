//! End-to-end document-envelope preservation through the public SDK.
use rimecut_headless::{
    create_timeline_engine, parse_timeline_edit_command, HeadlessEngine, HeadlessSession,
    InMemoryEngineOptions, ProjectCommand, ProjectCommandKind, ProjectDocument, SessionOpenOptions,
    TimelineEditCommand, TimelineEditResult,
};
use serde_json::{json, Value};
use std::sync::Arc;
fn fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/document-preservation-matrix.json"
    )))
    .expect("matrix")
}
async fn open(d: Value) -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: serde_json::from_value::<ProjectDocument>(d).expect("document ingress"),
            user_providers: Default::default(),
        })
        .await
        .expect("production SDK")
}
fn canon(v: &Value) -> String {
    rimecut_timeline::payload::canonical_json_string(v)
}
fn no_rev(mut d: Value) -> Value {
    d.as_object_mut().unwrap().remove("revision");
    d
}
fn cmd(kind: &str, payload: Value, id: &str, revision: u64) -> ProjectCommand {
    ProjectCommand {
        kind: match kind {
            "project.update-settings" => ProjectCommandKind::ProjectUpdateSettings,
            "project.update-metadata" => ProjectCommandKind::ProjectUpdateMetadata,
            "project.set-provider" => ProjectCommandKind::ProjectSetProvider,
            _ => panic!("unknown command"),
        },
        command_id: id.into(),
        expected_revision: revision,
        payload,
    }
}
fn edit(kind: &str, payload: Value, id: &str, revision: u64) -> TimelineEditCommand {
    parse_timeline_edit_command(&json!({"kind":kind,"commandId":id,"expectedRevision":revision,"sceneId":"scene-main","payload":payload})).unwrap()
}
async fn snapshot(s: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(s.snapshot().await.unwrap()).unwrap()
}
async fn apply(s: &Arc<dyn HeadlessSession>, kind: &str, payload: Value, id: &str) -> Value {
    let rev = s.snapshot().await.unwrap().revision.counter;
    serde_json::to_value(s.apply(cmd(kind, payload, id, rev)).await.unwrap()).unwrap()
}

#[tokio::test]
async fn production_sdk_matches_all_fixed_full_document_oracles_and_history() {
    let f = fixture();
    let mut evidence = Vec::new();
    for (i, c) in f["cases"].as_array().unwrap().iter().enumerate() {
        let name = c["name"].as_str().unwrap();
        let s = open(c["inputDocument"].clone()).await;
        let before = snapshot(&s).await;
        assert_eq!(
            canon(&before),
            canon(&c["inputDocument"]),
            "{name}: typed ingress"
        );
        let rev = before["revision"]["counter"].as_u64().unwrap();
        let kind = c["kind"].as_str().unwrap();
        let applied = if kind.starts_with("timeline.") {
            let r = s
                .execute_edit(edit(
                    kind,
                    c["payload"].clone(),
                    &format!("matrix-{i}"),
                    rev,
                ))
                .await
                .unwrap();
            if c["status"] == "applied" {
                assert!(
                    matches!(r, TimelineEditResult::Applied { .. }),
                    "{name}: {r:?}"
                )
            } else {
                assert!(
                    matches!(r, TimelineEditResult::Failed { .. }),
                    "{name}: {r:?}"
                )
            }
            snapshot(&s).await
        } else {
            let r = apply(&s, kind, c["payload"].clone(), &format!("matrix-{i}")).await;
            assert_eq!(r["status"], c["status"], "{name}");
            snapshot(&s).await
        };
        assert_eq!(
            canon(&no_rev(applied.clone())),
            canon(&no_rev(c["expectedDocument"].clone())),
            "{name}: complete independent raw oracle"
        );
        if c["status"] == "applied" {
            if kind.starts_with("timeline.") {
                s.undo_edit().await.unwrap();
                let undone = snapshot(&s).await;
                assert_eq!(
                    canon(&no_rev(undone.clone())),
                    canon(&no_rev(before.clone())),
                    "{name}: undo"
                );
                s.redo_edit().await.unwrap();
                let redone = snapshot(&s).await;
                assert_eq!(
                    canon(&no_rev(redone.clone())),
                    canon(&no_rev(applied.clone())),
                    "{name}: redo"
                );
                evidence
                    .push(json!({"name":name,"applied":applied,"undone":undone,"redone":redone}));
            } else {
                evidence.push(json!({"name":name,"applied":applied}));
            }
        } else {
            assert_eq!(canon(&applied), canon(&before), "{name}: atomic rejection");
            evidence.push(json!({"name":name,"applied":applied}));
        }
        s.dispose().await.unwrap();
    }
    if let Some(path) = std::env::var_os("RIMECUT_DOCUMENT_NATIVE_MATRIX") {
        std::fs::write(path, serde_json::to_vec_pretty(&evidence).unwrap())
            .expect("native evidence")
    }
}

#[tokio::test]
async fn revision_closed_and_unknown_project_settings_rejected() {
    let f = fixture();
    for case in f["invalidRevisions"].as_array().unwrap() {
        let mut document = f["seed"].clone();
        document["revision"] = case["revision"].clone();
        assert!(
            serde_json::from_value::<ProjectDocument>(document).is_err(),
            "invalid revision accepted: {}",
            case["name"]
        );
    }
    let mut document = f["seed"].clone();
    document["revision"]["hash"] = json!("");
    assert!(serde_json::from_value::<ProjectDocument>(document).is_ok());
    let s = open(fixture()["seed"].clone()).await;
    let before = snapshot(&s).await;
    let r = apply(
        &s,
        "project.update-settings",
        json!({"futureSetting":true}),
        "unknown-setting",
    )
    .await;
    assert_eq!(r["status"], "failed");
    assert_eq!(canon(&snapshot(&s).await), canon(&before));
}

#[test]
fn raw_json_ingress_serializes_every_envelope_before_opening() {
    for case in fixture()["cases"].as_array().unwrap() {
        let raw = &case["inputDocument"];
        let typed: ProjectDocument = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(canon(&serde_json::to_value(typed).unwrap()), canon(raw));
    }
    // Serde enforces u32 shape, not runtime positive-canvas command policy.
    let mut raw = fixture()["seed"].clone();
    raw["renderSettings"]["width"] = json!(0);
    assert!(serde_json::from_value::<ProjectDocument>(raw.clone()).is_ok());
    raw["renderSettings"]["width"] = json!(-1);
    assert!(serde_json::from_value::<ProjectDocument>(raw).is_err());
    let mut raw = fixture()["seed"].clone();
    raw["renderSettings"]["extensions"] = json!([]);
    assert!(serde_json::from_value::<ProjectDocument>(raw).is_err());
}

#[tokio::test]
async fn duplicate_media_import_rejects_without_losing_existing_reference_extras() {
    let session = open(fixture()["seed"].clone()).await;
    let before = snapshot(&session).await;
    let result = session.apply(ProjectCommand {
        kind: ProjectCommandKind::ProjectImportMedia,
        command_id: "duplicate-media".into(), expected_revision: 0,
        payload: json!({"mediaId":"source-media","descriptorVersion":2,"metadata":{"replacement":true}}),
    }).await.unwrap();
    assert_eq!(serde_json::to_value(result).unwrap()["status"], "failed");
    assert_eq!(canon(&snapshot(&session).await), canon(&before));
    session.dispose().await.unwrap();
}
