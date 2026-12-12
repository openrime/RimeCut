//! TimelineEditCommand — the versioned, data-only wire protocol every
//! timeline edit entry point must speak (docs/rimecut-cli-for-agent.md
//! §2.3, Task 0.2 of the timeline edit command protocol plan).
//!
//! Wire rules frozen with protocol v1.0.0 (TS mirror:
//! `packages/api/src/headless/timeline-command.ts`):
//! - `kind` is a stable wire tag; new kinds bump the protocol minor.
//! - `commandId` is the idempotency key (Task 0.3 semantics).
//! - `expectedRevision` is the optimistic-concurrency precondition.
//! - `sceneId` is always explicit — no implicit "current scene".
//! - Times are timeline ticks (120 kHz); payloads are strict
//!   (`deny_unknown_fields`) so producer drift fails loudly.
//!
//! Pure protocol data lives here; `timeline_runtime` composes the public
//! timeline SDK executor without requiring a platform-specific host.

use crate::engine_error::EngineError;
use crate::project_command::ProjectPatch;
use crate::project_document::ProjectRevision;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;

fn deserialize_non_null_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    if value.is_null() {
        return Err(serde::de::Error::custom(
            "optional wire fields must be omitted, not null",
        ));
    }
    T::deserialize(value)
        .map(Some)
        .map_err(serde::de::Error::custom)
}

fn deserialize_optional_display_index<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = deserialize_non_null_option::<D, u64>(deserializer)?;
    if value.is_some_and(|index| index > 9_007_199_254_740_991) {
        return Err(serde::de::Error::custom(
            "displayIndex must be a safe non-negative integer",
        ));
    }
    Ok(value)
}

fn deserialize_non_empty_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = String::deserialize(deserializer)?;
    if value.is_empty() {
        return Err(serde::de::Error::custom(
            "wire business IDs must be non-empty",
        ));
    }
    Ok(value)
}

fn deserialize_optional_non_empty_string<'de, D>(
    deserializer: D,
) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = deserialize_non_null_option::<D, String>(deserializer)?;
    if value.as_deref() == Some("") {
        return Err(serde::de::Error::custom(
            "optional wire IDs must be non-empty",
        ));
    }
    Ok(value)
}
/// Non-negative timeline ticks (120 kHz). Rejects negative or
/// fractional values at the deserialisation boundary — the wire
/// dialect has no negative time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ticks(pub i64);

impl Serialize for Ticks {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Ticks {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = i64::deserialize(deserializer)?;
        if raw < 0 {
            return Err(serde::de::Error::custom(
                "timeline ticks must be a non-negative integer",
            ));
        }
        Ok(Ticks(raw))
    }
}

/// Exact payload-version guard: the wire rejects any version other
/// than the frozen `TIMELINE_COMMAND_PAYLOAD_VERSION` (forward
/// incompatibility must be loud, not silently coerced).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PayloadVersion;

impl Serialize for PayloadVersion {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        TIMELINE_COMMAND_PAYLOAD_VERSION.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for PayloadVersion {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = i64::deserialize(deserializer)?;
        if raw != TIMELINE_COMMAND_PAYLOAD_VERSION {
            return Err(serde::de::Error::custom(format!(
                "payloadVersion must be exactly {TIMELINE_COMMAND_PAYLOAD_VERSION}, got {raw}"
            )));
        }
        Ok(PayloadVersion)
    }
}

/// Wire protocol version anchor. Additive new kinds bump the minor;
/// breaking envelope/payload changes bump the major. Must stay in
/// lockstep with the TS `TIMELINE_COMMAND_PROTOCOL_VERSION`.
pub const TIMELINE_COMMAND_PROTOCOL_VERSION: &str = "1.21.0";

/// Bump only when a payload shape genuinely changes.
pub const TIMELINE_COMMAND_PAYLOAD_VERSION: i64 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TimelineCommandKind {
    #[serde(rename = "timeline.insert")]
    Insert,
    #[serde(rename = "timeline.trim")]
    Trim,
    #[serde(rename = "timeline.resize")]
    Resize,
    #[serde(rename = "timeline.move")]
    Move,
    #[serde(rename = "timeline.split")]
    Split,
    #[serde(rename = "timeline.delete")]
    Delete,
    #[serde(rename = "timeline.ripple-delete")]
    RippleDelete,
    #[serde(rename = "timeline.add-track")]
    AddTrack,
    #[serde(rename = "timeline.duplicate")]
    Duplicate,
    #[serde(rename = "timeline.paste")]
    Paste,
    #[serde(rename = "timeline.set-track-state")]
    SetTrackState,
    #[serde(rename = "timeline.remove-track")]
    RemoveTrack,
    #[serde(rename = "timeline.add-bookmark")]
    AddBookmark,
    #[serde(rename = "timeline.edit-bookmark")]
    EditBookmark,
    #[serde(rename = "timeline.set-transition")]
    SetTransition,
    #[serde(rename = "timeline.remove-transition")]
    RemoveTransition,
    #[serde(rename = "timeline.set-effect")]
    SetEffect,
    #[serde(rename = "timeline.remove-effect")]
    RemoveEffect,
    #[serde(rename = "timeline.set-mask")]
    SetMask,
    #[serde(rename = "timeline.remove-mask")]
    RemoveMask,
    #[serde(rename = "timeline.set-animation")]
    SetAnimation,
    #[serde(rename = "timeline.remove-animation")]
    RemoveAnimation,
    #[serde(rename = "timeline.set-params")]
    SetParams,
    #[serde(rename = "timeline.set-element-state")]
    SetElementState,
    #[serde(rename = "timeline.toggle-source-audio")]
    ToggleSourceAudio,
    #[serde(rename = "timeline.edit-effect")]
    EditEffect,
    #[serde(rename = "timeline.edit-mask")]
    EditMask,
    #[serde(rename = "timeline.edit-transition")]
    EditTransition,
    #[serde(rename = "timeline.edit-animation")]
    EditAnimation,
    #[serde(rename = "timeline.edit-retime")]
    EditRetime,
    #[serde(rename = "timeline.edit-movement")]
    EditMovement,
    #[serde(rename = "timeline.edit-element")]
    EditElement,
    #[serde(rename = "timeline.batch")]
    Batch,
}

/// Param value dialect shared with the SDK element params map.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TimelineParamValue {
    Number(f64),
    String(String),
    Boolean(bool),
}

/// Wire form of an insertable element — the base-element projection of
/// the SDK `TimelineElement`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineElementSpec {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub r#type: String,
    pub start_time: Ticks,
    pub duration: Ticks,
    pub trim_start: Ticks,
    pub trim_end: Ticks,
    pub params: BTreeMap<String, TimelineParamValue>,
    /// v1.1 additive: display name.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub name: Option<String>,
    /// v1.1 additive: uploaded-media reference (video/image/audio).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub media_id: Option<String>,
    /// v1.1 additive: library-media URL (audio library).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub source_url: Option<String>,
    /// v1.1 additive: source span in ticks (retimable elements).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub source_duration: Option<Ticks>,
}

pub use crate::insert_contract::TimelineInsertPayload;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineTrimPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub source_track_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub start_time: Option<Ticks>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub duration: Option<Ticks>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub trim_start: Option<Ticks>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub trim_end: Option<Ticks>,
    /// Omitted preserves the legacy non-ripple trim behavior; supplied values
    /// are strictly limited to the `close` and `leave` wire enum variants.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_ripple_policy"
    )]
    pub ripple_policy: Option<RippleGapPolicy>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineResizeElementRef {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub track_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineResizeSide {
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineResizePayload {
    pub payload_version: PayloadVersion,
    pub elements: Vec<TimelineResizeElementRef>,
    pub side: TimelineResizeSide,
    pub delta_time: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ripple_policy: Option<RippleGapPolicy>,
}

impl<'de> Deserialize<'de> for TimelineResizePayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        rimecut_timeline::validate_resize_payload(&value).map_err(serde::de::Error::custom)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Wire {
            payload_version: PayloadVersion,
            elements: Vec<TimelineResizeElementRef>,
            side: TimelineResizeSide,
            delta_time: i64,
            #[serde(default)]
            ripple_policy: Option<RippleGapPolicy>,
        }
        let wire: Wire = serde_json::from_value(value).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: wire.payload_version,
            elements: wire.elements,
            side: wire.side,
            delta_time: wire.delta_time,
            ripple_policy: wire.ripple_policy,
        })
    }
}

