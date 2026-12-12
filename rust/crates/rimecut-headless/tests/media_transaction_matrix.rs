//! Public SDK v2 media transactions, fixed independent documents and strict WASM evidence.
use rimecut_headless::{
    create_timeline_engine, HeadlessEngine, HeadlessSession, InMemoryEngineOptions, ProjectCommand,
    ProjectDocument, ProjectTransactionPayload, SessionOpenOptions,
};
use serde_json::{json, Value};
use std::sync::Arc;
fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../packages/api/__tests__/fixtures/media-transaction-matrix.json"
    ))
    .unwrap()
}
async fn open(document: &Value) -> Arc<dyn HeadlessSession> {
    create_timeline_engine(InMemoryEngineOptions::default())
        .open_session(SessionOpenOptions {
            document: serde_json::from_value::<ProjectDocument>(document.clone()).unwrap(),
            user_providers: Default::default(),
        })
        .await
        .unwrap()
}
async fn snapshot(session: &Arc<dyn HeadlessSession>) -> Value {
    serde_json::to_value(session.snapshot().await.unwrap()).unwrap()
}
fn content(mut document: Value) -> Value {
    document.as_object_mut().unwrap().remove("revision");
    document
}
fn command(payload: &Value, id: &str, revision: u64) -> ProjectCommand {
    serde_json::from_value(json!({"kind":"project.transaction","commandId":id,"expectedRevision":revision,"payload":payload})).unwrap()
}
#[tokio::test]
async fn public_media_transactions_match_eleven_fixed_documents_and_export_native_evidence() {
    let fixture = fixture();
    let cases = fixture["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 11);
    let mut evidence = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let name = case["name"].as_str().unwrap();
        let session = open(&case["inputDocument"]).await;
        let before = snapshot(&session).await;
        assert_eq!(before, case["inputDocument"], "{name}: ingress");
        let parser = serde_json::from_value::<ProjectTransactionPayload>(case["payload"].clone());
        assert_eq!(
            parser.is_ok(),
            case["parserAccepts"].as_bool().unwrap(),
            "{name}: parser"
        );
        let tx = command(
            &case["payload"],
            &format!("media-matrix-{index}"),
            before["revision"]["counter"].as_u64().unwrap(),
        );
        let result = serde_json::to_value(session.apply(tx.clone()).await.unwrap()).unwrap();
        assert_eq!(result["status"], case["status"], "{name}: {result}");
        let applied = snapshot(&session).await;
        assert_eq!(
            content(applied.clone()),
            content(case["expectedDocument"].clone()),
            "{name}: independent full document"
        );
        let changed = case["status"] == "applied";
        assert_eq!(
            applied["revision"]["counter"].as_u64().unwrap(),
            before["revision"]["counter"].as_u64().unwrap() + u64::from(changed)
        );
        if !changed {
            assert_eq!(applied, before, "{name}: failed atomicity");
        }
        let cached = serde_json::to_value(session.apply(tx.clone()).await.unwrap()).unwrap();
        assert_eq!(cached, result, "{name}: replay acknowledgment");
        assert_eq!(snapshot(&session).await, applied);
        let mut entry = json!({"name":name,"result":result,"cached":cached,"applied":applied});
        if changed {
            assert_eq!(result["history"]["undoDepth"], 1);
            assert_eq!(result["history"]["redoDepth"], 0);
            let undo_result = serde_json::to_value(session.undo_edit().await.unwrap()).unwrap();
            assert_eq!(
                undo_result["status"], "applied",
                "{name}: undo {undo_result}"
            );
            let undone = snapshot(&session).await;
            assert_eq!(
                content(undone.clone()),
                content(before.clone()),
                "{name}: full media/scene undo"
            );
            let redo_result = serde_json::to_value(session.redo_edit().await.unwrap()).unwrap();
            assert_eq!(
                redo_result["status"], "applied",
                "{name}: redo {redo_result}"
            );
            let redone = snapshot(&session).await;
            assert_eq!(
                content(redone.clone()),
                content(applied.clone()),
                "{name}: full media/scene redo"
            );
            assert_eq!(
                redone["revision"]["counter"].as_u64().unwrap(),
                before["revision"]["counter"].as_u64().unwrap() + 3
            );
            entry["undoResult"] = undo_result;
            entry["undone"] = undone;
            entry["redoResult"] = redo_result;
            entry["redone"] = redone;
        } else {
            let empty = serde_json::to_value(session.undo_edit().await.unwrap()).unwrap();
            assert_eq!(
                empty["status"], "failed",
                "{name}: failure creates no history"
            );
        }
        let fresh = open(&applied).await;
        assert_eq!(
            snapshot(&fresh).await,
            applied,
            "{name}: durable snapshot reopen"
        );
        fresh.dispose().await.unwrap();
        session.dispose().await.unwrap();
        evidence.push(entry);
    }
    if let Some(path) = std::env::var_os("RIMECUT_MEDIA_TRANSACTION_NATIVE_MATRIX") {
        std::fs::write(path, serde_json::to_vec_pretty(&evidence).unwrap()).unwrap();
    }
}
#[tokio::test]
async fn failed_media_transaction_id_is_retryable_and_success_cache_preserves_live_history() {
    let fixture = fixture();
    let good = &fixture["cases"][0];
    let session = open(&good["inputDocument"]).await;
    let before = snapshot(&session).await;
    let bad = json!({"payloadVersion":2,"history":"record","operations":[{"op":"media.remove","mediaIds":["missing"]}]});
    let failed = serde_json::to_value(
        session
            .apply(command(&bad, "retry-media", 0))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(failed["status"], "failed");
    assert_eq!(snapshot(&session).await, before);
    let valid = command(&good["payload"], "retry-media", 0);
    let applied = serde_json::to_value(session.apply(valid.clone()).await.unwrap()).unwrap();
    assert_eq!(applied["status"], "applied");
    let undone = serde_json::to_value(session.undo_edit().await.unwrap()).unwrap();
    assert_eq!(undone["status"], "applied");
    let live = snapshot(&session).await;
    let replay = serde_json::to_value(session.apply(valid).await.unwrap()).unwrap();
    assert_eq!(replay, applied);
    assert_eq!(
        snapshot(&session).await,
        live,
        "cached reply cannot rewind media membership"
    );
    let mut different = good["payload"].clone();
    different["operations"][0]["media"]["mediaId"] = json!("different");
    let conflict = serde_json::to_value(
        session
            .apply(command(
                &different,
                "retry-media",
                live["revision"]["counter"].as_u64().unwrap(),
            ))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(conflict["status"], "failed");
    assert_eq!(snapshot(&session).await, live);
    let stale = serde_json::to_value(
        session
            .apply(command(&different, "stale-media", 0))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(stale["status"], "failed");
    assert_eq!(snapshot(&session).await, live);
    session.dispose().await.unwrap();
}
