//! RimeCut video scopes wrapper.
//!
//! Wraps [`oximedia-scopes`](https://crates.io/crates/oximedia-scopes) behind a
//! RimeCut-shaped API so upper layers speak our `ScopeKind` / `ScopeFrame`
//! vocabulary and never see `oximedia_scopes::ScopeType` directly. This gives
//! us three cheap wins:
//!
//! 1. Future analyzer backends (a GPU compute path, a plugin-provided kind, a
//!    replacement CPU crate) plug into the same [`ScopeAnalyzer`] trait
//!    without touching the wasm bridge or the TS service.
//! 2. Input is the compositor's readback format — **RGBA8, row-major** —
//!    matching `copy_texture_to_buffer` output. The backend converts to
//!    oximedia's RGB24 expectation internally.
//! 3. Output is a canvas-ready RGBA8 [`ScopeFrame`] — the front-end paints it
//!    directly via `putImageData`, no second render.
//!
//! v1 exposes only [`ScopeKind::WaveformRgbParade`] and
//! [`ScopeKind::Vectorscope`] — see `docs/rimecut-feature-dev-scope-design.md`
//! §3 for the rationale (they form the minimum complete set for grading).

#![warn(missing_docs)]

mod backend;

pub use backend::OximediaAnalyzer;

use thiserror::Error;

/// One of the scope kinds RimeCut renders.
///
/// v1 covers the two-scope minimum complete set. Additional kinds (Luma
/// waveform, histogram, false-color, HDR) will land through the plugin
/// `scopes.registerKind` future point without changing this enum's semver
/// contract for existing variants.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ScopeKind {
    /// RGB parade waveform — three vertical scans, one per channel.
    ///
    /// Covers exposure + white balance in one view; the workhorse for grading.
    WaveformRgbParade,
    /// YUV vectorscope — Cb/Cr polar plot.
    ///
    /// Orthogonal to the waveform: hue as angle, saturation as radius.
    Vectorscope,
    /// RGB overlay waveform — all three channels drawn on the same axis so
    /// balance / clipping is visible without column-scanning three panels.
    /// Complements [`WaveformRgbParade`] side-by-side (CapCut's layout).
    WaveformRgbOverlay,
}

/// Static configuration for a scope analyzer.
///
/// `width` / `height` set the rendered scope image size (NOT the sampled
/// source size — the source size is passed per-call to
/// [`ScopeAnalyzer::analyze`]).
#[derive(Debug, Clone)]
pub struct ScopeConfig {
    /// Rendered scope image width in pixels.
    pub width: u32,
    /// Rendered scope image height in pixels.
    pub height: u32,
    /// Whether to draw the graticule (IRE lines, vectorscope color targets).
    pub show_graticule: bool,
    /// Whether to draw text labels alongside the graticule.
    pub show_labels: bool,
}

impl Default for ScopeConfig {
    fn default() -> Self {
        Self {
            width: 320,
            height: 320,
            show_graticule: true,
            show_labels: true,
        }
    }
}

/// One analyzed & rendered scope image, ready for `putImageData`.
#[derive(Debug, Clone)]
pub struct ScopeFrame {
    /// Rendered scope image width in pixels.
    pub width: u32,
    /// Rendered scope image height in pixels.
    pub height: u32,
    /// RGBA8 pixel buffer, row-major, length = `width * height * 4`.
    pub data: Vec<u8>,
    /// The kind this frame corresponds to.
    pub kind: ScopeKind,
}

/// Errors raised during scope analysis.
#[derive(Debug, Error)]
pub enum ScopeError {
    /// Provided frame buffer is smaller than `width * height * 4` bytes.
    #[error("frame data too small: expected {expected} bytes for {width}x{height} RGBA, got {got}")]
    FrameTooSmall {
        /// Expected minimum byte count.
        expected: usize,
        /// Actual byte count supplied by the caller.
        got: usize,
        /// Declared source frame width.
        width: u32,
        /// Declared source frame height.
        height: u32,
    },
    /// The underlying analyzer backend returned an error.
    #[error("scope backend error: {0}")]
    Backend(String),
}

/// Analyzer contract shared by every scope kind and every backend.
///
/// Implementations must be `Send + Sync` so they can be moved into a Web
/// Worker or shared across worker threads. The interface takes `&self` so
/// analysis is trivially thread-safe; put mutable state (histograms, caches)
/// behind interior mutability inside the concrete backend if needed.
pub trait ScopeAnalyzer: Send + Sync {
    /// Analyze one frame and return the rendered scope image for `kind`.
    ///
    /// # Arguments
    ///
    /// * `rgba` — source frame pixels, **RGBA8 row-major**, length must be
    ///   at least `width * height * 4` bytes. Extra trailing bytes are
    ///   ignored (compositor `copy_texture_to_buffer` may leave row padding).
    /// * `width` / `height` — source frame dimensions.
    /// * `kind` — which scope to render.
    fn analyze(
        &self,
        rgba: &[u8],
        width: u32,
        height: u32,
        kind: ScopeKind,
    ) -> Result<ScopeFrame, ScopeError>;
}
