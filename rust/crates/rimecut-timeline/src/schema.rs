//! Typed mirror of `apps/web/src/lib/timeline/types.ts` (`TScene`,
//! tracks, elements). Field-by-field wire-compatible: `#[serde(default)]`
//! mirrors TS optionality; unknown additive fields are captured in
//! `#[serde(flatten)] extra` so payloads authored by newer web builds
//! round-trip losslessly (canonical-JSON compared in golden tests).
//!
//! Non-portable fields (`AudioBuffer`, pixel payloads) never cross the
//! headless session in serialised form: the web adapter's
//! `assertNoPixelPayload` guard rejects pixel data and `AudioBuffer`
//! references stay worker-side. `buffer` therefore has no field here; if
//! a payload ever carries it, `extra` preserves it verbatim.
//!
//! Times are raw tick counts (`crate::MediaTime = i64`,
//! `time::TICKS_PER_SECOND = 120_000`) matching the branded number type
//! in `apps/web/src/lib/wasm/media-time.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::MediaTime;

/// `payloadSchemaVersion` the web adapter stamps into every scene ref
/// (`apps/web/src/core/managers/headless-project-adapter.ts`, constant `1`).
pub const T_SCENE_PAYLOAD_SCHEMA_VERSION: u32 = 1;

/// `ParamValues` — `Record<string, number | string | boolean>`.
pub type ElementParamValues = BTreeMap<String, Value>;

/// `TrackTransition` — transition between two adjacent elements on a
/// video track (`apps/web/src/lib/timeline/types.ts:21`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackTransition {
    pub id: String,
    #[serde(rename = "type")]
    pub transition_type: String,
    pub duration: MediaTime,
    #[serde(default)]
    pub params: ElementParamValues,
    pub enabled: bool,
    pub element_a_id: String,
    pub element_b_id: String,
}

/// `Bookmark` (`types.ts:31`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub time: MediaTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<MediaTime>,
}

/// Serialise an `f64` the way JavaScript `JSON.stringify` prints `Number`:
/// integral values drop the trailing `.0` (`2` not `2.0`). TS round-trip
/// parity requires this — `rate: 2` in, `rate: 2` out.
fn serialize_json_number<S: serde::Serializer>(
    value: &f64,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    if value.is_finite() && value.fract() == 0.0 && value.abs() < 9.007_199_254_740_992e15 {
        serializer.serialize_i64(*value as i64)
    } else {
        serializer.serialize_f64(*value)
    }
}

/// Source-anchored speed curves and legacy constant retime documents.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RetimeConfig {
    Curve(CurveRetimeConfig),
    Constant(ConstantRetimeConfig),
}

