//! Pose types: yaw/pitch/roll radians and sample-indexed keyframes.

/// Head orientation as yaw / pitch / roll, in radians.
///
/// Same orientation as the panorama output camera. The decoder applies the
/// inverse view rotation and converts camera axes to ACN directional channels.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PoseYPR {
    /// Yaw about world +Y axis, radians.
    pub yaw_rad: f32,
    /// Pitch about world +X axis, radians.
    pub pitch_rad: f32,
    /// Roll about world +Z axis, radians.
    pub roll_rad: f32,
}

impl PoseYPR {
    /// Zero pose (all axes 0.0).
    pub const IDENTITY: Self = Self {
        yaw_rad: 0.0,
        pitch_rad: 0.0,
        roll_rad: 0.0,
    };

    /// Linear interpolation between two poses (component-wise). `t` is not
    /// clamped; caller passes 0..=1.
    pub fn lerp(a: Self, b: Self, t: f32) -> Self {
        Self {
            yaw_rad: a.yaw_rad + (b.yaw_rad - a.yaw_rad) * t,
            pitch_rad: a.pitch_rad + (b.pitch_rad - a.pitch_rad) * t,
            roll_rad: a.roll_rad + (b.roll_rad - a.roll_rad) * t,
        }
    }
}

/// A pose sample tagged with its clip-local sample index. Caller supplies a
/// sorted-by-`sample_index` slice to
/// [`crate::PanoramaAudioDecoder::render_planar_with_pose_keyframes`].
#[derive(Debug, Clone, Copy)]
pub struct PoseKeyframe {
    /// Sample index within the clip (0-based).
    pub sample_index: u64,
    /// Pose that applies at this sample.
    pub pose: PoseYPR,
}
