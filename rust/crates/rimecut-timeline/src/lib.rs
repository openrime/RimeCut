//! `rimecut-timeline` — L1 editing SDK for RimeCut
//! (docs/rimecut-cli-for-agent.md §2, Layer 1).
//!
//! This crate owns the **typed** view of the scene payload that the
//! headless contract treats as an opaque blob (`ProjectSceneRef.payload`
//! carries a `TScene` JSON document; `rust/crates/rimecut-headless`
//! never inspects it). Everything here is deliberately data-only and
//! host-independent: no DOM, no GPU, no async runtime.
//!
//! Layers:
//!
//! | module      | responsibility                                             |
//! |-------------|------------------------------------------------------------|
//! | [`schema`]  | typed mirror of `apps/web/src/lib/timeline/types.ts`        |
//! | [`edit`]    | fine-grained edit operations (add/move/trim/…)             |
//! | [`resolve`] | timeline evaluation: elements active at a given tick        |
//! | [`frame`]   | resolved scene → compositor `FrameDescriptor`               |
//! | [`history`] | project checkpoint / restore / log / diff                  |
//!
//! Wire compatibility rule: every struct here deserialises the exact
//! JSON `apps/web` serialises and re-serialises losslessly (round-trip
//! asserted by golden tests against fixtures shared with the TypeScript
//! test suite).

mod animation_channels;
mod animation_color;
mod animation_descriptor;
mod animation_domain;
mod animation_edit;
mod bookmark_domain;
mod duplicate_domain;
pub mod edit;
pub mod edit_exec;
mod edit_finalization;
mod effect_domain;
mod element_edit;
mod element_state_domain;
mod export_plan;
pub mod frame;
mod group_resize;
pub mod history;
mod insert_domain;
mod mask_domain;
mod mask_geometry;
mod movement_domain;
mod movement_edit;
mod panorama_migration;
pub use panorama_migration::migrate_panorama_scene;
mod params_domain;
mod paste_domain;
pub mod payload;
mod resize_domain;
pub mod resolve;
mod retime_domain;
mod retime_edit;
pub mod scene_frame;
pub mod schema;
mod split_domain;
pub mod template_sync;
mod track_domain;
mod transition_domain;

pub use animation_color::{format_animation_color, parse_animation_color};
pub use animation_edit::validate_raw_animation_edit as validate_animation_edit_payload;
pub use edit::{
    add_bookmark, add_element, add_track, move_element, new_scene, remove_element, remove_track,
    remove_transition, ripple_delete, set_param, set_transition, trim_element, RippleGapPolicy,
};
pub use edit_exec::{execute_edit_on_document, execute_edit_pair, EditExecOutcome, EditRejection};
pub use edit_finalization::{
    finalize_semantic_edit_settings, is_semantic_timeline_edit, project_duration_microseconds,
};
pub use effect_domain::validate_payload as validate_effect_edit_payload;
pub use element_edit::{apply_raw_element_edit, validate_element_edit_payload};
pub use export_plan::{
    build_export_plan, export_audio_windows, export_frame_time, resolve_export_bitrate,
    resolve_export_codec, resolve_export_dimensions, ticks_to_micros, ExportAudioWindow,
    ExportBitrateRequest, ExportDimensions, ExportDimensionsRequest, ExportFrameRate, ExportPlan,
    ExportPlanError, ExportPlanRequest, ExportQuality, ExportTailFrame, ExportVideoCodec,
};
pub use frame::{build_frame_descriptor, FrameBuildError};
pub use group_resize::{
    compute_group_resize, compute_group_resize_json, GroupResizeMember, GroupResizePatch,
    GroupResizeRequest, GroupResizeResult, GroupResizeUpdate, ResizeSide,
};
pub use history::{snapshot_document, HistoryEntry, ProjectHistory};
pub use mask_domain::validate_payload as validate_mask_edit_payload;
pub use movement_edit::validate_movement_edit_payload;
pub use payload::{
    assert_no_pixel_payload, next_expected_revision, portable_hash, raw_scene_payload,
    scene_from_payload, scene_to_payload, seconds_to_ticks, RawElement, RawElementLocation,
    RawScene, RawTrack, TIMELINE_OWNER_FEATURE_ID,
};
pub use resize_domain::{
    build_resize_members, build_resize_members_json, execute_resize, validate_resize_payload,
};
pub use resolve::{
    resolve_active_elements, resolve_scene_state, resolve_scene_state_with_geometry,
    ResolvedElement,
};
pub use retime_domain::{apply_raw_retime_update, compile_raw_retime, normalize_raw_retime};
pub use retime_edit::validate_retime_edit_payload;
pub use scene_frame::{
    build_scene_frame, collect_scene_video_instances, resolve_scene_frame_metadata,
    SceneFrameDiagnostic, SceneFrameMedia, SceneFrameMetadata, SceneFrameMetadataEntry,
    SceneFrameOutput, SceneFrameRequest, SceneFrameTexture, SceneVideoInstance,
};
pub use template_sync::{synchronize_template_scene_snapshots, ScenePayloadUpdate};
pub use transition_domain::validate_payload as validate_transition_edit_payload;

pub use schema::{
    AudioElement, AudioSource, Bookmark, Effect, ElementAnimations, ElementParamValues,
    GraphicElement, GraphicTrack, ImageElement, MainVideoTrack, Mask, MovementRange, RetimeConfig,
    SceneTracks, StickerElement, TScene, TemplateClipElement, TextElement, TextTrack,
    TimelineElement, TimelineTrack, TrackTransition, VideoElement, VideoTrack,
    T_SCENE_PAYLOAD_SCHEMA_VERSION,
};

use thiserror::Error;

/// `MediaTime` — ticks at `time::TICKS_PER_SECOND` (120_000), matching
/// the branded number type in `apps/web/src/lib/wasm/media-time.ts`.
pub type MediaTime = i64;

/// `payloadSchemaVersion` the web adapter stamps into every scene ref
/// (`apps/web/src/core/managers/headless-project-adapter.ts`).
pub const OWNER_FEATURE_ID: &str = "rimecut.timeline";

/// Error vocabulary for every SDK operation. Closed set — hosts map
/// these onto `EngineError` codes for the transport layer.
#[derive(Debug, Clone, Error, PartialEq)]
pub enum TimelineError {
    #[error("track not found: {id}")]
    TrackNotFound { id: String },
    #[error("element not found: {id}")]
    ElementNotFound { id: String },
    #[error("duplicate element id: {id}")]
    DuplicateElementId { id: String },
    #[error("element {element_id} cannot live on track type {track_type} (track {track_id})")]
    ElementTrackMismatch {
        element_id: String,
        track_id: String,
        track_type: String,
    },
    #[error("invalid times for element {element_id}: {reason}")]
    InvalidTimes { element_id: String, reason: String },
}

/// Alias kept for hosts that consumed the earlier private name.
pub type EditError = TimelineError;