fn deserialize_optional_ripple_policy<'de, D>(
    deserializer: D,
) -> Result<Option<RippleGapPolicy>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    deserialize_non_null_option::<D, RippleGapPolicy>(deserializer)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineMovePayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub to_track_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub position: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub start_time: Option<Ticks>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_ripple_policy",
        skip_serializing_if = "Option::is_none"
    )]
    pub ripple_policy: Option<RippleGapPolicy>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub source_track_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSplitPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    pub split_at_time: Ticks,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub source_track_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub right_element_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub retain_side: Option<SplitRetainSide>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SplitRetainSide {
    Both,
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineDeletePayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub source_track_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub remove_connected_transitions: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RippleGapPolicy {
    #[serde(rename = "close")]
    Close,
    #[serde(rename = "leave")]
    Leave,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineRippleDeletePayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    pub gap_policy: RippleGapPolicy,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub source_track_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub remove_connected_transitions: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineAddTrackPayload {
    pub payload_version: PayloadVersion,
    pub r#type: TrackTypeWire,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub track_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub name: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_display_index"
    )]
    pub display_index: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub placement: Option<TrackPlacement>,
}

/// One requested clone from an explicitly qualified source track.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineDuplicateElement {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub new_element_id: String,
}

/// One source-track duplication group. The executor keeps source array order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineDuplicateTrack {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub source_track_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub new_track_id: String,
    pub elements: Vec<TimelineDuplicateElement>,
}

/// Strict payload for `timeline.duplicate` (protocol v1.17).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineDuplicatePayload {
    pub payload_version: PayloadVersion,
    pub tracks: Vec<TimelineDuplicateTrack>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelinePasteElement {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub new_element_id: String,
    pub element_data: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelinePasteTrack {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub source_track_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub new_track_id: String,
    pub track_type: TrackTypeWire,
    pub elements: Vec<TimelinePasteElement>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelinePastePayload {
    pub payload_version: PayloadVersion,
    pub time: i64,
    pub tracks: Vec<TimelinePasteTrack>,
}

impl<'de> Deserialize<'de> for TimelinePastePayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Wire {
            payload_version: PayloadVersion,
            time: i64,
            tracks: Vec<TimelinePasteTrack>,
        }
        let wire = Wire::deserialize(deserializer)?;
        let max = 9_007_199_254_740_991_i64;
        if !(-max..=max).contains(&wire.time) || wire.tracks.is_empty() || wire.tracks.len() > 1024
        {
            return Err(serde::de::Error::custom(
                "paste requires safe time and 1..=1024 groups",
            ));
        }
        let mut sources = std::collections::HashSet::new();
        let mut tracks = std::collections::HashSet::new();
        let mut elements = std::collections::HashSet::new();
        let mut total = 0usize;
        for group in &wire.tracks {
            total = total.saturating_add(group.elements.len());
            if group.elements.is_empty()
                || total > 1024
                || !sources.insert(&group.source_track_id)
                || !tracks.insert(&group.new_track_id)
            {
                return Err(serde::de::Error::custom(
                    "paste groups require unique source/target IDs and 1..=1024 total elements",
                ));
            }
            for item in &group.elements {
                let data = &item.element_data;
                if !elements.insert(&item.new_element_id)
                    || data.contains_key("id")
                    || !data
                        .get("type")
                        .and_then(serde_json::Value::as_str)
                        .is_some_and(|kind| !kind.is_empty())
                    || !data.get("name").is_some_and(serde_json::Value::is_string)
                    || !data.get("params").is_some_and(serde_json::Value::is_object)
                {
                    return Err(serde::de::Error::custom(
                        "paste snapshot requires unique new ID and id-less type/name/params",
                    ));
                }
                for field in ["startTime", "duration", "trimStart", "trimEnd"] {
                    let number = data
                        .get(field)
                        .and_then(serde_json::Value::as_i64)
                        .ok_or_else(|| {
                            serde::de::Error::custom(format!("paste {field} must be an integer"))
                        })?;
                    if !(-max..=max).contains(&number) || (field != "startTime" && number < 0) {
                        return Err(serde::de::Error::custom(format!(
                            "paste {field} is outside its safe tick domain"
                        )));
                    }
                }
            }
        }
        Ok(Self {
            payload_version: wire.payload_version,
            time: wire.time,
            tracks: wire.tracks,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TimelineDuplicatePayloadWire {
    payload_version: PayloadVersion,
    tracks: Vec<TimelineDuplicateTrack>,
}

impl<'de> Deserialize<'de> for TimelineDuplicatePayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = TimelineDuplicatePayloadWire::deserialize(deserializer)?;
        if wire.tracks.is_empty() || wire.tracks.len() > 1024 {
            return Err(serde::de::Error::custom(
                "tracks must contain 1..=1024 groups",
            ));
        }
        let mut source_tracks = std::collections::HashSet::new();
        let mut new_tracks = std::collections::HashSet::new();
        let mut new_elements = std::collections::HashSet::new();
        let mut total = 0usize;
        for group in &wire.tracks {
            if !source_tracks.insert(&group.source_track_id) {
                return Err(serde::de::Error::custom("sourceTrackId must be unique"));
            }
            if !new_tracks.insert(&group.new_track_id) {
                return Err(serde::de::Error::custom("newTrackId must be unique"));
            }
            if group.elements.is_empty() {
                return Err(serde::de::Error::custom(
                    "duplicate track group elements must not be empty",
                ));
            }
            total = total
                .checked_add(group.elements.len())
                .ok_or_else(|| serde::de::Error::custom("too many duplicate elements"))?;
            if total > 1024 {
                return Err(serde::de::Error::custom(
                    "duplicate contains more than 1024 elements",
                ));
            }
            let mut source_elements = std::collections::HashSet::new();
            for element in &group.elements {
                if !source_elements.insert(&element.element_id) {
                    return Err(serde::de::Error::custom(
                        "elementId must be unique within its source track",
                    ));
                }
                if !new_elements.insert(&element.new_element_id) {
                    return Err(serde::de::Error::custom(
                        "newElementId must be globally unique",
                    ));
                }
            }
        }
        Ok(Self {
            payload_version: wire.payload_version,
            tracks: wire.tracks,
        })
    }
}

/// Opt-in core-owned track naming, placement, and type-specific flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TrackPlacement {
    #[serde(rename = "default")]
    Default,
}

/// Explicit track flags. Capabilities are resolved against the scene at execution.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    deny_unknown_fields,
    try_from = "TrackStateWire"
)]
pub struct TimelineSetTrackStatePayload {
    pub payload_version: PayloadVersion,
    pub track_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrackStateWire {
    payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    track_id: String,
    #[serde(default, deserialize_with = "deserialize_non_null_option")]
    muted: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_non_null_option")]
    hidden: Option<bool>,
}

impl TryFrom<TrackStateWire> for TimelineSetTrackStatePayload {
    type Error = &'static str;

    fn try_from(wire: TrackStateWire) -> Result<Self, Self::Error> {
        if wire.muted.is_none() && wire.hidden.is_none() {
            return Err("track state must supply muted or hidden");
        }
        Ok(Self {
            payload_version: wire.payload_version,
            track_id: wire.track_id,
            muted: wire.muted,
            hidden: wire.hidden,
        })
    }
}

/// Track creation type (v1.2); `Video` lands on the overlay group.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TrackTypeWire {
    #[serde(rename = "video")]
    Video,
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "audio")]
    Audio,
    #[serde(rename = "graphic")]
    Graphic,
    #[serde(rename = "effect")]
    Effect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineRemoveTrackPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub track_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineAddBookmarkPayload {
    pub payload_version: PayloadVersion,
    pub time: Ticks,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub label: Option<String>,
}
/// Bookmark edit intent. Payload field requirements are enforced by the payload deserializer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BookmarkAction {
    Toggle,
    Remove,
    Update,
    Move,
}

/// Strict partial bookmark update. Null values explicitly clear supported fields.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(transparent)]
pub struct BookmarkUpdates(pub BTreeMap<String, serde_json::Value>);

