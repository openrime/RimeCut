use rimecut_headless::{
    create_timeline_engine, HeadlessEngine, InMemoryEngineOptions, ProjectCommand,
    SessionOpenOptions,
};
use serde_json::{json, Value};
fn seed() -> Value {
    json!({"projectId":"fps-import","schemaVersion":2,"revision":{"counter":0,"hash":"0".repeat(64)},"metadata":{"title":"FPS","createdAtMs":0,"updatedAtMs":0,"host":{"platform":"test","appVersion":"0.5.0"}},"providers":{},"media":[],"scenes":[],"timeline":{"durationMicroseconds":0,"frameRateNumerator":30,"frameRateDenominator":1,"sampleRate":48000,"channels":2}})
}
#[tokio::test]
async fn imported_video_fps_uses_shared_rational_policy_and_one_atomic_history_unit() {
    for (fps, numerator, denominator) in [
        (59.94, 60000, 1001),
        (47.5, 95, 2),
        (120.0, 120, 1),
        (24.0, 30, 1),
    ] {
        let session = create_timeline_engine(InMemoryEngineOptions::default())
            .open_session(SessionOpenOptions {
                document: serde_json::from_value(seed()).unwrap(),
                user_providers: Default::default(),
            })
            .await
            .unwrap();
        let command:ProjectCommand=serde_json::from_value(json!({"kind":"project.transaction","commandId":"import","expectedRevision":0,"payload":{"payloadVersion":2,"history":"record","operations":[{"op":"media.import","media":{"mediaId":"video","descriptorVersion":1,"metadata":{"type":"video","fps":fps}}}]}})).unwrap();
        let result = serde_json::to_value(session.apply(command).await.unwrap()).unwrap();
        assert_eq!(result["status"], "applied");
        assert_eq!(result["history"]["undoDepth"], 1);
        let after = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        assert_eq!(after["timeline"]["frameRateNumerator"], numerator);
        assert_eq!(after["timeline"]["frameRateDenominator"], denominator);
        assert_eq!(after["media"].as_array().unwrap().len(), 1);
        assert_eq!(
            serde_json::to_value(session.undo_edit().await.unwrap()).unwrap()["status"],
            "applied"
        );
        let before = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        assert_eq!(before["timeline"]["frameRateNumerator"], 30);
        assert_eq!(before["timeline"]["frameRateDenominator"], 1);
        assert_eq!(before["media"], json!([]));
        assert_eq!(
            serde_json::to_value(session.redo_edit().await.unwrap()).unwrap()["status"],
            "applied"
        );
        let replay = serde_json::to_value(session.snapshot().await.unwrap()).unwrap();
        assert_eq!(replay["timeline"], after["timeline"]);
        assert_eq!(replay["media"], after["media"]);
        session.dispose().await.unwrap();
    }
}
#[test]
fn media_fps_normalization_rejects_invalid_and_preserves_standard_fractional_rates() {
    for fps in [f64::NAN, f64::INFINITY, 0.0, -1.0, f64::MAX] {
        assert!(time::FrameRate::from_media_fps(fps).is_err());
    }
    assert_eq!(
        time::FrameRate::from_media_fps(23.976).unwrap(),
        time::FrameRate::FPS_23_976
    );
    assert_eq!(
        time::FrameRate::from_media_fps(29.97).unwrap(),
        time::FrameRate::FPS_29_97
    );
    assert_eq!(
        time::FrameRate::from_media_fps(47.5).unwrap(),
        time::FrameRate::new(95, 2)
    );
}
