//! Shared types for RimeCut's tracking and optical-flow subsystem.
//!
//! This crate is intentionally dependency-free (only `std`).
//! An optional `serde` feature gates `Serialize`/`Deserialize` derives
//! for serialization in WASM or persistent state.

/// Conditional serde derives: enabled only with the `serde` feature.
#[cfg(feature = "serde")]
use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Macros
// ---------------------------------------------------------------------------

/// Helper macro to attach serde derives only when the feature is active.
macro_rules! cfg_serde {
    ($(#[$meta:meta])* $vis:vis struct $name:ident { $($body:tt)* }) => {
        #[derive(Debug, Clone, Copy, PartialEq)]
        #[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
        $(#[$meta])*
        $vis struct $name { $($body)* }
    };
    ($(#[$meta:meta])* $vis:vis enum $name:ident { $($body:tt)* }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        #[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
        $(#[$meta])*
        $vis enum $name { $($body)* }
    };
}

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

cfg_serde! {
    /// A detected feature point in image coordinates.
    ///
    /// - `x`, `y`: position in pixels (sub-pixel precision).
    /// - `score`: detector response strength (higher = more salient).
    pub struct KeyPoint {
        pub x: f32,
        pub y: f32,
        pub score: f32,
    }
}

cfg_serde! {
    /// Per-point tracking result produced by the optical-flow tracker.
    ///
    /// - `pos`: tracked position `(x, y)` in the destination frame.
    /// - `status`: whether the point was successfully tracked.
    /// - `error`: residual matching error (lower = better).
    pub struct TrackResult {
        pub pos: (f32, f32),
        pub status: TrackStatus,
        pub error: f32,
    }
}

cfg_serde! {
    /// Outcome of tracking a single point between frames.
    pub enum TrackStatus {
        /// Point successfully tracked to the new position.
        Tracked,
        /// Point moved outside the frame boundaries.
        OutOfBounds,
        /// Iterative search diverged (residual grew).
        Diverged,
        /// Surrounding patch has insufficient texture for matching.
        LowTexture,
        /// Forward-backward consistency check failed.
        FbInconsistent,
    }
}

cfg_serde! {
    /// Axis-aligned bounding box in **normalised** coordinates `[0, 1]`.
    ///
    /// - `x`, `y`: top-left corner.
    /// - `w`, `h`: width and height.
    pub struct BBox {
        pub x: f32,
        pub y: f32,
        pub w: f32,
        pub h: f32,
    }
}

cfg_serde! {
    /// A 2-D displacement (optical-flow) vector in pixels.
    pub struct FlowVector {
        pub dx: f32,
        pub dy: f32,
    }
}

// ---------------------------------------------------------------------------
// Phase 2 — trait stubs (not yet implemented)
// ---------------------------------------------------------------------------
//
// The following traits will be introduced in Phase 2 to abstract over
// different algorithm backends (CPU, GPU, WASM):
//
//   pub trait FeatureDetector {
//       fn detect(&self, gray: &[u8], width: u32, height: u32) -> Vec<KeyPoint>;
//   }
//
//   pub trait FlowEstimator {
//       fn estimate(&self, prev: &[u8], next: &[u8], points: &[KeyPoint],
//                   width: u32, height: u32) -> Vec<TrackResult>;
//   }
//
//   pub trait RegionTracker {
//       fn track_region(&mut self, prev: &[u8], next: &[u8],
//                       bbox: BBox, width: u32, height: u32) -> Option<BBox>;
//   }
//
//   pub trait ObjectDetector {
//       fn detect_objects(&self, frame: &[u8], width: u32, height: u32) -> Vec<BBox>;
//   }
//
// ---------------------------------------------------------------------------