impl<'de> Deserialize<'de> for TimelineEditBookmarkPayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Wire {
            payload_version: PayloadVersion,
            action: BookmarkAction,
            time: SafeBookmarkTicks,
            #[serde(default, deserialize_with = "deserialize_non_null_option")]
            snap_to_frame: Option<bool>,
            #[serde(default, deserialize_with = "deserialize_non_null_option")]
            to_time: Option<SafeBookmarkTicks>,
            #[serde(default, deserialize_with = "deserialize_non_null_option")]
            updates: Option<BookmarkUpdates>,
        }
        let wire = Wire::deserialize(deserializer)?;
        match wire.action {
            BookmarkAction::Toggle | BookmarkAction::Remove
                if wire.to_time.is_some() || wire.updates.is_some() =>
            {
                return Err(serde::de::Error::custom(
                    "toggle/remove forbid toTime and updates",
                ));
            }
            BookmarkAction::Update if wire.to_time.is_some() || wire.updates.is_none() => {
                return Err(serde::de::Error::custom(
                    "update requires updates and forbids toTime",
                ));
            }
            BookmarkAction::Move if wire.to_time.is_none() || wire.updates.is_some() => {
                return Err(serde::de::Error::custom(
                    "move requires toTime and forbids updates",
                ));
            }
            _ => {}
        }
        Ok(Self {
            payload_version: wire.payload_version,
            action: wire.action,
            time: Ticks(wire.time.0),
            snap_to_frame: wire.snap_to_frame,
            to_time: wire.to_time.map(|time| Ticks(time.0)),
            updates: wire.updates,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SafeBookmarkTicks(i64);

impl<'de> Deserialize<'de> for SafeBookmarkTicks {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = i64::deserialize(deserializer)?;
        if !(0..=9_007_199_254_740_991).contains(&value) {
            return Err(serde::de::Error::custom(
                "bookmark ticks must be safe non-negative integers",
            ));
        }
        Ok(Self(value))
    }
}

impl<'de> Deserialize<'de> for BookmarkUpdates {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let values = BTreeMap::<String, serde_json::Value>::deserialize(deserializer)?;
        for (key, value) in &values {
            let valid = match key.as_str() {
                "note" | "color" => value.is_null() || value.is_string(),
                "duration" => {
                    value.is_null() || value.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
                }
                _ => false,
            };
            if !valid {
                return Err(serde::de::Error::custom(format!(
                    "invalid bookmark update field: {key}"
                )));
            }
        }
        Ok(Self(values))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineEditBookmarkPayload {
    pub payload_version: PayloadVersion,
    pub action: BookmarkAction,
    pub time: Ticks,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snap_to_frame: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_time: Option<Ticks>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updates: Option<BookmarkUpdates>,
}

/// Transition body (v1.2): opaque passthrough typed at the edges.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransitionSpec {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub r#type: String,
    pub duration: Ticks,
    #[serde(default)]
    pub params: serde_json::Map<String, serde_json::Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSetTransitionPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_a_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_b_id: String,
    pub transition: TransitionSpec,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineRemoveTransitionPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_a_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_b_id: String,
}

/// Canonical transition edit action (v1.14). Legacy set/remove transition
/// payloads remain frozen for their established callers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TransitionEditAction {
    Add,
    Apply,
    ChangeType,
    SetDuration,
    SetParams,
    Remove,
}

