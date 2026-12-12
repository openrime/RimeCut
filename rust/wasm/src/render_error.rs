use wasm_bindgen::JsValue;

thread_local! {
    static ERROR_SEQUENCE: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

pub fn to_js_value(error: compositor::CompositorError, operation: &str) -> JsValue {
    let sequence = ERROR_SEQUENCE.with(|sequence| {
        let next = sequence.get().wrapping_add(1);
        sequence.set(next);
        next
    });
    let diagnostic = error.diagnostic();
    // An actual JS Error preserves readable String(error) consumers while
    // stable own fields remain available to structured observers.
    let object = js_sys::Error::new(&diagnostic.message);
    let values = [
        ("code", JsValue::from_str(diagnostic.code)),
        ("message", JsValue::from_str(&diagnostic.message)),
        ("retryable", JsValue::FALSE),
        ("operation", JsValue::from_str(operation)),
        // Local to this WASM module; not a decoder generation or native epoch.
        ("requestId", JsValue::from_str(&format!("wasm-{sequence}"))),
    ];
    for (key, value) in values {
        let _ = js_sys::Reflect::set(&object, &JsValue::from_str(key), &value);
    }
    if let Some(texture_id) = diagnostic.texture_id {
        let _ = js_sys::Reflect::set(
            &object,
            &JsValue::from_str("textureId"),
            &JsValue::from_str(&texture_id),
        );
    }
    object.into()
}
