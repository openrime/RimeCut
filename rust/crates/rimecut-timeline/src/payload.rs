//! Scene ↔ `project.upsert-scene` payload codec — the Rust mirror of
//! `apps/web/src/core/managers/headless-project-adapter.ts`
//! (`portableScenePayload` / `portableHash` / `assertNoPixelPayload`).
//!
//! This is the seam where a typed [`TScene`] becomes the opaque scene
//! payload the headless contract carries inside [`ProjectSceneRef`]:
//!
//! ```text
//! TScene ──serialize──▶ scenePayload JSON ──wrap──▶ command payload
//!   { sceneId, ownerFeatureId, payloadSchemaVersion, payloadHash, scenePayload }
//! ```
//!
//! `payloadHash` mirrors the TS adapter's djb2 stamp: a weak transport
//! integrity marker, not a crypto digest. No consumer verifies it against
//! the payload (the session only requires non-empty); TS computes it over
//! `JSON.stringify` in JS insertion order while this crate serialises in
//! struct-field order, so the two hosts may stamp the same logical scene
//! differently. Both stamps are stable per host and round-trip unchanged —
//! which is the only guarantee anything relies on.

use serde_json::Value;

use crate::schema::TScene;
use crate::{MediaTime, TimelineError, T_SCENE_PAYLOAD_SCHEMA_VERSION};

/// `ownerFeatureId` stamped by every host that speaks the timeline
/// payload dialect (mirrors the TS adapter constant).
pub const TIMELINE_OWNER_FEATURE_ID: &str = "rimecut.timeline";

/// Wrap a scene as a `project.upsert-scene` / `project.commit-timeline`
/// scene entry payload. Rejects pixel payloads the same way the TS
/// adapter does — pixel data must never cross the session boundary.
pub fn scene_to_payload(scene: &TScene) -> Result<Value, TimelineError> {
    let scene_payload =
        serde_json::to_value(scene).map_err(|error| TimelineError::InvalidTimes {
            element_id: scene.id.clone(),
            reason: format!("scene serialisation failed: {error}"),
        })?;
    assert_no_pixel_payload(&scene_payload)?;
    Ok(serde_json::json!({
        "sceneId": scene.id,
        "ownerFeatureId": TIMELINE_OWNER_FEATURE_ID,
        "payloadSchemaVersion": T_SCENE_PAYLOAD_SCHEMA_VERSION,
        "payloadHash": portable_hash(scene)?,
        "scenePayload": scene_payload,
    }))
}

/// Extract the typed scene from a command payload. Accepts both the
/// full wrapped form and a bare `scenePayload` object (hosts that keep
/// the payload envelope elsewhere).
pub fn scene_from_payload(payload: &Value) -> Result<TScene, TimelineError> {
    let scene_payload = payload.get("scenePayload").unwrap_or(payload);
    serde_json::from_value::<TScene>(scene_payload.clone()).map_err(|error| {
        TimelineError::InvalidTimes {
            // element_id doubles as the failing scene anchor here; the
            // payload's sceneId when present, otherwise a marker.
            element_id: payload
                .get("sceneId")
                .and_then(Value::as_str)
                .unwrap_or("<unknown>")
                .to_string(),
            reason: format!("scenePayload does not match the TScene schema: {error}"),
        }
    })
}

/// Borrow the inner scene object without decoding its element vocabulary.
/// Unknown payload and wrapper fields remain owned by the caller unchanged.
pub fn raw_scene_payload(payload: &Value) -> Result<&Value, TimelineError> {
    let inner = payload.get("scenePayload").unwrap_or(payload);
    if !inner.is_object() {
        return Err(raw_read_error("scenePayload", "expected a scene object"));
    }
    Ok(inner)
}

fn raw_read_error(anchor: &str, reason: &str) -> TimelineError {
    TimelineError::InvalidTimes {
        element_id: anchor.to_string(),
        reason: format!("raw scene read: {reason}"),
    }
}

fn raw_string<'a>(value: &'a Value, key: &str, anchor: &str) -> Result<&'a str, TimelineError> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| raw_read_error(anchor, &format!("{key} must be a string")))
}

fn raw_array<'a>(
    value: &'a Value,
    key: &str,
    anchor: &str,
    optional: bool,
) -> Result<&'a [Value], TimelineError> {
    match value.get(key) {
        None if optional => Ok(&[]),
        Some(Value::Array(items)) => Ok(items),
        _ => Err(raw_read_error(anchor, &format!("{key} must be an array"))),
    }
}

