//! Panorama plugin's audio backend: First-Order Ambisonics decoder.
//!
//! Self-contained DSP: a cardioid virtual-mic stereo pair and embedded
//! measured-HRTF binaural filters (see [`real_hrir`]) over the crate's own
//! FOA rotation. 4-channel AmbiX (ACN + SN3D) input, 2-channel output,
//! YPR pose input in radians; see [`OutputLayout`].
//!
//! Pose changes between calls are smoothed by a 5 ms equal-power crossfade to
//! avoid clicks. Pose keyframes are linearly interpolated within a chunk.
//!
//! This crate depends **only** on [`thiserror`], and is consumed by
//! `plugin-panorama` through its package-scoped WASM artifact.

use thiserror::Error;

pub mod decoder;
pub mod pose;
mod real_hrir;
pub mod resample;

#[cfg(feature = "wasm")]
pub mod wasm;

pub use decoder::{BinauralIrChannel, CoefficientReport, LastChunkMatrices, PanoramaAudioDecoder};
pub use pose::{PoseKeyframe, PoseYPR};

/// Errors surfaced across the crate's public API.
#[derive(Debug, Error)]
pub enum PanoramaAudioError {
    /// Input channel count is not 4 (AmbiX first-order requirement).
    #[error("channel count must be 4 (ACN 1st-order), got {0}")]
    BadInputChannels(usize),

    /// Planar input arrays are not all `frames` long.
    #[error("planar input arrays have inconsistent lengths: {0:?}")]
    UnevenInputLength([usize; 4]),

    /// Output planar buffer is smaller than `frames`.
    #[error("output planar buffer too small: need {need}, got {got}")]
    OutputTooSmall { need: usize, got: usize },

    /// Internal DSP failure (e.g. non-finite camera pose).
    #[error("backend: {0}")]
    Backend(String),
}

/// Channel ordering + normalisation convention.
///
/// INSV / YouTube 360 = [`ChannelConvention::AmbiX`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelConvention {
    /// ACN order (W Y Z X) + SN3D normalisation. Matches oximedia-spatial's
    /// FOA decoder input.
    AmbiX,
    /// FuMa order (W X Y Z) + MaxN. UI does not currently expose this; kept
    /// so the wasm constructor's `convention` u32 param has semantic room.
    /// Selecting FuMa will remap W X Y Z → W Y Z X internally before decode.
    FuMa,
}

/// Output speaker/head layout produced by [`PanoramaAudioDecoder`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputLayout {
    /// Virtual-speaker stereo pair at ±30° (mirrored azimuths so lateral
    /// polarity matches [`OutputLayout::Binaural`]'s measured-HRTF filters).
    /// Lowest CPU. Default for non-headphone playback.
    Stereo,
    /// Binaural render through the embedded measured-HRTF channel filters
    /// (four 256-tap FIRs, one per ACN channel, right ear via mirror
    /// symmetry). No external SOFA assets required. For headphone playback.
    Binaural,
}