/// Strict transition lookup used by canonical transition edit actions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case", deny_unknown_fields)]
pub enum TransitionTarget {
    Exact {
        #[serde(
            rename = "sourceTrackId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        source_track_id: String,
        #[serde(
            rename = "transitionId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        transition_id: String,
    },
    FirstMatch {
        #[serde(deserialize_with = "deserialize_non_empty_string")]
        query: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransitionSelectionRef {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub track_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TransitionExistingPolicy {
    ChangeType,
    RejectDifferent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TransitionDurationPolicy {
    Direct,
    Properties,
    Drag,
}

/// Canonical source-guarded transition actions. The timeline domain validates
/// action-specific required fields and portable parameter values before serde
/// constructs this public protocol type. JSON numbers retain fractional duration
/// proposals for property and drag edits.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEditTransitionPayload {
    pub payload_version: PayloadVersion,
    pub action: TransitionEditAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_track_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_a_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_b_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transition_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<TransitionTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<Vec<TransitionSelectionRef>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playhead_time: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_policy: Option<TransitionExistingPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<TransitionDurationPolicy>,
}

impl<'de> Deserialize<'de> for TimelineEditTransitionPayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Wire {
            payload_version: PayloadVersion,
            action: TransitionEditAction,
            #[serde(default)]
            source_track_id: Option<String>,
            #[serde(default)]
            element_a_id: Option<String>,
            #[serde(default)]
            element_b_id: Option<String>,
            #[serde(default)]
            transition_id: Option<String>,
            #[serde(default)]
            r#type: Option<String>,
            #[serde(default)]
            params: Option<serde_json::Map<String, serde_json::Value>>,
            #[serde(default)]
            duration: Option<serde_json::Number>,
            #[serde(default)]
            target: Option<TransitionTarget>,
            #[serde(default)]
            selection: Option<Vec<TransitionSelectionRef>>,
            #[serde(default)]
            playhead_time: Option<serde_json::Number>,
            #[serde(default)]
            existing_policy: Option<TransitionExistingPolicy>,
            #[serde(default)]
            policy: Option<TransitionDurationPolicy>,
        }
        let value = serde_json::Value::deserialize(deserializer)?;
        rimecut_timeline::validate_transition_edit_payload(&value)
            .map_err(serde::de::Error::custom)?;
        let wire = Wire::deserialize(value).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: wire.payload_version,
            action: wire.action,
            source_track_id: wire.source_track_id,
            element_a_id: wire.element_a_id,
            element_b_id: wire.element_b_id,
            transition_id: wire.transition_id,
            r#type: wire.r#type,
            params: wire.params,
            duration: wire.duration,
            target: wire.target,
            selection: wire.selection,
            playhead_time: wire.playhead_time,
            existing_policy: wire.existing_policy,
            policy: wire.policy,
        })
    }
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineAnimationDescriptor {
    pub version: u8,
    pub target: serde_json::Value,
    pub codec: String,
    pub value: serde_json::Value,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineCurvePatch {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_curve_handle_patch"
    )]
    pub left_handle: Option<Option<TimelineCurveHandle>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_curve_handle_patch"
    )]
    pub right_handle: Option<Option<TimelineCurveHandle>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_to_next: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tangent_mode: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineCurveHandle {
    pub dt: serde_json::Number,
    pub dv: serde_json::Number,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TimelineAnimationAction {
    Upsert {
        property_path: String,
        descriptor: TimelineAnimationDescriptor,
        time: serde_json::Number,
        value: TimelineAnimationPrimitive,
        keyframe_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interpolation: Option<TimelineInterpolation>,
    },
    RemoveKeys {
        property_path: String,
        descriptor: TimelineAnimationDescriptor,
        keyframe_ids: Vec<String>,
        sample_time: serde_json::Number,
        empty_channel_policy: TimelineEmptyChannelPolicy,
    },
    MoveKeys {
        property_path: String,
        descriptor: TimelineAnimationDescriptor,
        moves: Vec<TimelineKeyMove>,
    },
    Curve {
        property_path: String,
        descriptor: TimelineAnimationDescriptor,
        component_key: String,
        keyframe_id: String,
        patch: TimelineCurvePatch,
    },
    PropertyValue {
        property_path: String,
        descriptor: TimelineAnimationDescriptor,
        captured_time: serde_json::Number,
        value: TimelineAnimationPrimitive,
        keyframe_id: String,
    },
    ClearPath {
        property_path: String,
        descriptor: TimelineAnimationDescriptor,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_value: Option<TimelineAnimationPrimitive>,
    },
    Paste {
        items: Vec<TimelineAnimationPasteItem>,
    },
}
fn deserialize_curve_handle_patch<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<TimelineCurveHandle>>, D::Error> {
    Option::<TimelineCurveHandle>::deserialize(d).map(Some)
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TimelineAnimationPrimitive {
    Number(serde_json::Number),
    String(String),
    Boolean(bool),
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TimelineEmptyChannelPolicy {
    KeepBase,
    SampleBase,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineKeyMove {
    pub keyframe_id: String,
    pub time: serde_json::Number,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TimelineAnimationPasteItem {
    Ordinary(TimelineOrdinaryPasteItem),
    Speed(TimelineSpeedPasteItem),
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineOrdinaryPasteItem {
    pub property_path: String,
    pub descriptor: TimelineAnimationDescriptor,
    pub time: serde_json::Number,
    pub value: TimelineAnimationPrimitive,
    pub keyframe_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interpolation: Option<TimelineInterpolation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub curve_patches: Option<Vec<TimelineCurvePatchItem>>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSpeedPasteItem {
    pub property_path: String,
    pub time: serde_json::Number,
    pub value: serde_json::Number,
    pub keyframe_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interpolation: Option<TimelineInterpolation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_time: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub curve_patches: Option<Vec<TimelineSpeedCurvePatchItem>>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineCurvePatchItem {
    pub component_key: String,
    pub patch: TimelineCurvePatch,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSpeedCurvePatchItem {
    pub component_key: String,
    pub patch: TimelineCurvePatch,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineInterpolation {
    Linear,
    Hold,
    Bezier,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineEditRipple {
    Close,
    Leave,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TimelineRetimeAction {
    SetConstant {
        rate: serde_json::Number,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        maintain_pitch: Option<bool>,
    },
    SetPitch {
        maintain_pitch: bool,
    },
    Clear,
    UpsertPoint {
        time: serde_json::Number,
        value: serde_json::Number,
        keyframe_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interpolation: Option<TimelineInterpolation>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_time: Option<serde_json::Number>,
    },
    RemovePoints {
        keyframe_ids: Vec<String>,
        sample_time: serde_json::Number,
    },
    MovePoints {
        moves: Vec<TimelineRetimeKeyMove>,
    },
    Curve {
        keyframe_id: String,
        patch: TimelineCurvePatch,
        handle_time_domain: TimelineRetimeHandleTimeDomain,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineRetimeKeyMove {
    pub keyframe_id: String,
    pub time: serde_json::Number,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_time: Option<serde_json::Number>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineRetimeHandleTimeDomain {
    Source,
    Clip,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEditAnimationPayload {
    pub payload_version: PayloadVersion,
    pub source_track_id: String,
    pub element_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ripple: Option<TimelineEditRipple>,
    #[serde(flatten)]
    pub action: TimelineAnimationAction,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEditRetimePayload {
    pub payload_version: PayloadVersion,
    pub source_track_id: String,
    pub element_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ripple: Option<TimelineEditRipple>,
    #[serde(flatten)]
    pub action: TimelineRetimeAction,
}
impl<'de> Deserialize<'de> for TimelineEditAnimationPayload {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = serde_json::Value::deserialize(d)?;
        rimecut_timeline::validate_animation_edit_payload(&v).map_err(serde::de::Error::custom)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct W {
            payload_version: PayloadVersion,
            source_track_id: String,
            element_id: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            ripple: Option<TimelineEditRipple>,
            #[serde(flatten)]
            action: TimelineAnimationAction,
        }
        let w = W::deserialize(v).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: w.payload_version,
            source_track_id: w.source_track_id,
            element_id: w.element_id,
            ripple: w.ripple,
            action: w.action,
        })
    }
}
impl<'de> Deserialize<'de> for TimelineEditRetimePayload {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = serde_json::Value::deserialize(d)?;
        rimecut_timeline::validate_retime_edit_payload(&v).map_err(serde::de::Error::custom)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct W {
            payload_version: PayloadVersion,
            source_track_id: String,
            element_id: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            ripple: Option<TimelineEditRipple>,
            #[serde(flatten)]
            action: TimelineRetimeAction,
        }
        let w = W::deserialize(v).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: w.payload_version,
            source_track_id: w.source_track_id,
            element_id: w.element_id,
            ripple: w.ripple,
            action: w.action,
        })
    }
}
/// Portable movement authoring data; stored extension metadata is not protocol input.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineMovementKey {
    pub time: f64,
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub easing: Option<[f64; 4]>,
}
pub type TimelineMovementChannel = Vec<TimelineMovementKey>;
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineMovementPreset {
    pub id: String,
    pub label: String,
    pub duration: f64,
    pub channels: BTreeMap<String, TimelineMovementChannel>,
    pub params: BTreeMap<String, TimelineParamValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_channels: Option<Vec<String>>,
}
/// How a preset's proposed start is resolved before normal authoring validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TimelineMovementStartPolicy {
    Exact,
    ClampToStart,
    ClampToElement,
}
/// Legacy gesture constraints, resolved natively against each current element.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TimelineMovementTimingPolicy {
    Exact,
    Move,
    ResizeLeft,
    ResizeRight,
    Nudge,
}
/// Required nullable easing: None serializes as explicit null, never omission.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TimelineMovementEasing(pub Option<[f64; 4]>);
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TimelineMovementAction {
    ApplyPreset {
        movement_id: String,
        start_time: f64,
        preset: TimelineMovementPreset,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start_policy: Option<TimelineMovementStartPolicy>,
    },
    UpdateRange {
        movement_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start_time: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timing_policy: Option<TimelineMovementTimingPolicy>,
    },
    SetFovEndpoints {
        movement_id: String,
        start_fov: f64,
        end_fov: f64,
    },
    SetChannelCurve {
        movement_id: String,
        property_path: String,
        segment_index: u64,
        easing: TimelineMovementEasing,
    },
    SetTransitionEasing {
        movement_id: String,
        easing: TimelineMovementEasing,
    },
    Remove {
        movement_id: String,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEditMovementPayload {
    pub payload_version: PayloadVersion,
    pub source_track_id: String,
    pub element_id: String,
    #[serde(flatten)]
    pub action: TimelineMovementAction,
}
impl<'de> Deserialize<'de> for TimelineEditMovementPayload {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(d)?;
        rimecut_timeline::validate_movement_edit_payload(&value)
            .map_err(serde::de::Error::custom)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            payload_version: PayloadVersion,
            source_track_id: String,
            element_id: String,
            #[serde(flatten)]
            action: TimelineMovementAction,
        }
        let wire = Wire::deserialize(value).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: wire.payload_version,
            source_track_id: wire.source_track_id,
            element_id: wire.element_id,
            action: wire.action,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TimelineTextAnimationUnit {
    Character,
    Word,
    Line,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TimelineTextAnimationEntranceType {
    Typewriter,
    FadePerChar,
    BounceIn,
    SlideUp,
    Wave,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TimelineTextAnimationExitType {
    FadeOut,
    Dissolve,
    SlideDown,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineTextAnimationEntrance {
    pub r#type: TimelineTextAnimationEntranceType,
    pub duration: Ticks,
    pub stagger: Ticks,
    pub unit: TimelineTextAnimationUnit,
    pub easing: [f64; 4],
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineTextAnimationExit {
    pub r#type: TimelineTextAnimationExitType,
    pub duration: Ticks,
    pub stagger: Ticks,
    pub unit: TimelineTextAnimationUnit,
    pub easing: [f64; 4],
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineTextAnimationConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entrance: Option<TimelineTextAnimationEntrance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<TimelineTextAnimationExit>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TimelineTemplateOverride {
    Text { value: String },
    Media { media_id: String, trim_start: Ticks },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineElementMediaType {
    Video,
    Image,
    Audio,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineGaugeUnitSystem {
    Metric,
    Imperial,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TimelineEditElementAction {
    ReplaceMedia {
        #[serde(deserialize_with = "deserialize_non_empty_string")]
        media_id: String,
        media_type: TimelineElementMediaType,
        trim_start: Ticks,
        trim_end: Ticks,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_optional_non_empty_string"
        )]
        name: Option<String>,
    },
    SetTemplateOverride {
        #[serde(deserialize_with = "deserialize_non_empty_string")]
        target_element_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#override: Option<TimelineTemplateOverride>,
    },
    SetName {
        #[serde(deserialize_with = "deserialize_non_empty_string")]
        name: String,
    },
    SetTiming {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        start_time: Option<Ticks>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        duration: Option<Ticks>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        trim_start: Option<Ticks>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        trim_end: Option<Ticks>,
    },
    SetTextAnimation {
        config: Option<TimelineTextAnimationConfig>,
    },
    SetGaugeBinding {
        #[serde(deserialize_with = "deserialize_non_empty_string")]
        slot: String,
        #[serde(deserialize_with = "deserialize_non_empty_string")]
        value: String,
    },
    SetGaugeUnitSystem {
        unit_system: TimelineGaugeUnitSystem,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEditElementPayload {
    pub payload_version: PayloadVersion,
    pub source_track_id: String,
    pub element_id: String,
    #[serde(flatten)]
    pub action: TimelineEditElementAction,
}
impl<'de> Deserialize<'de> for TimelineEditElementPayload {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(d)?;
        rimecut_timeline::validate_element_edit_payload(&value)
            .map_err(serde::de::Error::custom)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            payload_version: PayloadVersion,
            #[serde(deserialize_with = "deserialize_non_empty_string")]
            source_track_id: String,
            #[serde(deserialize_with = "deserialize_non_empty_string")]
            element_id: String,
            #[serde(flatten)]
            action: TimelineEditElementAction,
        }
        let wire = Wire::deserialize(value).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: wire.payload_version,
            source_track_id: wire.source_track_id,
            element_id: wire.element_id,
            action: wire.action,
        })
    }
}

/// Element-scoped effect body (v1.2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EffectSpec {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub r#type: String,
    #[serde(default)]
    pub params: serde_json::Map<String, serde_json::Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub enabled: Option<bool>,
}

/// Element-scoped mask body (v1.2); geometry is opaque passthrough.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MaskSpec {
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub r#type: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSetEffectPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    pub effect: EffectSpec,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineRemoveEffectPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub effect_id: String,
}

/// Canonical clip-effect actions. All writes are explicit; toggles are host-derived.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EffectAction {
    Add,
    Remove,
    Params,
    SetEnabled,
    Reorder,
    ReplaceList,
}

/// Source-guarded effect intent. Effect bodies retain unknown portable JSON fields;
/// action-specific requirements are shared with the canonical timeline executor.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEditEffectPayload {
    pub payload_version: PayloadVersion,
    pub element_id: String,
    pub source_track_id: String,
    pub action: EffectAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effects: Option<Vec<serde_json::Value>>,
}

impl<'de> Deserialize<'de> for TimelineEditEffectPayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Wire {
            payload_version: PayloadVersion,
            element_id: String,
            source_track_id: String,
            action: EffectAction,
            #[serde(default)]
            effect: Option<serde_json::Value>,
            #[serde(default)]
            effect_id: Option<String>,
            #[serde(default)]
            params: Option<serde_json::Map<String, serde_json::Value>>,
            #[serde(default)]
            enabled: Option<bool>,
            #[serde(default)]
            from_index: Option<u64>,
            #[serde(default)]
            to_index: Option<u64>,
            #[serde(default)]
            effects: Option<Vec<serde_json::Value>>,
        }
        let value = serde_json::Value::deserialize(deserializer)?;
        rimecut_timeline::validate_effect_edit_payload(&value).map_err(serde::de::Error::custom)?;
        let wire = Wire::deserialize(value).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: wire.payload_version,
            element_id: wire.element_id,
            source_track_id: wire.source_track_id,
            action: wire.action,
            effect: wire.effect,
            effect_id: wire.effect_id,
            params: wire.params,
            enabled: wire.enabled,
            from_index: wire.from_index,
            to_index: wire.to_index,
            effects: wire.effects,
        })
    }
}

/// Canonical source-guarded mask actions. Geometry and animation policy live
/// in the timeline domain; this enum freezes only the strict wire intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MaskAction {
    ReplaceList,
    Remove,
    SetInverted,
    Params,
    DeletePoints,
    InsertPoint,
    AppendPoint,
}

/// Source-guarded raw mask intent. Complete masks, path points, and geometry
/// remain portable JSON to retain unknown plugin fields losslessly.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEditMaskPayload {
    pub payload_version: PayloadVersion,
    pub element_id: String,
    pub source_track_id: String,
    pub action: MaskAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub masks: Option<Vec<serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mask_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inverted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_time: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyframe_ids: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point_ids: Option<Vec<serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_start_point_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_end_point_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canvas_point: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<serde_json::Value>,
}

impl<'de> Deserialize<'de> for TimelineEditMaskPayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Wire {
            payload_version: PayloadVersion,
            element_id: String,
            source_track_id: String,
            action: MaskAction,
            #[serde(default)]
            masks: Option<Vec<serde_json::Value>>,
            #[serde(default)]
            mask_id: Option<String>,
            #[serde(default)]
            inverted: Option<bool>,
            #[serde(default)]
            params: Option<serde_json::Map<String, serde_json::Value>>,
            #[serde(default)]
            local_time: Option<u64>,
            #[serde(default)]
            keyframe_ids: Option<serde_json::Map<String, serde_json::Value>>,
            #[serde(default)]
            point_ids: Option<Vec<serde_json::Value>>,
            #[serde(default)]
            point_id: Option<String>,
            #[serde(default)]
            segment_index: Option<u64>,
            #[serde(default)]
            segment_start_point_id: Option<String>,
            #[serde(default)]
            segment_end_point_id: Option<String>,
            #[serde(default)]
            canvas_point: Option<serde_json::Value>,
            #[serde(default)]
            bounds: Option<serde_json::Value>,
        }
        let value = serde_json::Value::deserialize(deserializer)?;
        rimecut_timeline::validate_mask_edit_payload(&value).map_err(serde::de::Error::custom)?;
        let wire = Wire::deserialize(value).map_err(serde::de::Error::custom)?;
        Ok(Self {
            payload_version: wire.payload_version,
            element_id: wire.element_id,
            source_track_id: wire.source_track_id,
            action: wire.action,
            masks: wire.masks,
            mask_id: wire.mask_id,
            inverted: wire.inverted,
            params: wire.params,
            local_time: wire.local_time,
            keyframe_ids: wire.keyframe_ids,
            point_ids: wire.point_ids,
            point_id: wire.point_id,
            segment_index: wire.segment_index,
            segment_start_point_id: wire.segment_start_point_id,
            segment_end_point_id: wire.segment_end_point_id,
            canvas_point: wire.canvas_point,
            bounds: wire.bounds,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSetMaskPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    pub mask: MaskSpec,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineRemoveMaskPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub mask_id: String,
}

/// Animation channel replacement (v1.2): the keyframes array is an
/// opaque UI passthrough (curve evaluation stays with the host,
/// mirroring the SDK's transparent ElementAnimations).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSetAnimationPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub property_path: String,
    pub keyframes: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineRemoveAnimationPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub property_path: String,
}

/// Params patch value (v1.2): null deletes the key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ParamPatchValue {
    Null,
    Value(TimelineParamValue),
}

/// Params update semantics. Omission retains the legacy execution path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineSetParamsMode {
    Merge,
    Replace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSetParamsPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    pub params: BTreeMap<String, ParamPatchValue>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub mode: Option<TimelineSetParamsMode>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_non_empty_string"
    )]
    pub source_track_id: Option<String>,
}