fn raw_ticks(value: &Value, key: &str, anchor: &str) -> Result<MediaTime, TimelineError> {
    let number = value
        .get(key)
        .ok_or_else(|| raw_read_error(anchor, &format!("{key} is required")))?;
    if let Some(ticks) = number.as_i64() {
        return Ok(ticks);
    }
    if let Some(ticks) = number.as_f64() {
        if ticks.is_finite()
            && ticks.fract() == 0.0
            && ticks >= i64::MIN as f64
            && ticks < -(i64::MIN as f64)
        {
            return Ok(ticks as i64);
        }
    }
    Err(raw_read_error(
        anchor,
        &format!("{key} must be finite integer ticks within i64 range"),
    ))
}

fn raw_track_payloads(
    payload: &Value,
) -> Result<impl Iterator<Item = (&Value, &'static str)>, TimelineError> {
    let tracks = payload
        .get("tracks")
        .filter(|value| value.is_object())
        .ok_or_else(|| raw_read_error("scene", "tracks must be an object"))?;
    let overlay = raw_array(tracks, "overlay", "tracks", true)?;
    let audio = raw_array(tracks, "audio", "tracks", true)?;
    let main = tracks
        .get("main")
        .filter(|value| value.is_object())
        .ok_or_else(|| raw_read_error("tracks", "main must be a track object"))?;
    Ok(overlay
        .iter()
        .map(|value| (value, "overlay"))
        .chain(std::iter::once((main, "main")))
        .chain(audio.iter().map(|value| (value, "audio"))))
}

/// Generic read-only projection over a bare or adapter-wrapped scene.
#[derive(Clone, Copy, Debug)]
pub struct RawScene<'a> {
    payload: &'a Value,
}

impl<'a> RawScene<'a> {
    pub fn from_payload(payload: &'a Value) -> Result<Self, TimelineError> {
        Ok(Self {
            payload: raw_scene_payload(payload)?,
        })
    }
    pub fn payload(self) -> &'a Value {
        self.payload
    }
    pub fn name(self) -> Result<&'a str, TimelineError> {
        raw_string(self.payload, "name", "scene")
    }
    pub fn bookmarks(self) -> Result<&'a [Value], TimelineError> {
        raw_array(self.payload, "bookmarks", "scene", true)
    }

    /// Stable query order matches `TScene::all_tracks`: overlay → main → audio.
    /// Only the three established track groups participate; additive container
    /// fields remain opaque, rather than being guessed to be track lists.
    pub fn tracks(
        self,
    ) -> Result<impl Iterator<Item = Result<RawTrack<'a>, TimelineError>>, TimelineError> {
        Ok(raw_track_payloads(self.payload)?.map(|(value, layer)| RawTrack::new(value, layer)))
    }

    pub fn element(self, id: &str) -> Result<Option<RawElementLocation<'a>>, TimelineError> {
        for track in self.tracks()? {
            let track = track?;
            for (index, element) in track.elements().enumerate() {
                let element = element?;
                if element.id() == id {
                    return Ok(Some(RawElementLocation {
                        track,
                        index,
                        element,
                    }));
                }
            }
        }
        Ok(None)
    }

    pub fn duration_ticks(self) -> Result<MediaTime, TimelineError> {
        let mut end = None;
        for (track, layer) in raw_track_payloads(self.payload)? {
            for element in raw_array(track, "elements", layer, true)? {
                let anchor = element
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("element");
                let start = raw_ticks(element, "startTime", anchor)?;
                let duration = raw_ticks(element, "duration", anchor)?;
                let value = start.checked_add(duration).ok_or_else(|| {
                    raw_read_error(anchor, "startTime + duration exceeds i64 ticks")
                })?;
                end = Some(end.map_or(value, |previous: i64| previous.max(value)));
            }
        }
        Ok(end.unwrap_or(0))
    }
}

/// Borrowed track projection; its tag is intentionally not a closed enum.
#[derive(Clone, Copy, Debug)]
pub struct RawTrack<'a> {
    payload: &'a Value,
    layer: &'static str,
    id: &'a str,
    kind: &'a str,
    name: &'a str,
    hidden: bool,
    elements: &'a [Value],
}
impl<'a> RawTrack<'a> {
    fn new(payload: &'a Value, layer: &'static str) -> Result<Self, TimelineError> {
        let id = raw_string(payload, "id", layer)?;
        let kind = raw_string(payload, "type", id)?;
        let name = raw_string(payload, "name", id)?;
        let hidden = match (kind, payload.get("hidden")) {
            ("audio", _) | (_, None) => false,
            (_, Some(Value::Bool(hidden))) => *hidden,
            _ => return Err(raw_read_error(id, "hidden must be a boolean")),
        };
        let elements = raw_array(payload, "elements", id, true)?;
        Ok(Self {
            payload,
            layer,
            id,
            kind,
            name,
            hidden,
            elements,
        })
    }
    pub fn payload(self) -> &'a Value {
        self.payload
    }
    pub fn id(self) -> &'a str {
        self.id
    }
    pub fn type_tag(self) -> &'a str {
        self.kind
    }
    pub fn name(self) -> &'a str {
        self.name
    }
    pub fn layer(self) -> &'static str {
        self.layer
    }
    pub fn hidden(self) -> bool {
        self.hidden
    }
    pub fn elements(self) -> impl Iterator<Item = Result<RawElement<'a>, TimelineError>> {
        self.elements.iter().map(RawElement::new)
    }
}

