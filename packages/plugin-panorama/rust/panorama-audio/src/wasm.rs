//! Wasm-bindgen surface for `panorama-audio`.
//!
//! The owning `plugin-panorama` package enables `features = ["wasm"]`. The
//! generated TypeScript classes are `PanoramaAudioDecoder` + `SpatialAudioPose`,
//! matching the design doc §4.2 / §4.3.
//!
//! Two render entry points:
//! - [`PanoramaAudioDecoder::render_with_keyframes`] — interleaved planar
//!   `[W|Y|Z|X]` in, `[L|R]` out. Simplest for JS side that already has one
//!   contiguous `Float32Array` per role.
//! - [`PanoramaAudioDecoder::render_from_audiodata_planes`] — six independent
//!   plane views (4 input + 2 output). Zero-copy target for WebCodecs
//!   `AudioSample.copyTo(..., { format: "f32-planar" })`.

use wasm_bindgen::prelude::*;

use crate::resample::Resampler4 as CoreResampler;
use crate::{
    ChannelConvention, OutputLayout, PanoramaAudioDecoder as CoreDecoder, PanoramaAudioError,
    PoseKeyframe, PoseYPR,
};

fn convention_from_u32(v: u32) -> Result<ChannelConvention, JsValue> {
    match v {
        0 => Ok(ChannelConvention::AmbiX),
        1 => Ok(ChannelConvention::FuMa),
        _ => Err(JsValue::from_str(&format!(
            "invalid convention: {v} (expected 0=AmbiX or 1=FuMa)"
        ))),
    }
}

fn layout_from_u32(v: u32) -> Result<OutputLayout, JsValue> {
    match v {
        0 => Ok(OutputLayout::Stereo),
        1 => Ok(OutputLayout::Binaural),
        _ => Err(JsValue::from_str(&format!(
            "invalid output_layout: {v} (expected 0=Stereo or 1=Binaural)"
        ))),
    }
}

fn err_to_js(e: PanoramaAudioError) -> JsValue {
    JsValue::from_str(&e.to_string())
}

/// A single yaw/pitch/roll pose in radians, exposed to JS as a class so that
/// `render` can accept an object without JSON marshalling.
#[wasm_bindgen]
#[derive(Debug, Clone, Copy)]
pub struct SpatialAudioPose {
    yaw_rad: f32,
    pitch_rad: f32,
    roll_rad: f32,
}

#[wasm_bindgen]
impl SpatialAudioPose {
    #[wasm_bindgen(constructor)]
    pub fn new(yaw_rad: f32, pitch_rad: f32, roll_rad: f32) -> Self {
        Self {
            yaw_rad,
            pitch_rad,
            roll_rad,
        }
    }
}

impl From<&SpatialAudioPose> for PoseYPR {
    fn from(p: &SpatialAudioPose) -> Self {
        Self {
            yaw_rad: p.yaw_rad,
            pitch_rad: p.pitch_rad,
            roll_rad: p.roll_rad,
        }
    }
}

/// JS-facing decoder handle.
///
/// Owns the underlying [`CoreDecoder`] and reusable scratch buffers so that
/// the two render entry points don't allocate on every call.
#[wasm_bindgen]
pub struct PanoramaAudioDecoder {
    inner: CoreDecoder,
    /// Per-plane scratch reused across `render_with_keyframes` calls to avoid
    /// splitting the interleaved input on every JS→wasm boundary crossing.
    scratch_w: Vec<f32>,
    scratch_y: Vec<f32>,
    scratch_z: Vec<f32>,
    scratch_x: Vec<f32>,
    scratch_l: Vec<f32>,
    scratch_r: Vec<f32>,
}

#[wasm_bindgen]
impl PanoramaAudioDecoder {
    /// Construct a decoder.
    ///
    /// - `convention`: `0` = AmbiX (ACN + SN3D, INSV / YouTube 360), `1` = FuMa
    ///   (WXYZ + MaxN, legacy Reaper). See [`crate::ChannelConvention`].
    /// - `output_layout`: `0` = Stereo (virtual speakers ±30°, low CPU),
    ///   `1` = Binaural (HRTF convolution, headphone-optimal, uses
    ///   oximedia-spatial's built-in 120-position synthetic HRTF). See
    ///   [`crate::OutputLayout`].
    /// - `sample_rate`: audio stream sample rate in Hz.
    #[wasm_bindgen(constructor)]
    pub fn new(
        convention: u32,
        output_layout: u32,
        sample_rate: u32,
    ) -> Result<PanoramaAudioDecoder, JsValue> {
        let convention = convention_from_u32(convention)?;
        let layout = layout_from_u32(output_layout)?;
        let inner =
            CoreDecoder::new_first_order(convention, layout, sample_rate).map_err(err_to_js)?;
        Ok(Self {
            inner,
            scratch_w: Vec::new(),
            scratch_y: Vec::new(),
            scratch_z: Vec::new(),
            scratch_x: Vec::new(),
            scratch_l: Vec::new(),
            scratch_r: Vec::new(),
        })
    }