impl RetimeConfig {
    /// Compile the portable scene contract for a native editing transaction.
    /// Render hosts retain this mapping instead of compiling it per frame.
    pub fn compile(&self) -> Result<time::CompiledRetime, String> {
        match self {
            Self::Constant(config) => Ok(time::CompiledRetime::constant(config.rate)),
            Self::Curve(config) => {
                let payload = serde_json::to_value(&config.points)
                    .map_err(|error| format!("retime points could not be encoded: {error}"))?;
                let points = serde_json::from_value(payload)
                    .map_err(|error| format!("retime points are invalid: {error}"))?;
                time::CompiledRetime::curve(points)
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConstantRetimeConfig {
    #[serde(serialize_with = "serialize_json_number")]
    pub rate: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintain_pitch: Option<bool>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum CurveRetimeMode {
    #[serde(rename = "curve")]
    Curve,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurveRetimeConfig {
    pub mode: CurveRetimeMode,
    pub points: Vec<RetimeSpeedPoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintain_pitch: Option<bool>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetimeSpeedPoint {
    pub id: String,
    pub source_time: MediaTime,
    #[serde(serialize_with = "serialize_json_number")]
    pub rate: f64,
    pub segment_to_next: String,
    pub tangent_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_handle: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right_handle: Option<Value>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `Effect` — as attached to an element (`apps/web/src/lib/effects/types.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Effect {
    pub id: String,
    #[serde(rename = "type")]
    pub effect_type: String,
    #[serde(default)]
    pub params: ElementParamValues,
    pub enabled: bool,
}

/// `Mask` — union over builtin shapes + freeform (`apps/web/src/lib/masks/types.ts`).
/// `params` stays loose (`RectangleMaskParams`, `TextMaskParams`, … vary by
/// `type`); the SDK round-trips mask geometry without interpreting it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mask {
    pub id: String,
    #[serde(rename = "type")]
    pub mask_type: String,
    #[serde(default)]
    pub params: Value,
}

/// `MovementRange` (`packages/api/src/movement.ts:19`). `channels` /
/// `params` stay loose — evaluation lives in the `time` crate's movement
/// module when a slice needs it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MovementRange {
    pub id: String,
    pub preset_id: String,
    pub label: String,
    pub start_time: MediaTime,
    pub duration: MediaTime,
    #[serde(serialize_with = "serialize_json_number")]
    pub curve_start: f64,
    #[serde(serialize_with = "serialize_json_number")]
    pub curve_end: f64,
    #[serde(default)]
    pub channels: Value,
    #[serde(default)]
    pub params: Value,
}

/// `ElementAnimations` — keyed by animation property path
/// (`transform.positionX`, …). Values stay loose (`ChannelData` shape,
/// `apps/web/src/lib/animation/types.ts:111`); keyframe evaluation is a
/// later convergence slice.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementAnimations(pub BTreeMap<String, Value>);

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

/// `TScene` — the scene document carried inside `ProjectSceneRef.payload`
/// (`types.ts:38`).
///
/// `created_at` / `updated_at` are ISO strings: TS `Date` serialises to a
/// string through Tauri IPC / JSON; the adapter's pixel-payload guard
/// runs before serialisation. `templateMeta` and other additive fields
/// ride in `extra` verbatim.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TScene {
    pub id: String,
    pub name: String,
    pub is_main: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<i32>,
    pub tracks: SceneTracks,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    pub created_at: String,
    pub updated_at: String,
    /// Additive/unknown fields (incl. `templateMeta`) preserved verbatim.
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

impl TScene {
    /// Iterate every track in stable order: overlay → main → audio.
    pub fn all_tracks(&self) -> impl Iterator<Item = &TimelineTrack> {
        self.tracks
            .overlay
            .iter()
            .chain(std::iter::once(self.tracks.main.as_track()))
            .chain(self.tracks.audio.iter())
    }

    /// Iterate every track mutably, in the same stable order.
    pub fn all_tracks_mut(&mut self) -> impl Iterator<Item = &mut TimelineTrack> {
        self.tracks
            .overlay
            .iter_mut()
            .chain(std::iter::once(self.tracks.main.as_track_mut()))
            .chain(self.tracks.audio.iter_mut())
    }

    /// Find a track by id (any type).
    pub fn track(&self, track_id: &str) -> Option<&TimelineTrack> {
        self.all_tracks().find(|t| t.id() == track_id)
    }

    /// Find a track by id, mutably.
    pub fn track_mut(&mut self, track_id: &str) -> Option<&mut TimelineTrack> {
        self.all_tracks_mut().find(|t| t.id() == track_id)
    }

    /// Read-only element lookup together with its track.
    pub fn element_with_track(
        &self,
        element_id: &str,
    ) -> Option<(&TimelineElement, &TimelineTrack)> {
        for track in self.all_tracks() {
            for element in track.elements() {
                if element.base().id == element_id {
                    return Some((element, track));
                }
            }
        }
        None
    }

    /// Mutable element lookup by id, across every track.
    pub fn element_mut(&mut self, element_id: &str) -> Option<&mut TimelineElement> {
        for track in self.all_tracks_mut() {
            if let Some(element) = track
                .elements_mut()
                .iter_mut()
                .find(|e| e.base().id == element_id)
            {
                return Some(element);
            }
        }
        None
    }

    /// Resolve (trackId, index) for an element id.
    pub fn element_anchor(&self, element_id: &str) -> Option<ElementAnchor> {
        for track in self.all_tracks() {
            for (index, element) in track.elements().iter().enumerate() {
                if element.base().id == element_id {
                    return Some(ElementAnchor {
                        track_id: track.id().to_string(),
                        index,
                    });
                }
            }
        }
        None
    }

    /// Empty scene with one main video track. `created_at` / `updated_at`
    /// are host clock ISO strings; the host owns the clock.
    pub fn empty(
        scene_id: &str,
        name: &str,
        created_at: &str,
        main_track_id: &str,
        main_track_name: &str,
    ) -> Self {
        TScene {
            id: scene_id.to_string(),
            name: name.to_string(),
            is_main: true,
            order: None,
            tracks: SceneTracks {
                overlay: Vec::new(),
                main: MainVideoTrack::new(VideoTrack {
                    id: main_track_id.to_string(),
                    name: main_track_name.to_string(),
                    elements: Vec::new(),
                    transitions: None,
                    muted: false,
                    hidden: false,
                }),
                audio: Vec::new(),
                extra: Map::new(),
            },
            bookmarks: Vec::new(),
            created_at: created_at.to_string(),
            updated_at: created_at.to_string(),
            extra: Map::new(),
        }
    }
}

impl TScene {
    /// Borrow the main video track. `MainVideoTrack::deserialize` rejects
    /// non-video main tracks, so `match` on the `Video` variant is
    /// exhaustive; the non-video arm is unreachable by construction.
    pub fn main_track(&self) -> &VideoTrack {
        match self.tracks.main.as_track() {
            TimelineTrack::Video(track) => track,
            // Constructed from `TimelineTrack::Video` only — see
            // `MainVideoTrack::new` / `Deserialize`. Unreachable by
            // construction; panic is the only sound fallback.
            _ => unreachable!("main track is always the video variant"),
        }
    }
}

/// (trackId, index) address of an element inside a scene.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementAnchor {
    pub track_id: String,
    pub index: usize,
}

/// `SceneTracks` (`types.ts:98`) — one main video track plus
/// overlay/audio lists. On the wire `main` is a full tagged `VideoTrack`
/// object (`type:"video"`), hence the newtype.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneTracks {
    #[serde(default)]
    pub overlay: Vec<TimelineTrack>,
    pub main: MainVideoTrack,
    #[serde(default)]
    pub audio: Vec<TimelineTrack>,
    /// Unknown track groups (e.g. `effect` / `graphic` on some
    /// persisted scenes) survive the typed round-trip verbatim —
    /// payload-level byte fidelity across executor re-encodes.
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// Wire form of `SceneTracks.main` — a `TimelineTrack` that must
/// deserialise as the `video` variant and always re-serialises with the
/// `type:"video"` tag, matching the TS `VideoTrack` shape.
#[derive(Debug, Clone, PartialEq)]
pub struct MainVideoTrack(TimelineTrack);

impl MainVideoTrack {
    pub fn new(track: VideoTrack) -> Self {
        MainVideoTrack(TimelineTrack::Video(track))
    }

    /// The wrapped track. Pattern-match on the `Video` variant where the
    /// concrete `VideoTrack` is needed — the `Deserialize` impl guarantees
    /// only `Video` can occur, so a `match` arm is exhaustive without a
    /// panic fallback.
    pub fn as_track(&self) -> &TimelineTrack {
        &self.0
    }

    pub fn as_track_mut(&mut self) -> &mut TimelineTrack {
        &mut self.0
    }

    /// The track id (delegates to the wrapped video track).
    pub fn id(&self) -> &str {
        self.0.id()
    }
}

impl Serialize for MainVideoTrack {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for MainVideoTrack {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let track = TimelineTrack::deserialize(deserializer)?;
        match track {
            TimelineTrack::Video(video) => Ok(MainVideoTrack(TimelineTrack::Video(video))),
            other => Err(serde::de::Error::custom(format!(
                "SceneTracks.main must be a video track, got type {:?}",
                other.type_tag()
            ))),
        }
    }
}

// ---------------------------------------------------------------------------
// Tracks
// ---------------------------------------------------------------------------

/// `TimelineTrack` — wire-tagged union (`types.ts:89`): the `type`
/// discriminant travels with the object exactly as in TS.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TimelineTrack {
    Video(VideoTrack),
    Text(TextTrack),
    Audio(AudioTrack),
    Graphic(GraphicTrack),
    Effect(EffectTrack),
}

impl TimelineTrack {
    pub fn id(&self) -> &str {
        match self {
            TimelineTrack::Video(t) => &t.id,
            TimelineTrack::Text(t) => &t.id,
            TimelineTrack::Audio(t) => &t.id,
            TimelineTrack::Graphic(t) => &t.id,
            TimelineTrack::Effect(t) => &t.id,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            TimelineTrack::Video(t) => &t.name,
            TimelineTrack::Text(t) => &t.name,
            TimelineTrack::Audio(t) => &t.name,
            TimelineTrack::Graphic(t) => &t.name,
            TimelineTrack::Effect(t) => &t.name,
        }
    }

    /// Discriminant string on the wire (`"video"`, `"text"`, …).
    pub fn type_tag(&self) -> &'static str {
        match self {
            TimelineTrack::Video(_) => "video",
            TimelineTrack::Text(_) => "text",
            TimelineTrack::Audio(_) => "audio",
            TimelineTrack::Graphic(_) => "graphic",
            TimelineTrack::Effect(_) => "effect",
        }
    }

    pub fn hidden(&self) -> bool {
        match self {
            TimelineTrack::Video(t) => t.hidden,
            TimelineTrack::Text(t) => t.hidden,
            // AudioTrack has no `hidden` field in TS.
            TimelineTrack::Audio(_) => false,
            TimelineTrack::Graphic(t) => t.hidden,
            TimelineTrack::Effect(t) => t.hidden,
        }
    }

    /// Elements in declaration order, regardless of variant.
    pub fn elements(&self) -> &[TimelineElement] {
        match self {
            TimelineTrack::Video(t) => &t.elements,
            TimelineTrack::Text(t) => &t.elements,
            TimelineTrack::Audio(t) => &t.elements,
            TimelineTrack::Graphic(t) => &t.elements,
            TimelineTrack::Effect(t) => &t.elements,
        }
    }

    pub fn elements_mut(&mut self) -> &mut Vec<TimelineElement> {
        match self {
            TimelineTrack::Video(t) => &mut t.elements,
            TimelineTrack::Text(t) => &mut t.elements,
            TimelineTrack::Audio(t) => &mut t.elements,
            TimelineTrack::Graphic(t) => &mut t.elements,
            TimelineTrack::Effect(t) => &mut t.elements,
        }
    }
}

/// `VideoTrack` (`types.ts:57`). Wire form carries `type:"video"` via the
/// enum tag; the stored struct omits it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoTrack {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub elements: Vec<TimelineElement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transitions: Option<Vec<TrackTransition>>,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub hidden: bool,
}

/// `TextTrack` (`types.ts:65`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextTrack {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub elements: Vec<TimelineElement>,
    #[serde(default)]
    pub hidden: bool,
}

/// `AudioTrack` (`types.ts:71`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrack {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub elements: Vec<TimelineElement>,
    #[serde(default)]
    pub muted: bool,
}

/// `GraphicTrack` (`types.ts:77`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphicTrack {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub elements: Vec<TimelineElement>,
    #[serde(default)]
    pub hidden: bool,
}

/// `EffectTrack` (`types.ts:83`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectTrack {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub elements: Vec<TimelineElement>,
    #[serde(default)]
    pub hidden: bool,
}

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

/// Fields shared by every element (`BaseTimelineElement`, `types.ts:127`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseElement {
    pub id: String,
    pub name: String,
    pub duration: MediaTime,
    pub start_time: MediaTime,
    pub trim_start: MediaTime,
    pub trim_end: MediaTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_duration: Option<MediaTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animations: Option<ElementAnimations>,
    #[serde(default)]
    pub params: ElementParamValues,
}

/// `TimelineElement` — wire-tagged union (`types.ts:218`). The `type`
/// discriminant travels with the object exactly as in TS
/// (`"template-clip"` is kebab-case on the wire).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TimelineElement {
    Video(VideoElement),
    Image(ImageElement),
    Audio(AudioElement),
    Text(TextElement),
    Sticker(StickerElement),
    Graphic(GraphicElement),
    Effect(EffectElement),
    #[serde(rename = "template-clip")]
    TemplateClip(Box<TemplateClipElement>),
}

impl TimelineElement {
    pub fn base(&self) -> &BaseElement {
        match self {
            TimelineElement::Video(e) => &e.base,
            TimelineElement::Image(e) => &e.base,
            TimelineElement::Audio(e) => &e.base,
            TimelineElement::Text(e) => &e.base,
            TimelineElement::Sticker(e) => &e.base,
            TimelineElement::Graphic(e) => &e.base,
            TimelineElement::Effect(e) => &e.base,
            TimelineElement::TemplateClip(e) => &e.base,
        }
    }

    pub fn base_mut(&mut self) -> &mut BaseElement {
        match self {
            TimelineElement::Video(e) => &mut e.base,
            TimelineElement::Image(e) => &mut e.base,
            TimelineElement::Audio(e) => &mut e.base,
            TimelineElement::Text(e) => &mut e.base,
            TimelineElement::Sticker(e) => &mut e.base,
            TimelineElement::Graphic(e) => &mut e.base,
            TimelineElement::Effect(e) => &mut e.base,
            TimelineElement::TemplateClip(e) => &mut e.base,
        }
    }

    /// Discriminant string on the wire (`"video"`, `"template-clip"`, …).
    pub fn type_tag(&self) -> &'static str {
        match self {
            TimelineElement::Video(_) => "video",
            TimelineElement::Image(_) => "image",
            TimelineElement::Audio(_) => "audio",
            TimelineElement::Text(_) => "text",
            TimelineElement::Sticker(_) => "sticker",
            TimelineElement::Graphic(_) => "graphic",
            TimelineElement::Effect(_) => "effect",
            TimelineElement::TemplateClip(_) => "template-clip",
        }
    }

    /// Local timeline interval: `[start_time, start_time + duration)`.
    pub fn span(&self) -> (MediaTime, MediaTime) {
        let base = self.base();
        (base.start_time, base.start_time + base.duration)
    }

    pub fn hidden(&self) -> bool {
        match self {
            TimelineElement::Video(e) => e.hidden.unwrap_or(false),
            TimelineElement::Image(e) => e.hidden.unwrap_or(false),
            TimelineElement::Text(e) => e.hidden.unwrap_or(false),
            TimelineElement::Sticker(e) => e.hidden.unwrap_or(false),
            TimelineElement::Graphic(e) => e.hidden.unwrap_or(false),
            TimelineElement::TemplateClip(e) => e.hidden.unwrap_or(false),
            // Audio/Effect elements have no `hidden` field in TS.
            TimelineElement::Audio(_) | TimelineElement::Effect(_) => false,
        }
    }

    /// Mutable access to the element's `params` map.
    pub fn params_mut(&mut self) -> &mut ElementParamValues {
        &mut self.base_mut().params
    }
}

/// `VideoElement` (`types.ts:139`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoElement {
    #[serde(flatten)]
    pub base: BaseElement,
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_source_audio_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retime: Option<RetimeConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<Vec<Effect>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub masks: Option<Vec<Mask>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaceable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub movements: Option<Vec<MovementRange>>,
    /// Additive/unknown fields preserved verbatim.
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `ImageElement` (`types.ts:151`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageElement {
    #[serde(flatten)]
    pub base: BaseElement,
    pub media_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<Vec<Effect>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub masks: Option<Vec<Mask>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaceable: Option<bool>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `AudioElement` (`types.ts:109-125`) — doubly tagged: `type:"audio"`
/// on the element union plus `sourceType` selecting the payload shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioElement {
    #[serde(flatten)]
    pub base: BaseElement,
    #[serde(flatten)]
    pub source: AudioSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retime: Option<RetimeConfig>,
    /// Additive/unknown fields preserved verbatim (incl. a stray
    /// `buffer` handle if one ever crosses the wire).
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `sourceType` sub-union of `AudioElement`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "sourceType", rename_all = "camelCase")]
pub enum AudioSource {
    Upload {
        #[serde(rename = "mediaId")]
        media_id: String,
    },
    Library {
        #[serde(rename = "sourceUrl")]
        source_url: String,
    },
}

/// `TextElement` (`types.ts:160`). `textAnimation` is additive today
/// (no SDK evaluation) and rides in `extra`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextElement {
    #[serde(flatten)]
    pub base: BaseElement,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<Vec<Effect>>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `StickerElement` (`types.ts:168`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickerElement {
    #[serde(flatten)]
    pub base: BaseElement,
    pub sticker_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intrinsic_width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intrinsic_height: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<Vec<Effect>>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `GraphicElement` (`types.ts:177`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphicElement {
    #[serde(flatten)]
    pub base: BaseElement,
    pub definition_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<Vec<Effect>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub masks: Option<Vec<Mask>>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `EffectElement` (`types.ts:185`) — a scene-wide effect on an effect track.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectElement {
    #[serde(flatten)]
    pub base: BaseElement,
    pub effect_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub masks: Option<Vec<Mask>>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}

/// `TemplateClipElement` (`types.ts:191`). `templateMeta` is presentation
/// metadata the SDK does not interpret — kept verbatim in `extra`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateClipElement {
    #[serde(flatten)]
    pub base: BaseElement,
    pub template_id: String,
    pub template_scene: TScene,
    #[serde(default)]
    pub text_overrides: BTreeMap<String, String>,
    #[serde(default)]
    pub media_overrides: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_trim_start_overrides: Option<BTreeMap<String, MediaTime>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Map::is_empty", flatten)]
    pub extra: Map<String, Value>,
}