/// Visibility and source-audio state patch. At least one state field must be supplied.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSetElementStatePayload {
    pub payload_version: PayloadVersion,
    pub element_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_track_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_source_audio_enabled: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TimelineSetElementStatePayloadWire {
    payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    element_id: String,
    #[serde(default, deserialize_with = "deserialize_optional_non_empty_string")]
    source_track_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_non_null_option")]
    hidden: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_non_null_option")]
    is_source_audio_enabled: Option<bool>,
}

impl TryFrom<TimelineSetElementStatePayloadWire> for TimelineSetElementStatePayload {
    type Error = String;

    fn try_from(wire: TimelineSetElementStatePayloadWire) -> Result<Self, Self::Error> {
        if wire.hidden.is_none() && wire.is_source_audio_enabled.is_none() {
            return Err("set-element-state requires hidden or isSourceAudioEnabled".to_owned());
        }
        Ok(Self {
            payload_version: wire.payload_version,
            element_id: wire.element_id,
            source_track_id: wire.source_track_id,
            hidden: wire.hidden,
            is_source_audio_enabled: wire.is_source_audio_enabled,
        })
    }
}

impl<'de> Deserialize<'de> for TimelineSetElementStatePayload {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        TimelineSetElementStatePayloadWire::deserialize(deserializer)
            .and_then(|wire| Self::try_from(wire).map_err(serde::de::Error::custom))
    }
}