    /// Render one chunk of Ambisonic input with a pose keyframe track.
    ///
    /// - `input_planar` length must equal `4 * frames`, laid out as
    ///   `[W[0..frames], Y[0..frames], Z[0..frames], X[0..frames]]`.
    /// - `output_planar` length must equal `2 * frames`, laid out as
    ///   `[L[0..frames], R[0..frames]]`.
    /// - `keyframes` is a stride-4 packed `Float32Array` of
    ///   `[sample_index_f32, yaw, pitch, roll, ...]`. May be empty; in that
    ///   case the decoder holds its last pose (or identity on the first call).
    pub fn render_with_keyframes(
        &mut self,
        input_planar: &[f32],
        output_planar: &mut [f32],
        frames: u32,
        keyframes: &[f32],
    ) -> Result<(), JsValue> {
        let frames = frames as usize;
        validate_lengths(input_planar.len(), output_planar.len(), frames)?;
        let (w, rest) = input_planar.split_at(frames);
        let (y, rest) = rest.split_at(frames);
        let (z, x) = rest.split_at(frames);

        let (out_l, out_r) = output_planar.split_at_mut(frames);
        let kf = decode_keyframes(keyframes)?;

        self.inner
            .render_planar_with_pose_keyframes([w, y, z, x], [out_l, out_r], &kf)
            .map_err(err_to_js)
    }

    /// WebCodecs-native variant: accept 4 independent planar `Float32Array`
    /// slices matching `AudioData.copyTo(dest, { planeIndex, format: "f32-planar" })`
    /// output, and write 2 independent output planes matching what a JS caller
    /// would pass into a new `AudioData({ format: "f32-planar", ... })`.
    ///
    /// All 6 slices must have exactly `frames` elements.
    pub fn render_from_audiodata_planes(
        &mut self,
        plane_w: &[f32],
        plane_y: &[f32],
        plane_z: &[f32],
        plane_x: &[f32],
        output_l: &mut [f32],
        output_r: &mut [f32],
        frames: u32,
        keyframes: &[f32],
    ) -> Result<(), JsValue> {
        let frames = frames as usize;
        // Every slice must be exactly `frames` long — this variant is stricter
        // than the interleaved one because the caller is explicitly providing
        // per-plane buffers with known sizes.
        for (name, len) in [
            ("plane_w", plane_w.len()),
            ("plane_y", plane_y.len()),
            ("plane_z", plane_z.len()),
            ("plane_x", plane_x.len()),
            ("output_l", output_l.len()),
            ("output_r", output_r.len()),
        ] {
            if len != frames {
                return Err(JsValue::from_str(&format!(
                    "{name} length {len} != frames {frames}"
                )));
            }
        }
        let kf = decode_keyframes(keyframes)?;
        self.inner
            .render_planar_with_pose_keyframes(
                [plane_w, plane_y, plane_z, plane_x],
                [output_l, output_r],
                &kf,
            )
            .map_err(err_to_js)
    }

    // ── Streaming API ─────────────────────────────────────────────────
    //
    // The batch entry points above materialise the entire clip in
    // `input_planar` / plane views. That's fine for short clips but blows
    // memory for hour-long AmbiX sources: 4 × 60 × 60 × 48000 × 4 B ≈
    // 2.6 GB of planar input alone, plus at least as much again for
    // rotated / decoded scratch. The streaming API below caps peak wasm
    // memory at O(chunk) — the caller pushes ~85 ms at a time and receives
    // the corresponding stereo output.

    /// Reset the internal stream cursor, delay lines, and per-chunk crossfade
    /// state. Call this at the start of every clip so pose keyframes align
    /// with sample 0 and no HRTF tail from the previous stream bleeds in.
    /// The pose keyframe track installed by
    /// [`Self::set_stream_keyframes`] is **not** cleared; call
    /// `set_stream_keyframes` again (with an empty array for identity pose)
    /// to swap it.
    pub fn reset_stream(&mut self) {
        self.inner.reset_stream();
    }