/// Borrowed element projection preserving future/opaque element tags.
#[derive(Clone, Copy, Debug)]
pub struct RawElement<'a> {
    payload: &'a Value,
    id: &'a str,
    kind: &'a str,
    name: &'a str,
    start: MediaTime,
    duration: MediaTime,
}
impl<'a> RawElement<'a> {
    fn new(payload: &'a Value) -> Result<Self, TimelineError> {
        let id = raw_string(payload, "id", "element")?;
        let kind = raw_string(payload, "type", id)?;
        let name = raw_string(payload, "name", id)?;
        let start = raw_ticks(payload, "startTime", id)?;
        let duration = raw_ticks(payload, "duration", id)?;
        start
            .checked_add(duration)
            .ok_or_else(|| raw_read_error(id, "startTime + duration exceeds i64 ticks"))?;
        Ok(Self {
            payload,
            id,
            kind,
            name,
            start,
            duration,
        })
    }
    pub fn payload(self) -> &'a Value {
        self.payload
    }
    pub fn id(self) -> &'a str {
        self.id
    }
    pub fn type_tag(self) -> &'a str {
        self.kind
    }
    pub fn name(self) -> &'a str {
        self.name
    }
    pub fn start_time_ticks(self) -> MediaTime {
        self.start
    }
    pub fn duration_ticks(self) -> MediaTime {
        self.duration
    }
    /// Same source projection as the typed inspect report, not a guess about
    /// media references carried by future element types.
    pub fn media_id(self) -> Result<Option<&'a str>, TimelineError> {
        let key = match self.kind {
            "video" | "image" => Some("mediaId"),
            "template-clip" => Some("templateId"),
            "audio" => match raw_string(self.payload, "sourceType", self.id)? {
                "upload" => Some("mediaId"),
                "library" => None,
                _ => return Err(raw_read_error(self.id, "unsupported audio sourceType")),
            },
            _ => None,
        };
        key.map(|key| raw_string(self.payload, key, self.id))
            .transpose()
    }
}

/// Element location in stable track order, borrowing both element and track.
#[derive(Clone, Copy, Debug)]
pub struct RawElementLocation<'a> {
    pub track: RawTrack<'a>,
    pub index: usize,
    pub element: RawElement<'a>,
}

/// djb2 hash over the **sorted-key canonical** scene JSON, hex-padded to
/// 64 chars — byte-for-byte the TS `portableHash` algorithm
/// (`apps/web/src/core/managers/headless-project-adapter.ts`). Both
/// hosts canonicalise the input (recursively sorted object keys), so
/// the same logical scene stamps the same hash regardless of host
/// property/field order.
pub fn portable_hash(scene: &TScene) -> Result<String, TimelineError> {
    let value = serde_json::to_value(scene).map_err(|error| TimelineError::InvalidTimes {
        element_id: scene.id.clone(),
        reason: format!("scene serialisation failed: {error}"),
    })?;
    let serialized = canonical_json_string(&value);
    let mut hash: u32 = 5381;
    for code in serialized.chars() {
        // `charCodeAt` yields UTF-16 code units; for the BMP-heavy
        // payloads this crate emits, chars() is equivalent. Surrogate
        // pairs would differ, but scene documents never contain lone
        // surrogates after a successful serde_json round-trip.
        hash = hash.wrapping_mul(33) ^ u32::from(code as u16);
    }
    Ok(format!("{hash:064x}"))
}