/// Source-audio extraction or recovery request. Media availability is captured at submission time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineToggleSourceAudioPayload {
    pub payload_version: PayloadVersion,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub source_track_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub audio_element_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_string")]
    pub new_track_id: String,
    pub media_available: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub media_has_audio: Option<bool>,
}

/// One operation inside a `timeline.batch` envelope. Command identity,
/// revision, scene, and history metadata remain exclusively on the outer
/// atomic command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "payload", deny_unknown_fields)]
pub enum TimelineBatchOperation {
    #[serde(rename = "timeline.insert")]
    Insert(TimelineInsertPayload),
    #[serde(rename = "timeline.resize")]
    Resize(TimelineResizePayload),
    #[serde(rename = "timeline.trim")]
    Trim(TimelineTrimPayload),
    #[serde(rename = "timeline.move")]
    Move(TimelineMovePayload),
    #[serde(rename = "timeline.split")]
    Split(TimelineSplitPayload),
    #[serde(rename = "timeline.delete")]
    Delete(TimelineDeletePayload),
    #[serde(rename = "timeline.ripple-delete")]
    RippleDelete(TimelineRippleDeletePayload),
    #[serde(rename = "timeline.add-track")]
    AddTrack(TimelineAddTrackPayload),
    #[serde(rename = "timeline.duplicate")]
    Duplicate(TimelineDuplicatePayload),
    #[serde(rename = "timeline.paste")]
    Paste(TimelinePastePayload),
    #[serde(rename = "timeline.edit-bookmark")]
    EditBookmark(TimelineEditBookmarkPayload),
    #[serde(rename = "timeline.set-track-state")]
    SetTrackState(TimelineSetTrackStatePayload),
    #[serde(rename = "timeline.remove-track")]
    RemoveTrack(TimelineRemoveTrackPayload),
    #[serde(rename = "timeline.add-bookmark")]
    AddBookmark(TimelineAddBookmarkPayload),
    #[serde(rename = "timeline.set-transition")]
    SetTransition(TimelineSetTransitionPayload),
    #[serde(rename = "timeline.remove-transition")]
    RemoveTransition(TimelineRemoveTransitionPayload),
    #[serde(rename = "timeline.set-effect")]
    SetEffect(TimelineSetEffectPayload),
    #[serde(rename = "timeline.remove-effect")]
    RemoveEffect(TimelineRemoveEffectPayload),
    #[serde(rename = "timeline.set-mask")]
    SetMask(TimelineSetMaskPayload),
    #[serde(rename = "timeline.remove-mask")]
    RemoveMask(TimelineRemoveMaskPayload),
    #[serde(rename = "timeline.set-animation")]
    SetAnimation(TimelineSetAnimationPayload),
    #[serde(rename = "timeline.remove-animation")]
    RemoveAnimation(TimelineRemoveAnimationPayload),
    #[serde(rename = "timeline.set-params")]
    SetParams(TimelineSetParamsPayload),
    #[serde(rename = "timeline.set-element-state")]
    SetElementState(TimelineSetElementStatePayload),
    #[serde(rename = "timeline.toggle-source-audio")]
    ToggleSourceAudio(TimelineToggleSourceAudioPayload),
    #[serde(rename = "timeline.edit-effect")]
    EditEffect(TimelineEditEffectPayload),
    #[serde(rename = "timeline.edit-mask")]
    EditMask(TimelineEditMaskPayload),
    #[serde(rename = "timeline.edit-transition")]
    EditTransition(TimelineEditTransitionPayload),
    #[serde(rename = "timeline.edit-animation")]
    EditAnimation(TimelineEditAnimationPayload),
    #[serde(rename = "timeline.edit-retime")]
    EditRetime(TimelineEditRetimePayload),
    #[serde(rename = "timeline.edit-movement")]
    EditMovement(TimelineEditMovementPayload),
    #[serde(rename = "timeline.edit-element")]
    EditElement(TimelineEditElementPayload),
}

/// Atomic multi-operation payload. Empty batches are rejected by the executor
/// as semantic no-ops after this structural serde validation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineBatchPayload {
    pub payload_version: PayloadVersion,
    pub operations: Vec<TimelineBatchOperation>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_ripple_policy",
        skip_serializing_if = "Option::is_none"
    )]
    pub ripple_policy: Option<RippleGapPolicy>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_non_null_option"
    )]
    pub prune_empty_tracks: Option<bool>,
}

