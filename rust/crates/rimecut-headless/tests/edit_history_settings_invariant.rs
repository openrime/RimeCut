use rimecut_headless::{EditHistory, EditHistoryEntry, EngineErrorCode, HistoryEntry};

fn entry(
    before_settings: Option<serde_json::Value>,
    after_settings: Option<serde_json::Value>,
    merge_key: Option<&str>,
) -> EditHistoryEntry {
    EditHistoryEntry {
        undo_token: "token".into(),
        command_ids: vec!["cmd".into()],
        scene_id: "scene".into(),
        before: serde_json::json!({}),
        after: serde_json::json!({}),
        related_before: None,
        related_after: None,
        before_settings,
        after_settings,
        merge_key: merge_key.map(str::to_owned),
        group_label: None,
    }
}

#[test]
fn malformed_incoming_settings_are_rejected_without_panicking_or_mutating_history() {
    let mut history = EditHistory::default();
    history
        .push(entry(
            Some(serde_json::json!({"opacity": 1})),
            Some(serde_json::json!({"opacity": 1})),
            Some("gesture"),
        ))
        .expect("first history entry");
    let before = history.peek_undo().cloned();
    let result = history.push(entry(
        Some(serde_json::json!([])),
        Some(serde_json::json!({"opacity": 0.5})),
        Some("gesture"),
    ));

    let error = result.expect_err("non-object history settings must be rejected");
    assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
    assert_eq!(
        history.peek_undo().map(HistoryEntry::undo_token),
        before.as_ref().map(HistoryEntry::undo_token)
    );
    let Some(HistoryEntry::Scene(retained)) = history.peek_undo() else {
        panic!("scene history expected");
    };
    assert_eq!(
        retained.before_settings,
        Some(serde_json::json!({"opacity": 1}))
    );
    assert_eq!(
        retained.after_settings,
        Some(serde_json::json!({"opacity": 1}))
    );
}

#[test]
fn malformed_initial_settings_are_rejected_before_entering_history() {
    let mut history = EditHistory::default();
    let error = history
        .push(entry(
            Some(serde_json::json!([])),
            Some(serde_json::json!({"opacity": 1})),
            Some("gesture"),
        ))
        .expect_err("non-object before_settings must be rejected before storing");
    assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
    assert!(history.peek_undo().is_none());

    let error = history
        .push(entry(
            Some(serde_json::json!({"opacity": 1})),
            Some(serde_json::json!([])),
            Some("gesture"),
        ))
        .expect_err("non-object after_settings must be rejected before storing");
    assert_eq!(error.code, EngineErrorCode::ProjectCommandRejected);
    assert!(history.peek_undo().is_none());
}