    /// Install the full-clip pose keyframe track once. `keyframes` is the
    /// same stride-4 packed `Float32Array` shape used by
    /// [`Self::render_with_keyframes`]:
    /// `[sample_index_f32, yaw, pitch, roll, sample_index_f32, ...]`. Pass
    /// an empty array to fall back to identity pose.
    ///
    /// Setting once + streaming avoids re-marshalling potentially millions
    /// of keyframes across the wasm boundary on every chunk (a 1-hour clip
    /// at 5 ms stride carries ~720 000 keyframes = 11.5 MB per chunk if
    /// re-sent).
    pub fn set_stream_keyframes(&mut self, keyframes: &[f32]) -> Result<(), JsValue> {
        let kf = decode_keyframes(keyframes)?;
        self.inner.set_stream_keyframes(&kf);
        Ok(())
    }

    /// Streaming counterpart to [`Self::render_from_audiodata_planes`]:
    /// push one bounded chunk of AmbiX input and receive the corresponding
    /// stereo output. All six slices must be exactly `frames` long.
    ///
    /// Advances the decoder's internal sample cursor by `frames`; the pose
    /// track installed via [`Self::set_stream_keyframes`] drives per-chunk
    /// rotations against the cursor. Crossfade seams between chunks are
    /// handled internally so callers do not need to overlap chunks.
    pub fn push_planar_chunk(
        &mut self,
        plane_w: &[f32],
        plane_y: &[f32],
        plane_z: &[f32],
        plane_x: &[f32],
        output_l: &mut [f32],
        output_r: &mut [f32],
        frames: u32,
    ) -> Result<(), JsValue> {
        let frames = frames as usize;
        for (name, len) in [
            ("plane_w", plane_w.len()),
            ("plane_y", plane_y.len()),
            ("plane_z", plane_z.len()),
            ("plane_x", plane_x.len()),
            ("output_l", output_l.len()),
            ("output_r", output_r.len()),
        ] {
            if len != frames {
                return Err(JsValue::from_str(&format!(
                    "{name} length {len} != frames {frames}"
                )));
            }
        }
        self.inner
            .push_planar_chunk([plane_w, plane_y, plane_z, plane_x], [output_l, output_r])
            .map_err(err_to_js)
    }

    /// Return a human-readable dump of the rotation matrix, stereo decode
    /// matrix, and 8 virtual-speaker gains this decoder would apply at
    /// `pose`. Cheap (no allocation of large buffers, no streaming state
    /// touched) but not free — the caller should invoke it once per clip
    /// (e.g. from the render entry point's diagnostic pass), NOT per chunk.
    pub fn debug_report(&self, pose: &SpatialAudioPose) -> String {
        self.inner
            .coefficient_report(PoseYPR::from(pose))
            .to_string()
    }

    /// Return the compact single-line summary of the matrix applied at the
    /// tail of the most recent `push_planar_chunk`, or an empty string
    /// before the first push. Format is one line ≤ ~200 chars; safe to
    /// call every chunk and let the JS side throttle emission.
    pub fn last_chunk_line(&self) -> String {
        match self.inner.last_chunk_matrices() {
            Some(m) => m.to_string(),
            None => String::new(),
        }
    }

    /// Total streaming samples pushed so far — lets the JS side gate log
    /// emission on wall-clock time without another Rust call.
    pub fn stream_cursor_samples(&self) -> u64 {
        self.inner
            .last_chunk_matrices()
            .map(|m| m.sample_cursor)
            .unwrap_or(0)
    }
}

fn validate_lengths(input_len: usize, output_len: usize, frames: usize) -> Result<(), JsValue> {
    if input_len != frames.saturating_mul(4) {
        return Err(JsValue::from_str(&format!(
            "input_planar length {input_len} != 4*frames ({})",
            frames.saturating_mul(4),
        )));
    }
    if output_len != frames.saturating_mul(2) {
        return Err(JsValue::from_str(&format!(
            "output_planar length {output_len} != 2*frames ({})",
            frames.saturating_mul(2),
        )));
    }
    Ok(())
}