/// The command envelope. Internally tagged by `kind`; every payload is
/// strict against unknown fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum TimelineEditCommand {
    #[serde(rename = "timeline.insert")]
    Insert {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineInsertPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.resize")]
    Resize {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineResizePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.trim")]
    Trim {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineTrimPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.move")]
    Move {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineMovePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.split")]
    Split {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSplitPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.delete")]
    Delete {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineDeletePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.ripple-delete")]
    RippleDelete {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineRippleDeletePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.add-track")]
    AddTrack {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineAddTrackPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.duplicate")]
    Duplicate {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineDuplicatePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.paste")]
    Paste {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelinePastePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.set-track-state")]
    SetTrackState {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSetTrackStatePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.remove-track")]
    RemoveTrack {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineRemoveTrackPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.add-bookmark")]
    AddBookmark {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineAddBookmarkPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-bookmark")]
    EditBookmark {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditBookmarkPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.set-transition")]
    SetTransition {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSetTransitionPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.remove-transition")]
    RemoveTransition {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineRemoveTransitionPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.set-effect")]
    SetEffect {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSetEffectPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.remove-effect")]
    RemoveEffect {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineRemoveEffectPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.set-mask")]
    SetMask {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSetMaskPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.remove-mask")]
    RemoveMask {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineRemoveMaskPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.set-animation")]
    SetAnimation {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSetAnimationPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.remove-animation")]
    RemoveAnimation {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineRemoveAnimationPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.set-params")]
    SetParams {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSetParamsPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.set-element-state")]
    SetElementState {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineSetElementStatePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.toggle-source-audio")]
    ToggleSourceAudio {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineToggleSourceAudioPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-effect")]
    EditEffect {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditEffectPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-mask")]
    EditMask {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditMaskPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-transition")]
    EditTransition {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditTransitionPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.batch")]
    Batch {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineBatchPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-animation")]
    EditAnimation {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditAnimationPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-retime")]
    EditRetime {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditRetimePayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-movement")]
    EditMovement {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditMovementPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
    #[serde(rename = "timeline.edit-element")]
    EditElement {
        #[serde(
            rename = "commandId",
            deserialize_with = "deserialize_non_empty_string"
        )]
        command_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        #[serde(rename = "sceneId", deserialize_with = "deserialize_non_empty_string")]
        scene_id: String,
        payload: TimelineEditElementPayload,
        #[serde(
            rename = "mergeKey",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        merge_key: Option<String>,
        #[serde(
            rename = "recordHistory",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_non_null_option"
        )]
        record_history: Option<bool>,
    },
}

impl TimelineEditCommand {
    /// Stable wire tag for logging / history entries.
    pub fn kind_tag(&self) -> &'static str {
        match self {
            TimelineEditCommand::Insert { .. } => "timeline.insert",
            TimelineEditCommand::Trim { .. } => "timeline.trim",
            TimelineEditCommand::Resize { .. } => "timeline.resize",
            TimelineEditCommand::Move { .. } => "timeline.move",
            TimelineEditCommand::Split { .. } => "timeline.split",
            TimelineEditCommand::Delete { .. } => "timeline.delete",
            TimelineEditCommand::RippleDelete { .. } => "timeline.ripple-delete",
            TimelineEditCommand::AddTrack { .. } => "timeline.add-track",
            TimelineEditCommand::Duplicate { .. } => "timeline.duplicate",
            TimelineEditCommand::Paste { .. } => "timeline.paste",
            TimelineEditCommand::SetTrackState { .. } => "timeline.set-track-state",
            TimelineEditCommand::RemoveTrack { .. } => "timeline.remove-track",
            TimelineEditCommand::AddBookmark { .. } => "timeline.add-bookmark",
            TimelineEditCommand::EditBookmark { .. } => "timeline.edit-bookmark",
            TimelineEditCommand::SetTransition { .. } => "timeline.set-transition",
            TimelineEditCommand::RemoveTransition { .. } => "timeline.remove-transition",
            TimelineEditCommand::SetEffect { .. } => "timeline.set-effect",
            TimelineEditCommand::RemoveEffect { .. } => "timeline.remove-effect",
            TimelineEditCommand::SetMask { .. } => "timeline.set-mask",
            TimelineEditCommand::RemoveMask { .. } => "timeline.remove-mask",
            TimelineEditCommand::SetAnimation { .. } => "timeline.set-animation",
            TimelineEditCommand::RemoveAnimation { .. } => "timeline.remove-animation",
            TimelineEditCommand::SetParams { .. } => "timeline.set-params",
            TimelineEditCommand::SetElementState { .. } => "timeline.set-element-state",
            TimelineEditCommand::ToggleSourceAudio { .. } => "timeline.toggle-source-audio",
            TimelineEditCommand::EditEffect { .. } => "timeline.edit-effect",
            TimelineEditCommand::EditMask { .. } => "timeline.edit-mask",
            TimelineEditCommand::EditTransition { .. } => "timeline.edit-transition",
            TimelineEditCommand::EditAnimation { .. } => "timeline.edit-animation",
            TimelineEditCommand::EditRetime { .. } => "timeline.edit-retime",
            TimelineEditCommand::EditMovement { .. } => "timeline.edit-movement",
            TimelineEditCommand::EditElement { .. } => "timeline.edit-element",
            TimelineEditCommand::Batch { .. } => "timeline.batch",
        }
    }

    /// Idempotency key shared by all kinds.
    pub fn command_id(&self) -> &str {
        match self {
            TimelineEditCommand::Insert { command_id, .. }
            | TimelineEditCommand::Trim { command_id, .. }
            | TimelineEditCommand::Resize { command_id, .. }
            | TimelineEditCommand::Move { command_id, .. }
            | TimelineEditCommand::Split { command_id, .. }
            | TimelineEditCommand::Delete { command_id, .. }
            | TimelineEditCommand::RippleDelete { command_id, .. }
            | TimelineEditCommand::AddTrack { command_id, .. }
            | TimelineEditCommand::Duplicate { command_id, .. }
            | TimelineEditCommand::Paste { command_id, .. }
            | TimelineEditCommand::SetTrackState { command_id, .. }
            | TimelineEditCommand::RemoveTrack { command_id, .. }
            | TimelineEditCommand::AddBookmark { command_id, .. }
            | TimelineEditCommand::EditBookmark { command_id, .. }
            | TimelineEditCommand::SetTransition { command_id, .. }
            | TimelineEditCommand::RemoveTransition { command_id, .. }
            | TimelineEditCommand::SetEffect { command_id, .. }
            | TimelineEditCommand::RemoveEffect { command_id, .. }
            | TimelineEditCommand::SetMask { command_id, .. }
            | TimelineEditCommand::RemoveMask { command_id, .. }
            | TimelineEditCommand::SetAnimation { command_id, .. }
            | TimelineEditCommand::RemoveAnimation { command_id, .. }
            | TimelineEditCommand::SetParams { command_id, .. }
            | TimelineEditCommand::SetElementState { command_id, .. }
            | TimelineEditCommand::ToggleSourceAudio { command_id, .. }
            | TimelineEditCommand::EditEffect { command_id, .. }
            | TimelineEditCommand::EditMask { command_id, .. }
            | TimelineEditCommand::EditTransition { command_id, .. }
            | TimelineEditCommand::EditAnimation { command_id, .. }
            | TimelineEditCommand::EditRetime { command_id, .. }
            | TimelineEditCommand::EditMovement { command_id, .. }
            | TimelineEditCommand::EditElement { command_id, .. }
            | TimelineEditCommand::Batch { command_id, .. } => command_id,
        }
    }

    /// Optimistic-concurrency precondition shared by all kinds.
    pub fn expected_revision(&self) -> u64 {
        match self {
            TimelineEditCommand::Insert {
                expected_revision, ..
            }
            | TimelineEditCommand::Trim {
                expected_revision, ..
            }
            | TimelineEditCommand::Resize {
                expected_revision, ..
            }
            | TimelineEditCommand::Move {
                expected_revision, ..
            }
            | TimelineEditCommand::Split {
                expected_revision, ..
            }
            | TimelineEditCommand::Delete {
                expected_revision, ..
            }
            | TimelineEditCommand::RippleDelete {
                expected_revision, ..
            }
            | TimelineEditCommand::AddTrack {
                expected_revision, ..
            }
            | TimelineEditCommand::Duplicate {
                expected_revision, ..
            }
            | TimelineEditCommand::Paste {
                expected_revision, ..
            }
            | TimelineEditCommand::SetTrackState {
                expected_revision, ..
            }
            | TimelineEditCommand::RemoveTrack {
                expected_revision, ..
            }
            | TimelineEditCommand::AddBookmark {
                expected_revision, ..
            }
            | TimelineEditCommand::EditBookmark {
                expected_revision, ..
            }
            | TimelineEditCommand::SetTransition {
                expected_revision, ..
            }
            | TimelineEditCommand::RemoveTransition {
                expected_revision, ..
            }
            | TimelineEditCommand::SetEffect {
                expected_revision, ..
            }
            | TimelineEditCommand::RemoveEffect {
                expected_revision, ..
            }
            | TimelineEditCommand::SetMask {
                expected_revision, ..
            }
            | TimelineEditCommand::RemoveMask {
                expected_revision, ..
            }
            | TimelineEditCommand::SetAnimation {
                expected_revision, ..
            }
            | TimelineEditCommand::RemoveAnimation {
                expected_revision, ..
            }
            | TimelineEditCommand::SetParams {
                expected_revision, ..
            }
            | TimelineEditCommand::SetElementState {
                expected_revision, ..
            }
            | TimelineEditCommand::ToggleSourceAudio {
                expected_revision, ..
            }
            | TimelineEditCommand::EditEffect {
                expected_revision, ..
            }
            | TimelineEditCommand::EditMask {
                expected_revision, ..
            }
            | TimelineEditCommand::EditTransition {
                expected_revision, ..
            }
            | TimelineEditCommand::EditAnimation {
                expected_revision, ..
            }
            | TimelineEditCommand::EditRetime {
                expected_revision, ..
            }
            | TimelineEditCommand::EditMovement {
                expected_revision, ..
            }
            | TimelineEditCommand::EditElement {
                expected_revision, ..
            }
            | TimelineEditCommand::Batch {
                expected_revision, ..
            } => *expected_revision,
        }
    }

    /// Gesture-coalescing key (envelope-level, Task 2.1): edits
    /// sharing a mergeKey collapse into one undo entry.
    pub fn merge_key(&self) -> Option<&str> {
        match self {
            TimelineEditCommand::Insert { merge_key, .. }
            | TimelineEditCommand::Trim { merge_key, .. }
            | TimelineEditCommand::Resize { merge_key, .. }
            | TimelineEditCommand::Move { merge_key, .. }
            | TimelineEditCommand::Split { merge_key, .. }
            | TimelineEditCommand::Delete { merge_key, .. }
            | TimelineEditCommand::RippleDelete { merge_key, .. }
            | TimelineEditCommand::AddTrack { merge_key, .. }
            | TimelineEditCommand::Duplicate { merge_key, .. }
            | TimelineEditCommand::Paste { merge_key, .. }
            | TimelineEditCommand::SetTrackState { merge_key, .. }
            | TimelineEditCommand::RemoveTrack { merge_key, .. }
            | TimelineEditCommand::AddBookmark { merge_key, .. }
            | TimelineEditCommand::EditBookmark { merge_key, .. }
            | TimelineEditCommand::SetTransition { merge_key, .. }
            | TimelineEditCommand::RemoveTransition { merge_key, .. }
            | TimelineEditCommand::SetEffect { merge_key, .. }
            | TimelineEditCommand::RemoveEffect { merge_key, .. }
            | TimelineEditCommand::SetMask { merge_key, .. }
            | TimelineEditCommand::RemoveMask { merge_key, .. }
            | TimelineEditCommand::SetAnimation { merge_key, .. }
            | TimelineEditCommand::RemoveAnimation { merge_key, .. }
            | TimelineEditCommand::SetParams { merge_key, .. }
            | TimelineEditCommand::SetElementState { merge_key, .. }
            | TimelineEditCommand::ToggleSourceAudio { merge_key, .. }
            | TimelineEditCommand::EditEffect { merge_key, .. }
            | TimelineEditCommand::EditMask { merge_key, .. }
            | TimelineEditCommand::EditTransition { merge_key, .. }
            | TimelineEditCommand::EditAnimation { merge_key, .. }
            | TimelineEditCommand::EditRetime { merge_key, .. }
            | TimelineEditCommand::EditMovement { merge_key, .. }
            | TimelineEditCommand::EditElement { merge_key, .. }
            | TimelineEditCommand::Batch { merge_key, .. } => merge_key.as_deref(),
        }
    }

    /// Whether a successful edit records history; omission preserves legacy behavior.
    pub fn records_history(&self) -> bool {
        match self {
            TimelineEditCommand::Insert { record_history, .. }
            | TimelineEditCommand::Trim { record_history, .. }
            | TimelineEditCommand::Resize { record_history, .. }
            | TimelineEditCommand::Move { record_history, .. }
            | TimelineEditCommand::Split { record_history, .. }
            | TimelineEditCommand::Delete { record_history, .. }
            | TimelineEditCommand::RippleDelete { record_history, .. }
            | TimelineEditCommand::AddTrack { record_history, .. }
            | TimelineEditCommand::Duplicate { record_history, .. }
            | TimelineEditCommand::Paste { record_history, .. }
            | TimelineEditCommand::SetTrackState { record_history, .. }
            | TimelineEditCommand::RemoveTrack { record_history, .. }
            | TimelineEditCommand::AddBookmark { record_history, .. }
            | TimelineEditCommand::EditBookmark { record_history, .. }
            | TimelineEditCommand::SetTransition { record_history, .. }
            | TimelineEditCommand::RemoveTransition { record_history, .. }
            | TimelineEditCommand::SetEffect { record_history, .. }
            | TimelineEditCommand::RemoveEffect { record_history, .. }
            | TimelineEditCommand::SetMask { record_history, .. }
            | TimelineEditCommand::RemoveMask { record_history, .. }
            | TimelineEditCommand::SetAnimation { record_history, .. }
            | TimelineEditCommand::RemoveAnimation { record_history, .. }
            | TimelineEditCommand::SetParams { record_history, .. }
            | TimelineEditCommand::SetElementState { record_history, .. }
            | TimelineEditCommand::ToggleSourceAudio { record_history, .. }
            | TimelineEditCommand::EditMask { record_history, .. }
            | TimelineEditCommand::EditEffect { record_history, .. }
            | TimelineEditCommand::EditTransition { record_history, .. }
            | TimelineEditCommand::EditAnimation { record_history, .. }
            | TimelineEditCommand::EditRetime { record_history, .. }
            | TimelineEditCommand::EditMovement { record_history, .. }
            | TimelineEditCommand::EditElement { record_history, .. }
            | TimelineEditCommand::Batch { record_history, .. } => record_history.unwrap_or(true),
        }
    }

    /// Explicit scene target shared by all kinds.
    pub fn scene_id(&self) -> &str {
        match self {
            TimelineEditCommand::Insert { scene_id, .. }
            | TimelineEditCommand::Trim { scene_id, .. }
            | TimelineEditCommand::Resize { scene_id, .. }
            | TimelineEditCommand::Move { scene_id, .. }
            | TimelineEditCommand::Split { scene_id, .. }
            | TimelineEditCommand::Delete { scene_id, .. }
            | TimelineEditCommand::RippleDelete { scene_id, .. }
            | TimelineEditCommand::AddTrack { scene_id, .. }
            | TimelineEditCommand::Duplicate { scene_id, .. }
            | TimelineEditCommand::Paste { scene_id, .. }
            | TimelineEditCommand::SetTrackState { scene_id, .. }
            | TimelineEditCommand::RemoveTrack { scene_id, .. }
            | TimelineEditCommand::AddBookmark { scene_id, .. }
            | TimelineEditCommand::EditBookmark { scene_id, .. }
            | TimelineEditCommand::SetTransition { scene_id, .. }
            | TimelineEditCommand::RemoveTransition { scene_id, .. }
            | TimelineEditCommand::SetEffect { scene_id, .. }
            | TimelineEditCommand::RemoveEffect { scene_id, .. }
            | TimelineEditCommand::SetMask { scene_id, .. }
            | TimelineEditCommand::RemoveMask { scene_id, .. }
            | TimelineEditCommand::SetAnimation { scene_id, .. }
            | TimelineEditCommand::RemoveAnimation { scene_id, .. }
            | TimelineEditCommand::SetParams { scene_id, .. }
            | TimelineEditCommand::SetElementState { scene_id, .. }
            | TimelineEditCommand::ToggleSourceAudio { scene_id, .. }
            | TimelineEditCommand::EditEffect { scene_id, .. }
            | TimelineEditCommand::EditMask { scene_id, .. }
            | TimelineEditCommand::EditTransition { scene_id, .. }
            | TimelineEditCommand::EditAnimation { scene_id, .. }
            | TimelineEditCommand::EditRetime { scene_id, .. }
            | TimelineEditCommand::EditMovement { scene_id, .. }
            | TimelineEditCommand::EditElement { scene_id, .. }
            | TimelineEditCommand::Batch { scene_id, .. } => scene_id,
        }
    }
}

/// Future returned by [`TimelineEditExecutor::execute`].
pub type BoxedEditFuture<'a> = Pin<Box<dyn Future<Output = EditExecution> + Send + 'a>>;

/// Executor seam: converts a wire command into the next bare scene payload
/// on a draft. [`crate::TimelineSdkExecutor`] provides the production SDK
/// implementation; hosts may inject an alternative for specialized engines.
pub trait TimelineEditExecutor: Send + Sync {
    /// Returns the re-encoded scene payload when the edit applies, or
    /// a `(reason, detail)` rejection. `document` is the current
    /// document as canonical JSON (read-only draft input).
    fn execute<'a>(
        &'a self,
        document: &'a serde_json::Value,
        command: &'a TimelineEditCommand,
    ) -> BoxedEditFuture<'a>;
}

/// SDK-level execution outcome (payload-level, pre-commit).
#[derive(Debug, Clone)]
pub enum EditExecution {
    Applied {
        scene_id: String,
        scene_payload: serde_json::Value,
    },
    AppliedWithSettings {
        scene_id: String,
        scene_payload: serde_json::Value,
        project_settings: serde_json::Value,
    },
    AppliedWithDocumentChanges {
        scene_id: String,
        scene_payload: serde_json::Value,
        related_scenes: Vec<rimecut_timeline::ScenePayloadUpdate>,
        project_settings: Option<serde_json::Value>,
    },
    Rejected {
        reason: String,
        detail: String,
    },
}

/// Union result shape executors return (Task 0.4 wires it into the
/// Session trait).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum TimelineEditResult {
    #[serde(rename = "applied")]
    Applied {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "nextRevision")]
        next_revision: ProjectRevision,
        patch: ProjectPatch,
        #[serde(rename = "undoToken")]
        undo_token: String,
        document: crate::project_document::ProjectDocument,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        history: Option<crate::edit_history::SessionHistoryState>,
    },
    #[serde(rename = "failed")]
    Failed {
        #[serde(rename = "commandId")]
        command_id: String,
        error: EngineError,
    },
    #[serde(rename = "unchanged")]
    Unchanged {
        #[serde(rename = "commandId")]
        command_id: String,
        revision: ProjectRevision,
        document: crate::project_document::ProjectDocument,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        history: Option<crate::edit_history::SessionHistoryState>,
    },
}

/// Boundary validator mirroring the TS `parseTimelineEditCommand`:
/// accepts a raw JSON value that matches the frozen v1 schema and
/// returns it typed, or `None` for any drift. Strictness (unknown
/// kinds/fields) is enforced by serde's `deny_unknown_fields`.
pub fn parse_timeline_edit_command(value: &serde_json::Value) -> Option<TimelineEditCommand> {
    serde_json::from_value(value.clone()).ok()
}