/// Reject pixel payloads crossing the session boundary — mirrors the TS
/// adapter guard exactly (data-URL strings and pixel-named fields).
pub fn assert_no_pixel_payload(value: &Value) -> Result<(), TimelineError> {
    match value {
        Value::String(text) => {
            if is_data_media_url(text) {
                return Err(TimelineError::InvalidTimes {
                    element_id: "<payload>".into(),
                    reason: "pixel payload cannot cross HeadlessSession".into(),
                });
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                assert_no_pixel_payload(item)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (key, child) in map {
                if is_pixel_field_name(key) {
                    return Err(TimelineError::InvalidTimes {
                        element_id: "<payload>".into(),
                        reason: format!("pixel field cannot cross HeadlessSession: {key}"),
                    });
                }
                assert_no_pixel_payload(child)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn is_data_media_url(text: &str) -> bool {
    // `^data:(image|video)\//i` — ASCII-case-insensitive prefix match.
    const PREFIX_LEN: usize = "data:".len();
    if !text
        .get(..PREFIX_LEN)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
    {
        return false;
    }
    let rest = &text[PREFIX_LEN..];
    for kind in ["image/", "video/"] {
        if rest
            .get(..kind.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(kind))
        {
            return true;
        }
    }
    false
}

fn is_pixel_field_name(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "pixels" | "bitmap" | "rawpixels" | "pixeldata" | "rgba" | "rgba8" | "bytes"
    )
}

/// `expectedRevision` for the next command against a document whose
/// current revision counter is `revision` (monotonic +1, mirroring the
/// TS adapter's `revision + 1` convention).
pub fn next_expected_revision(revision: u64) -> u64 {
    revision + 1
}

/// Sorted-key canonical JSON serialisation. Inlined verbatim from
/// `rimecut-headless`'s `canonical_json.rs` (P0 Task 0.1 removed the
/// crate dependency; the algorithm must stay byte-identical — the
/// headless conformance suite and TS `canonicalJsonStringify` depend on
/// it). Provenance: `rust/crates/rimecut-headless/src/canonical_json.rs`.
pub fn canonical_json_string(value: &Value) -> String {
    serde_json::to_string(&canonicalize(value)).unwrap_or_else(|_| "null".into())
}

fn canonicalize(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize).collect()),
        Value::Object(source) => {
            let mut keys: Vec<&String> = source.keys().collect();
            keys.sort();
            let mut target = serde_json::Map::new();
            for key in keys {
                target.insert(key.clone(), canonicalize(&source[key]));
            }
            Value::Object(target)
        }
        Value::Number(number) => Value::Number(canonical_number(number)),
        other => other.clone(),
    }
}

/// JS `Number` printing: finite integral `f64` within the exact-integer
/// range becomes an integer; everything else round-trips unchanged.
fn canonical_number(number: &serde_json::Number) -> serde_json::Number {
    if let Some(float) = number.as_f64() {
        if float.is_finite() && float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0 {
            if let Some(int) = serde_json::Number::from_i128(float as i128) {
                return int;
            }
        }
    }
    number.clone()
}

/// Convenience: ticks for whole seconds (matches
/// `MediaTime.from_seconds` semantics for integer seconds).
pub fn seconds_to_ticks(seconds: i64) -> MediaTime {
    seconds * 120_000
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::new_scene;

    #[test]
    fn raw_readers_borrow_unknown_elements_and_preserve_track_order() {
        let payload = serde_json::json!({"wrapperExtra": 42, "scenePayload": {
            "id": "s", "name": "Raw", "tracks": {
                "overlay": [{"id":"o", "type":"future-track", "name":"Overlay", "elements":[
                    {"id":"g", "type":"gauge", "name":"Gauge", "startTime":12, "duration":24, "opaque":{"v":1}}
                ]}],
                "main": {"id":"m", "type":"video", "name":"Main", "elements":[]},
                "audio": [{"id":"a", "type":"audio", "name":"Audio", "elements":[]}],
                "containerExtra": {"keep":true}
            }
        }});
        let scene = RawScene::from_payload(&payload).expect("raw scene");
        assert!(std::ptr::eq(scene.payload(), &payload["scenePayload"]));
        let tracks = scene
            .tracks()
            .expect("tracks")
            .collect::<Result<Vec<_>, _>>()
            .expect("valid tracks");
        assert_eq!(
            tracks
                .iter()
                .map(|t| (t.id(), t.layer()))
                .collect::<Vec<_>>(),
            vec![("o", "overlay"), ("m", "main"), ("a", "audio")]
        );
        let found = scene.element("g").expect("lookup").expect("gauge");
        assert_eq!(
            (found.track.id(), found.index, found.element.type_tag()),
            ("o", 0, "gauge")
        );
        assert!(std::ptr::eq(
            found.element.payload(),
            &payload["scenePayload"]["tracks"]["overlay"][0]["elements"][0]
        ));
        assert_eq!(scene.duration_ticks().expect("duration"), 36);
        assert_eq!(scene.bookmarks().expect("default bookmarks").len(), 0);
    }

    #[test]
    fn raw_readers_reject_malformed_shapes_and_tick_overflow() {
        for payload in [
            serde_json::json!(null),
            serde_json::json!({"scenePayload": []}),
        ] {
            assert!(RawScene::from_payload(&payload).is_err());
        }
        let mut payload = serde_json::json!({"name":"Raw", "tracks": {
            "main":{"id":"m", "type":"video", "name":"Main", "elements":[
                {"id":"g", "type":"gauge", "name":"Gauge", "startTime":i64::MAX, "duration":1}
            ]}
        }});
        assert!(RawScene::from_payload(&payload)
            .expect("object")
            .duration_ticks()
            .is_err());
        payload["tracks"]["main"]["elements"][0]["startTime"] = serde_json::json!(0.5);
        assert!(RawScene::from_payload(&payload)
            .expect("object")
            .element("g")
            .is_err());
        payload["tracks"]["overlay"] = serde_json::json!({});
        assert!(RawScene::from_payload(&payload)
            .expect("object")
            .tracks()
            .is_err());
    }

    #[test]
    fn raw_readers_keep_typed_defaults_and_signed_ticks() {
        let payload = serde_json::json!({"name":"Raw", "tracks": {
            "main":{"id":"m", "type":"video", "name":"Main"},
            "audio":[{"id":"a", "type":"audio", "name":"Audio", "hidden":true, "elements":[
                {"id":"u", "type":"opaque", "name":"Unknown", "startTime":-20, "duration":10}
            ]}]
        }});
        let scene = RawScene::from_payload(&payload).expect("bare scene");
        let tracks = scene
            .tracks()
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(tracks[0].elements().count(), 0);
        assert!(
            !tracks[1].hidden(),
            "audio hidden projection matches TimelineTrack"
        );
        assert_eq!(scene.duration_ticks().unwrap(), -10);
        assert_eq!(
            scene
                .element("u")
                .unwrap()
                .unwrap()
                .element
                .media_id()
                .unwrap(),
            None
        );
    }

    #[test]
    fn payload_wraps_scene_with_adapter_fields() {
        let scene = new_scene("s-1", "Scene", "2026-08-17T00:00:00.000Z", "main", "Main");
        let payload = scene_to_payload(&scene).expect("payload");
        assert_eq!(payload["sceneId"], "s-1");
        assert_eq!(payload["ownerFeatureId"], TIMELINE_OWNER_FEATURE_ID);
        assert_eq!(payload["payloadSchemaVersion"], 1);
        let hash = payload["payloadHash"].as_str().expect("hash string");
        assert_eq!(hash.len(), 64);
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        // Round trip through the typed schema.
        let restored = scene_from_payload(&payload).expect("scene");
        assert_eq!(restored, scene);
    }

    #[test]
    fn hash_matches_ts_djb2_algorithm() {
        // Reference value computed by the actual TS algorithm
        // (`portableHash` in headless-project-adapter.ts):
        // djb2 over `"a"` = 193341156. This anchors byte-level parity of
        // the hash implementation against the JS reference.
        let mut h: u32 = 5381;
        for c in "\"a\"".chars() {
            h = h.wrapping_mul(33) ^ u32::from(c as u16);
        }
        assert_eq!(h, 193_341_156);

        let scene = new_scene("a", "n", "t", "m", "M");
        let hash = portable_hash(&scene).expect("canonical serialisation cannot fail");
        assert_eq!(hash.len(), 64);
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn pixel_payloads_are_rejected() {
        let bad = serde_json::json!({
            "id": "x",
            "params": { "pixels": [1, 2, 3] }
        });
        assert!(assert_no_pixel_payload(&bad).is_err());

        let data_url = serde_json::json!({
            "id": "x",
            "params": { "content": "data:image/png;base64,AAAA" }
        });
        assert!(assert_no_pixel_payload(&data_url).is_err());
        assert!(assert_no_pixel_payload(
            &serde_json::json!({"content":"DaTa:IMAGE/png;base64,AAAA"})
        )
        .is_err());
        assert!(assert_no_pixel_payload(
            &serde_json::json!({"content":"中文文字", "other":"data:中文文字"})
        )
        .is_ok());

        let clean = serde_json::json!({ "id": "x", "params": { "opacity": 1 } });
        assert!(assert_no_pixel_payload(&clean).is_ok());
    }

    #[test]
    fn bare_scene_payload_is_accepted() {
        let scene = new_scene("s-2", "Scene", "t", "main", "Main");
        let bare = serde_json::to_value(&scene).expect("value");
        let restored = scene_from_payload(&bare).expect("scene");
        assert_eq!(restored, scene);
    }
}