fn decode_keyframes(packed: &[f32]) -> Result<Vec<PoseKeyframe>, JsValue> {
    if packed.len() % 4 != 0 {
        return Err(JsValue::from_str(&format!(
            "keyframes length {} not multiple of 4 (stride is [sampleIdx,yaw,pitch,roll])",
            packed.len(),
        )));
    }
    let mut out = Vec::with_capacity(packed.len() / 4);
    for tuple in packed.chunks_exact(4) {
        // Sample index encoded as f32; production callers keep clip lengths
        // well under 2^24 samples (~5.8 minutes at 48 kHz), where f32 is exact.
        // Longer clips slice into multiple render calls anyway.
        let idx = tuple[0].max(0.0) as u64;
        out.push(PoseKeyframe {
            sample_index: idx,
            pose: PoseYPR {
                yaw_rad: tuple[1],
                pitch_rad: tuple[2],
                roll_rad: tuple[3],
            },
        });
    }
    Ok(out)
}

// Explicitly silence unused-warning on the scratch fields until we add the
// zero-alloc path (currently the decoder allocates internally for crossfade).
#[allow(dead_code)]
impl PanoramaAudioDecoder {
    fn _scratch_probe(&self) -> usize {
        self.scratch_w.capacity()
            + self.scratch_y.capacity()
            + self.scratch_z.capacity()
            + self.scratch_x.capacity()
            + self.scratch_l.capacity()
            + self.scratch_r.capacity()
    }
}

/// JS-facing 4-channel polyphase FIR resampler. Streams input through a
/// windowed-sinc filter so the caller never has to materialise the entire
/// clip at either the source or target sample rate — the peak cost is
/// two chunks (in + out) plus a ~2 KB delay line.
///
/// Steady-state is fed by [`Self::process`] with variable-length input; call
/// [`Self::drain_tail`] once at end-of-stream to flush the final HALF_TAPS
/// samples through the filter.
#[wasm_bindgen]
pub struct PanoramaResampler4 {
    inner: CoreResampler,
}

#[wasm_bindgen]
impl PanoramaResampler4 {
    #[wasm_bindgen(constructor)]
    pub fn new(src_rate: u32, dst_rate: u32) -> PanoramaResampler4 {
        Self {
            inner: CoreResampler::new(src_rate, dst_rate),
        }
    }

    /// `true` when `src_rate == dst_rate`; caller can then skip the resample
    /// step entirely and hand raw input to the decoder.
    pub fn is_identity(&self) -> bool {
        self.inner.is_identity()
    }

    /// Upper bound on how many output frames `input_frames` new source
    /// frames might produce — used by JS to size per-chunk output buffers.
    pub fn max_output_frames(&self, input_frames: u32) -> u32 {
        self.inner.max_output_frames(input_frames as usize) as u32
    }

    /// Clear the delay line + phase accumulator between clips.
    pub fn reset(&mut self) {
        self.inner.reset();
    }

    /// Process one input chunk. `plane_*` slices must all share the same
    /// length (`= input_frames`); `output_*` must be at least
    /// `max_output_frames(input_frames)` long. Returns the number of output
    /// frames actually written to each plane.
    pub fn process(
        &mut self,
        plane_w: &[f32],
        plane_y: &[f32],
        plane_z: &[f32],
        plane_x: &[f32],
        out_w: &mut [f32],
        out_y: &mut [f32],
        out_z: &mut [f32],
        out_x: &mut [f32],
    ) -> Result<u32, JsValue> {
        let n = plane_w.len();
        if plane_y.len() != n || plane_z.len() != n || plane_x.len() != n {
            return Err(JsValue::from_str(
                "all input planes must share the same length",
            ));
        }
        let out_cap = out_w.len();
        if out_y.len() != out_cap || out_z.len() != out_cap || out_x.len() != out_cap {
            return Err(JsValue::from_str(
                "all output planes must share the same length",
            ));
        }
        let written = self.inner.process(
            [plane_w, plane_y, plane_z, plane_x],
            [out_w, out_y, out_z, out_x],
        );
        Ok(written as u32)
    }

    /// Flush the delay line at end-of-stream, producing up to
    /// `HALF_TAPS`-worth of trailing output. Call **after** the final
    /// `process` and **before** discarding the resampler.
    pub fn drain_tail(
        &mut self,
        out_w: &mut [f32],
        out_y: &mut [f32],
        out_z: &mut [f32],
        out_x: &mut [f32],
    ) -> Result<u32, JsValue> {
        let out_cap = out_w.len();
        if out_y.len() != out_cap || out_z.len() != out_cap || out_x.len() != out_cap {
            return Err(JsValue::from_str(
                "all output planes must share the same length",
            ));
        }
        let written = self.inner.drain_tail([out_w, out_y, out_z, out_x]);
        Ok(written as u32)
    }
}
