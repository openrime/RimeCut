//! Additive insertion intent: legacy projection plus a complete portable element.
use crate::timeline_command::{
    PayloadVersion, TimelineElementSpec, TimelineParamValue, TrackTypeWire,
};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

fn non_empty<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let value = String::deserialize(d)?;
    if value.is_empty() {
        return Err(serde::de::Error::custom("ID must be non-empty"));
    }
    Ok(value)
}
fn optional<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    let value = Option::<T>::deserialize(d)?;
    value
        .ok_or_else(|| serde::de::Error::custom("explicit null is not allowed"))
        .map(Some)
}
fn optional_id<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    non_empty(d).map(Some)
}
fn safe_index<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    let value = optional::<D, u64>(d)?;
    if value.is_some_and(|v| v > 9_007_199_254_740_991) {
        return Err(serde::de::Error::custom("index exceeds safe integer range"));
    }
    Ok(value)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub enum TimelineInsertPlacement {
    Explicit {
        #[serde(rename = "trackId", deserialize_with = "non_empty")]
        track_id: String,
    },
    Auto {
        #[serde(rename = "newTrackId", deserialize_with = "non_empty")]
        new_track_id: String,
        #[serde(
            default,
            rename = "trackType",
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional"
        )]
        track_type: Option<TrackTypeWire>,
        #[serde(
            default,
            rename = "insertIndex",
            skip_serializing_if = "Option::is_none",
            deserialize_with = "safe_index"
        )]
        insert_index: Option<u64>,
    },
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineInsertMediaMetadata {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub width: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub height: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub fps: Option<f64>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineInsertCanvasSize {
    pub width: u32,
    pub height: u32,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineInsertDefaults {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub params: Option<BTreeMap<String, TimelineParamValue>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional"
    )]
    pub canvas_size: Option<TimelineInsertCanvasSize>,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineInsertPayload {
    pub payload_version: PayloadVersion,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_element_id: Option<String>,
    pub element: TimelineElementSpec,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_data: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placement: Option<TimelineInsertPlacement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_metadata: Option<TimelineInsertMediaMetadata>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub insertion_defaults: Option<TimelineInsertDefaults>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InsertWire {
    payload_version: PayloadVersion,
    #[serde(default, deserialize_with = "optional_id")]
    track_id: Option<String>,
    #[serde(default, deserialize_with = "optional_id")]
    before_element_id: Option<String>,
    element: TimelineElementSpec,
    #[serde(default, deserialize_with = "optional")]
    element_data: Option<Map<String, Value>>,
    #[serde(default, deserialize_with = "optional")]
    placement: Option<TimelineInsertPlacement>,
    #[serde(default, deserialize_with = "optional")]
    media_metadata: Option<TimelineInsertMediaMetadata>,
    #[serde(default, deserialize_with = "optional")]
    insertion_defaults: Option<TimelineInsertDefaults>,
}
impl<'de> Deserialize<'de> for TimelineInsertPayload {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let wire = InsertWire::deserialize(d)?;
        let fail = |message| serde::de::Error::custom(message);
        if wire.placement.is_none() {
            if wire.track_id.is_none()
                || wire.element_data.is_some()
                || wire.media_metadata.is_some()
                || wire.insertion_defaults.is_some()
            {
                return Err(fail(
                    "legacy insert needs trackId; full data/metadata/defaults require placement",
                ));
            }
        } else {
            if wire.track_id.is_some() || wire.before_element_id.is_some() {
                return Err(fail(
                    "placement cannot be combined with legacy trackId or beforeElementId",
                ));
            }
            let data = wire
                .element_data
                .as_ref()
                .ok_or_else(|| fail("placement requires complete elementData"))?;
            let projection =
                serde_json::to_value(&wire.element).map_err(serde::de::Error::custom)?;
            let projection = projection
                .as_object()
                .ok_or_else(|| fail("invalid element projection"))?;
            if projection.iter().any(|(key, value)| {
                data.get(key).is_none_or(|actual| {
                    rimecut_timeline::payload::canonical_json_string(actual)
                        != rimecut_timeline::payload::canonical_json_string(value)
                })
            }) {
                return Err(fail("elementData does not match base projection"));
            }
        }
        if let Some(media) = &wire.media_metadata {
            if media.width == Some(0)
                || media.height == Some(0)
                || media.fps.is_some_and(|v| !v.is_finite() || v <= 0.0)
            {
                return Err(fail("invalid media dimensions or FPS"));
            }
        }
        if wire
            .insertion_defaults
            .as_ref()
            .and_then(|v| v.canvas_size.as_ref())
            .is_some_and(|v| v.width == 0 || v.height == 0)
        {
            return Err(fail("canvas dimensions must be positive"));
        }
        Ok(Self {
            payload_version: wire.payload_version,
            track_id: wire.track_id,
            before_element_id: wire.before_element_id,
            element: wire.element,
            element_data: wire.element_data,
            placement: wire.placement,
            media_metadata: wire.media_metadata,
            insertion_defaults: wire.insertion_defaults,
        })
    }
}
