//! Public [`PanoramaAudioDecoder`]: FOA rotation, a cardioid virtual-mic
//! stereo pair, and an embedded measured-HRTF binaural renderer — all
//! self-contained (no external SH libraries).
//!
//! # Contract
//! - Input = **planar 4-channel f32 PCM**, ACN order **W Y Z X**
//! - Output = **planar 2-channel f32 PCM** (`L`, `R`)
//! - Pose input is YPR **radians**
//! - Pose changes across [`Self::render_planar`] calls apply a short equal-power
//!   crossfade to avoid clicks (only the crossfade window is double-rendered,
//!   not the whole buffer)
//! - [`Self::render_planar_with_pose_keyframes`] chunks internally with linear
//!   pose interpolation between sub-chunks
//!
//! # Not thread-safe
//! Instances hold internal state (`prev_pose`, scratch buffers). Caller must
//! serialise access; typically one instance per audio processing pass.
//!
//! # Performance notes
//! The hot path is per-sample matrix-vector multiply, held inline with no
//! per-sample allocation. Rotation matrix is built once per sub-chunk and
//! combined with the speaker/output matrix into a single 2×4 (stereo)
//! transform. The binaural path convolves the four rotated FOA channels
//! against the four embedded 256-tap measured-HRTF channel filters
//! (see [`crate::real_hrir`]) — one FIR pass per channel, with the right ear
//! reusing the same convolution via the mirror-symmetry sign flip, so the
//! total streaming cost is 4 × taps MAC per sample.

use crate::real_hrir::{self, RIGHT_EAR_SIGN};
use crate::{ChannelConvention, OutputLayout, PanoramaAudioError, PoseKeyframe, PoseYPR};

/// Length of the equal-power crossfade between two consecutive `render_planar`
/// calls whose poses differ. Small enough to be inaudible on any pose step;
/// large enough that scheduling jitter cannot fragment it.
const CROSSFADE_MS: f32 = 5.0;

/// Sub-chunk length used by [`PanoramaAudioDecoder::render_planar_with_pose_keyframes`].
/// 5 ms keeps intra-chunk pose error under ~0.3° for a full-speed 180°/s head
/// turn. Per-chunk cost (one camera rotation matrix) is ~microseconds,
/// negligible next to the per-sample rotation multiply that dominates render
/// time on wasm.
const KEYFRAME_CHUNK_MS: f32 = 20.0;

/// Virtual-microphone azimuths for `OutputLayout::Stereo`, elevation 0:
/// the classic first-order 90° stereo pair (L at +45°) with CARDIOID
/// directivity — see `build_stereo_decode_matrix` for why the cardioid
/// replaces the pre-research supercardioid (phase-safe rear imaging).
/// Standard AmbiX lateral convention, matching the embedded binaural
/// tables on standard input: a Y-positive source renders to the
/// listener's LEFT on both paths.
const STEREO_LEFT_AZ_DEG: f32 = 45.0;
const STEREO_RIGHT_AZ_DEG: f32 = -45.0;

/// Binaural channel filters live in [`crate::real_hrir`]: four measured-HRTF
/// IRs (one per ACN channel, left ear) whose right-ear render reuses the same
/// convolution with the Y contribution sign-flipped (mirror symmetry).

/// First-Order Ambisonics decoder producing stereo output.
pub struct PanoramaAudioDecoder {
    convention: ChannelConvention,
    layout: OutputLayout,
    sample_rate: u32,
    /// Present only in [`OutputLayout::Binaural`]: the four measured-HRTF
    /// channel filters resampled once to `sample_rate` (see
    /// [`crate::real_hrir`]). Owned so the wasm binding pays the resample
    /// cost once per decoder, not per render call.
    binaural_irs: Option<[Vec<f32>; 4]>,
    /// Pose most recently applied. The next call fades `prev_pose → pose`
    /// over the first `CROSSFADE_MS`; skipped entirely when identical.
    prev_pose: PoseYPR,
    have_prev_pose: bool,

    /// Reusable planar scratch for the rotated FOA (binaural non-streaming
    /// path only). Shape after `resize`: 4 × `frames`.
    rotated_scratch: [Vec<f32>; 4],
    /// Reusable crossfade sub-buffer for the "prev pose" tail. Only ever as
    /// long as `fade_samples`, not the whole chunk.
    fade_scratch_l: Vec<f32>,
    fade_scratch_r: Vec<f32>,

    /// State maintained across streaming (`push_planar_chunk`) calls.
    /// `None` in a fresh instance or after [`Self::reset_stream`]; lazily
    /// initialised on the first stream call to avoid paying the binaural
    /// convolver setup cost when the decoder is only used through the
    /// batch API.
    stream: Option<StreamState>,
}

/// Per-clip streaming state — bounded scratch buffers, running per-chunk
/// pose, and (binaural only) four time-domain channel convolvers.
///
/// Sized to the largest chunk the caller has ever pushed; steady-state
/// after the first push is O(chunk), independent of clip duration.
struct StreamState {
    /// Total samples processed so far, in the caller's clip-local space.
    /// Feeds keyframe lookup so pose interpolation lines up with the wall
    /// clock instead of the local chunk offset.
    cursor: u64,
    /// Chunk-local 4ch rotated FOA scratch (Vec-of-Vec, one per channel).
    /// Grown once to the largest observed chunk size.
    rot: [Vec<f32>; 4],
    /// Binaural time-domain convolvers, one per ACN channel (W Y Z X).
    /// Empty for the stereo path.
    convolvers: Vec<ChannelFirConvolver>,
    /// Last stereo-decode matrix applied to the tail of the previous chunk.
    /// Used to crossfade the leading `fade_samples` of the next chunk's
    /// output on pose change. `None` before the first successful push.
    stereo_prev_matrix: Option<[f32; 8]>,
    /// Same purpose for binaural — kept as a rotation matrix so the crossfade
    /// blends the previously rotated FOA into the newly rotated FOA.
    binaural_prev_rotation: Option<[f32; 16]>,
    /// Full-clip pose track set once via [`PanoramaAudioDecoder::set_stream_keyframes`].
    /// Stored inside the decoder so per-chunk calls do not have to re-marshal
    /// a ~few-thousand-entry Float32Array across the wasm boundary every push.
    /// Empty = identity pose.
    keyframes: Vec<PoseKeyframe>,
    /// Monotonic cursor into `keyframes` — the largest index whose
    /// `sample_index` is still `<= last-queried sample`. Advances forward
    /// during a stream so the per-chunk pose lookup is amortised O(1) even
    /// when the keyframe count reaches into the millions (1 h clip at 5 ms
    /// stride = ~720 000 keyframes).
    kf_cursor: usize,
}

/// Time-domain FIR convolver for one Ambisonic channel's measured-HRTF
/// filter. Produces both ears from a single convolution: the left ear adds
/// the filtered signal, the right ear adds it scaled by `r_sign` — the
/// mirror-symmetry trick that makes four convolutions suffice for a full
/// binaural render (see [`crate::real_hrir`]).
///
/// Time-domain over FFT partitioned convolution: 256 taps at 48 kHz sits at
/// the crossover where a plain FIR still wins on wasm (no block scheduling,
/// no minimum-latency requirement, zero scratch beyond the input tail), and
/// the filter runs once per channel rather than once per virtual speaker.
struct ChannelFirConvolver {
    ir: Vec<f32>,
    /// Ring buffer of the last `ir.len() - 1` input samples. Combined with
    /// the incoming chunk this yields the `ir.len()`-sample window each
    /// output sample convolves against.
    tail: Vec<f32>,
}

impl ChannelFirConvolver {
    fn new(ir: &[f32]) -> Self {
        Self {
            ir: ir.to_vec(),
            tail: vec![0.0; ir.len().saturating_sub(1)],
        }
    }

    /// Reset the delay line — call between clips.
    fn reset(&mut self) {
        self.tail.fill(0.0);
    }

    /// Convolve `input.len()` samples through this channel's IR and
    /// **accumulate** into both output planes: `out_l += acc`,
    /// `out_r += r_sign * acc`. Accumulation lets the caller sum the four
    /// channels' contributions into the same output buffers without a
    /// per-channel temporary.
    fn process_signed(&mut self, input: &[f32], out_l: &mut [f32], out_r: &mut [f32], r_sign: f32) {
        debug_assert_eq!(out_l.len(), input.len());
        debug_assert_eq!(out_r.len(), input.len());
        let n = input.len();
        let taps = self.ir.len();
        // For output sample n we need input samples [n - taps + 1 ..= n].
        // Anything with a negative index comes from `self.tail` (older data).
        for i in 0..n {
            let mut acc = 0.0f32;
            for t in 0..taps {
                // s = input sample at offset (i - t). If i - t >= 0 the value
                // sits in `input`; otherwise it's in the tail buffer of
                // previous-chunk samples, stored newest-last.
                let delta = i as isize - t as isize;
                let s = if delta >= 0 {
                    input[delta as usize]
                } else {
                    // tail is stored oldest-first; last entry is the sample
                    // immediately preceding input[0].
                    self.tail[(self.tail.len() as isize + delta) as usize]
                };
                acc += self.ir[t] * s;
            }
            out_l[i] += acc;
            out_r[i] += acc * r_sign;
        }
        // Roll the tail forward. If the incoming chunk is longer than the
        // tail we can just copy its last `tail.len()` samples wholesale.
        let tail_cap = self.tail.len();
        if tail_cap == 0 {
            // 1-tap IR has no tail to maintain.
        } else if n >= tail_cap {
            self.tail.copy_from_slice(&input[n - tail_cap..]);
        } else {
            // Shift old tail left by `n` and slot the new input into the top.
            self.tail.copy_within(n.., 0);
            self.tail[tail_cap - n..].copy_from_slice(input);
        }
    }
}

/// One-shot FIR sweep of the four measured-HRTF channel filters over a
/// rotated FOA buffer, accumulating straight into the caller's output
/// planes. Fresh convolvers per call — the convolution tail beyond
/// `frames` is dropped, matching the batch paths' one-shot semantics.
fn binaural_filter_pass(
    irs: &[Vec<f32>; 4],
    rotated: &[Vec<f32>; 4],
    output: [&mut [f32]; 2],
    frames: usize,
) {
    for slot in output[0].iter_mut().take(frames) {
        *slot = 0.0;
    }
    for slot in output[1].iter_mut().take(frames) {
        *slot = 0.0;
    }
    let [out_l, out_r] = output;
    for ch in 0..4 {
        let mut conv = ChannelFirConvolver::new(&irs[ch]);
        conv.process_signed(
            &rotated[ch][..frames],
            &mut out_l[..frames],
            &mut out_r[..frames],
            RIGHT_EAR_SIGN[ch],
        );
    }
}

impl PanoramaAudioDecoder {
    /// Build a decoder for a specific channel convention, output layout, and
    /// stream sample rate.
    pub fn new_first_order(
        convention: ChannelConvention,
        layout: OutputLayout,
        sample_rate: u32,
    ) -> Result<Self, PanoramaAudioError> {
        let binaural_irs = match layout {
            OutputLayout::Stereo => None,
            OutputLayout::Binaural => Some(real_hrir::binaural_channel_irs(sample_rate)),
        };
        Ok(Self {
            convention,
            layout,
            sample_rate,
            binaural_irs,
            prev_pose: PoseYPR::IDENTITY,
            have_prev_pose: false,
            rotated_scratch: [Vec::new(), Vec::new(), Vec::new(), Vec::new()],
            fade_scratch_l: Vec::new(),
            fade_scratch_r: Vec::new(),
            stream: None,
        })
    }

    pub fn convention(&self) -> ChannelConvention {
        self.convention
    }
    pub fn layout(&self) -> OutputLayout {
        self.layout
    }
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Render one chunk at a single pose, crossfading from `prev_pose` over
    /// the first `CROSSFADE_MS`. All six slices must be exactly `frames` long.
    pub fn render_planar(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
        pose: PoseYPR,
    ) -> Result<(), PanoramaAudioError> {
        let frames = validate_planar_lengths(&input, &output)?;
        if frames == 0 {
            return Ok(());
        }

        let need_crossfade = self.have_prev_pose && self.prev_pose != pose;
        let sample_rate = self.sample_rate;

        match self.layout {
            OutputLayout::Stereo => {
                self.render_stereo(input, output, pose, need_crossfade, sample_rate)?;
            }
            OutputLayout::Binaural => {
                self.render_binaural(input, output, pose)?;
                // The 256-tap measured filters naturally smooth pose
                // transitions between chunks; no additional crossfade needed.
            }
        }

        self.prev_pose = pose;
        self.have_prev_pose = true;
        Ok(())
    }

    /// Render one chunk against a pose keyframe track. Sub-chunks at
    /// `KEYFRAME_CHUNK_MS` and lerps pose per sub-chunk.
    ///
    /// For binaural output the whole buffer is rotated first, then decoded
    /// in a single downstream convolution pass — one FIR sweep of the four
    /// measured-HRTF channel filters over the entire render, instead of
    /// one per sub-chunk.
    pub fn render_planar_with_pose_keyframes(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
        keyframes: &[PoseKeyframe],
    ) -> Result<(), PanoramaAudioError> {
        let frames = validate_planar_lengths(&input, &output)?;
        if frames == 0 {
            return Ok(());
        }
        if keyframes.is_empty() {
            return self.render_planar(input, output, self.prev_pose);
        }

        let chunk_samples = ((KEYFRAME_CHUNK_MS / 1000.0) * self.sample_rate as f32) as usize;
        let chunk_samples = chunk_samples.max(1);

        match self.layout {
            OutputLayout::Stereo => {
                // Stereo: emit output directly per sub-chunk, no intermediate
                // planar scratch needed. Zero heap growth in the loop.
                self.render_stereo_with_keyframes(input, output, keyframes, chunk_samples)
            }
            OutputLayout::Binaural => {
                // Binaural: rotate whole buffer into scratch planes, then
                // decode the ENTIRE rotated FOA in one binaural pass. Convolution
                // setup + 8-speaker sum happens once, not 36k times per 3-min clip.
                self.render_binaural_with_keyframes(input, output, keyframes, chunk_samples)
            }
        }
    }

    // ── Streaming path (bounded-scratch, per-chunk) ────────────────────

    /// Reset the streaming cursor, delay lines, and per-chunk crossfade
    /// state. Call once at the start of every new clip so pose keyframes
    /// line up from sample 0 and no HRTF tail from the previous stream
    /// bleeds into the new one. Does **not** clear the previously set
    /// keyframe track — call [`Self::set_stream_keyframes`] afterwards to
    /// swap it or `set_stream_keyframes(&[])` to fall back to identity pose.
    pub fn reset_stream(&mut self) {
        if let Some(state) = self.stream.as_mut() {
            state.cursor = 0;
            state.kf_cursor = 0;
            state.stereo_prev_matrix = None;
            state.binaural_prev_rotation = None;
            for c in state.convolvers.iter_mut() {
                c.reset();
            }
            // Scratch buffers keep their allocation for reuse.
        }
        self.prev_pose = PoseYPR::IDENTITY;
        self.have_prev_pose = false;
    }

    /// Install the entire clip's pose keyframe track, sorted by
    /// `sample_index`. Call once at the start of a stream — subsequent
    /// [`Self::push_planar_chunk`] calls read from this store internally,
    /// which avoids re-marshalling a possibly-huge Float32Array across the
    /// wasm boundary on every chunk.
    ///
    /// An empty slice means "identity pose"; the decoder skips lookup and
    /// leaves rotations at zero.
    pub fn set_stream_keyframes(&mut self, keyframes: &[PoseKeyframe]) {
        // Reuse the same scaffolding path push_planar_chunk uses, but do
        // not force any per-chunk scratch sizing yet — that grows lazily
        // on the first `push_planar_chunk`.
        self.ensure_stream_state(0);
        let state = self.stream.as_mut().expect("scaffolded");
        state.keyframes.clear();
        state.keyframes.extend_from_slice(keyframes);
        state.kf_cursor = 0;
    }

    /// Push one chunk of a streamed FOA input at the decoder's internal
    /// clip-local cursor and receive the corresponding stereo / binaural
    /// output.
    ///
    /// All six planes must be exactly `frames` long. Install the pose
    /// keyframe track once with [`Self::set_stream_keyframes`]; identity
    /// pose is used when the track is empty or was never set.
    ///
    /// Steady-state memory is O(chunk): the streaming scratch grows once to
    /// the largest chunk seen and then stays put. Contrast with
    /// [`Self::render_planar_with_pose_keyframes`] which requires the entire
    /// clip to be materialised in `input` at once and — for binaural —
    /// allocates a full-length rotated FOA buffer plus a full-length
    /// convolution output.
    pub fn push_planar_chunk(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
    ) -> Result<(), PanoramaAudioError> {
        let frames = validate_planar_lengths(&input, &output)?;
        if frames == 0 {
            return Ok(());
        }

        self.ensure_stream_state(frames);
        match self.layout {
            OutputLayout::Stereo => self.stream_stereo(input, output, frames),
            OutputLayout::Binaural => self.stream_binaural(input, output, frames),
        }
    }

    fn ensure_stream_state(&mut self, frames: usize) {
        if self.stream.is_none() {
            let convolvers = if self.layout == OutputLayout::Binaural {
                // One time-domain convolver per ACN channel, seeded from the
                // decoder's resampled measured-HRTF filters.
                let irs = self
                    .binaural_irs
                    .as_ref()
                    .expect("binaural_irs populated for Binaural");
                irs.iter().map(|ir| ChannelFirConvolver::new(ir)).collect()
            } else {
                Vec::new()
            };
            self.stream = Some(StreamState {
                cursor: 0,
                rot: [Vec::new(), Vec::new(), Vec::new(), Vec::new()],
                convolvers,
                stereo_prev_matrix: None,
                binaural_prev_rotation: None,
                keyframes: Vec::new(),
                kf_cursor: 0,
            });
        }
        let state = self.stream.as_mut().expect("just ensured");
        // Size the shared scratch to the current chunk — grows monotonically.
        for plane in state.rot.iter_mut() {
            if plane.len() < frames {
                plane.resize(frames, 0.0);
            }
        }
    }

    fn stream_stereo(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
        frames: usize,
    ) -> Result<(), PanoramaAudioError> {
        // Sub-chunk stride mirrors the batch keyframe path so pose accuracy
        // and CPU cost stay consistent whether the caller uses batch or
        // streaming rendering.
        let chunk_samples = ((KEYFRAME_CHUNK_MS / 1000.0) * self.sample_rate as f32) as usize;
        let chunk_samples = chunk_samples.max(1);
        let fade_samples = ((CROSSFADE_MS / 1000.0) * self.sample_rate as f32) as usize;

        let (w_src, y_src, z_src, x_src) = self.remap_convention(&input);
        let [out_l, out_r] = output;

        // Snapshot cursor + prev matrix before mutably borrowing fade scratch.
        let base_cursor = self.stream.as_ref().expect("state ensured").cursor;
        let mut prev_matrix = self
            .stream
            .as_ref()
            .expect("state ensured")
            .stereo_prev_matrix;

        let mut cursor = 0usize;
        let mut last_pose = self.prev_pose;
        while cursor < frames {
            let end = (cursor + chunk_samples).min(frames);
            let mid_abs = base_cursor + ((cursor + end) / 2) as u64;
            let pose = self.stream_pose_at(mid_abs);
            let m = build_stereo_decode_matrix(pose)?;

            // Crossfade only when the matrix actually changed. Fading a
            // signal against itself (identical matrices, e.g. a static
            // view across 20 ms sub-chunks) scales it by cos+sin — a
            // +3 dB bump at the seam midpoint, i.e. a 50 Hz tremolo on
            // every static-pose render.
            if let Some(m_prev) = prev_matrix.as_ref().filter(|p| **p != m) {
                let fade = fade_samples.min(end - cursor);
                apply_stereo_matrix(
                    &m, w_src, y_src, z_src, x_src, out_l, out_r, cursor, end, cursor,
                );
                if self.fade_scratch_l.len() < fade {
                    self.fade_scratch_l.resize(fade, 0.0);
                }
                if self.fade_scratch_r.len() < fade {
                    self.fade_scratch_r.resize(fade, 0.0);
                }
                let scratch_l = &mut self.fade_scratch_l[..fade];
                let scratch_r = &mut self.fade_scratch_r[..fade];
                apply_stereo_matrix(
                    m_prev,
                    w_src,
                    y_src,
                    z_src,
                    x_src,
                    scratch_l,
                    scratch_r,
                    cursor,
                    cursor + fade,
                    0,
                );
                for i in 0..fade {
                    let x = (i as f32 / fade as f32) * core::f32::consts::FRAC_PI_2;
                    let (gp, gn) = (x.cos(), x.sin());
                    out_l[cursor + i] = scratch_l[i] * gp + out_l[cursor + i] * gn;
                    out_r[cursor + i] = scratch_r[i] * gp + out_r[cursor + i] * gn;
                }
            } else {
                apply_stereo_matrix(
                    &m, w_src, y_src, z_src, x_src, out_l, out_r, cursor, end, cursor,
                );
            }

            prev_matrix = Some(m);
            last_pose = pose;
            cursor = end;
        }

        let state = self.stream.as_mut().expect("state ensured");
        state.cursor = base_cursor + frames as u64;
        state.stereo_prev_matrix = prev_matrix;
        self.prev_pose = last_pose;
        self.have_prev_pose = true;
        Ok(())
    }

    fn stream_binaural(
        &mut self,
        input: [&[f32]; 4],
        mut output: [&mut [f32]; 2],
        frames: usize,
    ) -> Result<(), PanoramaAudioError> {
        let chunk_samples = ((KEYFRAME_CHUNK_MS / 1000.0) * self.sample_rate as f32) as usize;
        let chunk_samples = chunk_samples.max(1);
        let fade_samples = ((CROSSFADE_MS / 1000.0) * self.sample_rate as f32) as usize;

        let (w_src, y_src, z_src, x_src) = self.remap_convention(&input);
        let base_cursor = self.stream.as_ref().expect("state ensured").cursor;
        let mut prev_rot = self
            .stream
            .as_ref()
            .expect("state ensured")
            .binaural_prev_rotation;
        let mut last_pose = self.prev_pose;

        // Phase 1 — rotate the chunk into `state.rot` per sub-chunk with pose
        // lerp + seam crossfade against `prev_rot`. `state` is borrowed only
        // for the scratch write; pose lookup happens through `self` so it can
        // walk the shared `kf_cursor`.
        {
            // Sub-chunk boundaries + poses first (immutable borrow of state),
            // scratch write second (mutable borrow of state). Splitting the
            // phases sidesteps borrow conflicts.
            let mut plan: Vec<(usize, usize, [f32; 16])> = Vec::new();
            let mut cursor = 0usize;
            while cursor < frames {
                let end = (cursor + chunk_samples).min(frames);
                let mid_abs = base_cursor + ((cursor + end) / 2) as u64;
                let pose = self.stream_pose_at(mid_abs);
                let m = camera_field_rotation(pose)?;
                plan.push((cursor, end, m));
                last_pose = pose;
                cursor = end;
            }

            let state = self.stream.as_mut().expect("state ensured");
            let (a, rest) = state.rot.split_at_mut(1);
            let (b, rest) = rest.split_at_mut(1);
            let (c, d) = rest.split_at_mut(1);
            let rw = &mut a[0][..frames];
            let ry = &mut b[0][..frames];
            let rz = &mut c[0][..frames];
            let rx = &mut d[0][..frames];

            for (chunk_start, chunk_end, m) in plan.iter() {
                apply_rotation_planar(m, w_src, y_src, z_src, x_src, rw, ry, rz, rx, frames);
                // Same guard as stream_stereo: identical consecutive
                // rotations must not be crossfaded with themselves.
                if let Some(m_prev) = prev_rot.as_ref().filter(|p| **p != *m) {
                    let fade = fade_samples.min(chunk_end - chunk_start);
                    for i in 0..fade {
                        let x = (i as f32 / fade as f32) * core::f32::consts::FRAC_PI_2;
                        let (gp, gn) = (x.cos(), x.sin());
                        let idx = chunk_start + i;
                        let (w, y, z, xr) = (w_src[idx], y_src[idx], z_src[idx], x_src[idx]);
                        let pw = m_prev[0] * w + m_prev[1] * y + m_prev[2] * z + m_prev[3] * xr;
                        let py = m_prev[4] * w + m_prev[5] * y + m_prev[6] * z + m_prev[7] * xr;
                        let pz = m_prev[8] * w + m_prev[9] * y + m_prev[10] * z + m_prev[11] * xr;
                        let px = m_prev[12] * w + m_prev[13] * y + m_prev[14] * z + m_prev[15] * xr;
                        rw[idx] = rw[idx] * gn + pw * gp;
                        ry[idx] = ry[idx] * gn + py * gp;
                        rz[idx] = rz[idx] * gn + pz * gp;
                        rx[idx] = rx[idx] * gn + px * gp;
                    }
                }
                prev_rot = Some(*m);
            }
        }

        // Phase 2 — convolve each rotated FOA channel through its embedded
        // measured-HRTF filter; the right ear reuses the same convolution
        // scaled by RIGHT_EAR_SIGN (mirror symmetry, Y flips). Delay-line
        // tails persist across chunks so the render is continuous.
        for slot in output[0].iter_mut().take(frames) {
            *slot = 0.0;
        }
        for slot in output[1].iter_mut().take(frames) {
            *slot = 0.0;
        }
        {
            let state = self.stream.as_mut().expect("state ensured");
            let StreamState {
                rot, convolvers, ..
            } = state;
            let [ref mut out_l, ref mut out_r] = output;
            for ch in 0..4 {
                convolvers[ch].process_signed(
                    &rot[ch][..frames],
                    &mut out_l[..frames],
                    &mut out_r[..frames],
                    RIGHT_EAR_SIGN[ch],
                );
            }
        }

        let state = self.stream.as_mut().expect("state ensured");
        state.cursor = base_cursor + frames as u64;
        state.binaural_prev_rotation = prev_rot;
        self.prev_pose = last_pose;
        self.have_prev_pose = true;
        Ok(())
    }

    /// Amortised-O(1) pose lookup along the streaming pose track. Uses the
    /// stream state's `kf_cursor` to skip the already-consumed prefix, so
    /// a 720 000-keyframe (1 h clip @ 5 ms stride) track stays linear in
    /// the total sample count rather than quadratic.
    fn stream_pose_at(&mut self, sample: u64) -> PoseYPR {
        let state = self.stream.as_mut().expect("state ensured");
        let kfs = state.keyframes.as_slice();
        if kfs.is_empty() {
            return PoseYPR::IDENTITY;
        }
        // Advance the cursor forward past any keyframes strictly before
        // `sample`. The cursor never rewinds; if a caller re-queries the
        // past we still get correct output from the still-visible bracket
        // at [cursor-1, cursor].
        while state.kf_cursor + 1 < kfs.len() && kfs[state.kf_cursor + 1].sample_index <= sample {
            state.kf_cursor += 1;
        }
        let a = kfs[state.kf_cursor];
        if state.kf_cursor + 1 >= kfs.len() {
            return a.pose;
        }
        let b = kfs[state.kf_cursor + 1];
        if sample <= a.sample_index {
            return a.pose;
        }
        if sample >= b.sample_index {
            return b.pose;
        }
        let span = (b.sample_index - a.sample_index).max(1) as f32;
        let t = (sample - a.sample_index) as f32 / span;
        PoseYPR::lerp(a.pose, b.pose, t)
    }

    // ── Stereo path ────────────────────────────────────────────────────

    fn render_stereo(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
        pose: PoseYPR,
        need_crossfade: bool,
        sample_rate: u32,
    ) -> Result<(), PanoramaAudioError> {
        let frames = input[0].len();
        let (w_src, y_src, z_src, x_src) = self.remap_convention(&input);
        let [out_l, out_r] = output;

        let m_new = build_stereo_decode_matrix(pose)?;

        if !need_crossfade {
            apply_stereo_matrix(
                &m_new, w_src, y_src, z_src, x_src, out_l, out_r, 0, frames, 0,
            );
            return Ok(());
        }

        // Crossfade: prev-pose matrix drives the head of the buffer,
        // new-pose matrix drives the tail. Only the fade window
        // (~5 ms) does the double-mul; the rest is one matrix per sample.
        let fade_samples = ((CROSSFADE_MS / 1000.0) * sample_rate as f32) as usize;
        let fade_samples = fade_samples.min(frames);
        let m_prev = build_stereo_decode_matrix(self.prev_pose)?;

        // Ensure fade scratch is sized (no alloc on steady-state).
        if self.fade_scratch_l.len() < fade_samples {
            self.fade_scratch_l.resize(fade_samples, 0.0);
        }
        if self.fade_scratch_r.len() < fade_samples {
            self.fade_scratch_r.resize(fade_samples, 0.0);
        }
        let scratch_l = &mut self.fade_scratch_l[..fade_samples];
        let scratch_r = &mut self.fade_scratch_r[..fade_samples];

        // 1. Emit m_new over the ENTIRE buffer (cheap: 8 flops/sample).
        apply_stereo_matrix(
            &m_new, w_src, y_src, z_src, x_src, out_l, out_r, 0, frames, 0,
        );
        // 2. Emit m_prev over ONLY the fade region into scratch.
        apply_stereo_matrix(
            &m_prev,
            w_src,
            y_src,
            z_src,
            x_src,
            scratch_l,
            scratch_r,
            0,
            fade_samples,
            0,
        );
        // 3. Blend scratch (prev) with output (new) in-place, equal-power.
        for i in 0..fade_samples {
            let x = (i as f32 / fade_samples as f32) * core::f32::consts::FRAC_PI_2;
            let (gp, gn) = (x.cos(), x.sin());
            out_l[i] = scratch_l[i] * gp + out_l[i] * gn;
            out_r[i] = scratch_r[i] * gp + out_r[i] * gn;
        }
        Ok(())
    }

    fn render_stereo_with_keyframes(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
        keyframes: &[PoseKeyframe],
        chunk_samples: usize,
    ) -> Result<(), PanoramaAudioError> {
        let frames = input[0].len();
        let (w_src, y_src, z_src, x_src) = self.remap_convention(&input);
        let [out_l, out_r] = output;

        let mut cursor = 0usize;
        let mut prev_matrix: Option<[f32; 8]> = None;
        while cursor < frames {
            let end = (cursor + chunk_samples).min(frames);
            let mid = (cursor + end) / 2;
            let pose = interpolate_pose_at_sample(keyframes, mid as u64);
            let m = build_stereo_decode_matrix(pose)?;

            // Cross-fade the FIRST few samples of this sub-chunk from the
            // previous sub-chunk's matrix, so pose interpolation doesn't
            // introduce click-per-chunk. Skipped for chunk 0 (no previous)
            // and whenever the matrix is unchanged — a self-crossfade is a
            // +3 dB amplitude bump, not a no-op.
            if let Some(m_prev) = prev_matrix.as_ref().filter(|p| **p != m) {
                let fade = ((CROSSFADE_MS / 1000.0) * self.sample_rate as f32) as usize;
                let fade = fade.min(end - cursor);
                // Emit new-matrix version to output.
                apply_stereo_matrix(
                    &m, w_src, y_src, z_src, x_src, out_l, out_r, cursor, end, cursor,
                );
                // Emit prev-matrix version into fade scratch.
                if self.fade_scratch_l.len() < fade {
                    self.fade_scratch_l.resize(fade, 0.0);
                }
                if self.fade_scratch_r.len() < fade {
                    self.fade_scratch_r.resize(fade, 0.0);
                }
                let scratch_l = &mut self.fade_scratch_l[..fade];
                let scratch_r = &mut self.fade_scratch_r[..fade];
                apply_stereo_matrix(
                    m_prev,
                    w_src,
                    y_src,
                    z_src,
                    x_src,
                    scratch_l,
                    scratch_r,
                    cursor,
                    cursor + fade,
                    0,
                );
                // Blend.
                for i in 0..fade {
                    let x = (i as f32 / fade as f32) * core::f32::consts::FRAC_PI_2;
                    let (gp, gn) = (x.cos(), x.sin());
                    out_l[cursor + i] = scratch_l[i] * gp + out_l[cursor + i] * gn;
                    out_r[cursor + i] = scratch_r[i] * gp + out_r[cursor + i] * gn;
                }
            } else {
                apply_stereo_matrix(
                    &m, w_src, y_src, z_src, x_src, out_l, out_r, cursor, end, cursor,
                );
            }

            prev_matrix = Some(m);
            cursor = end;
        }

        // Update the persistent prev_pose to the last keyframe used, so a
        // subsequent render_planar call can crossfade against it.
        if let Some(kf) = keyframes.last() {
            self.prev_pose = kf.pose;
            self.have_prev_pose = true;
        }
        Ok(())
    }

    // ── Binaural path ──────────────────────────────────────────────────

    fn render_binaural(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
        pose: PoseYPR,
    ) -> Result<(), PanoramaAudioError> {
        let frames = input[0].len();
        let (w_src, y_src, z_src, x_src) = self.remap_convention(&input);

        // 1. Rotate the entire input into scratch planes.
        self.resize_rotated_scratch(frames);
        let m = camera_field_rotation(pose)?;
        // SAFETY: split_at_mut to get non-overlapping mutable slices of the
        // 4 scratch planes. Rust's aliasing rules mean we need this dance
        // rather than direct indexing.
        let (a, rest) = self.rotated_scratch.split_at_mut(1);
        let (b, rest) = rest.split_at_mut(1);
        let (c, d) = rest.split_at_mut(1);
        apply_rotation_planar(
            &m,
            w_src,
            y_src,
            z_src,
            x_src,
            &mut a[0][..frames],
            &mut b[0][..frames],
            &mut c[0][..frames],
            &mut d[0][..frames],
            frames,
        );

        // 2. One FIR sweep of the four measured-HRTF channel filters over
        // the whole rotated buffer, accumulating straight into the output
        // planes. Fresh convolvers per call — the convolution tail beyond
        // `frames` is dropped, matching the batch one-shot semantics.
        let irs = self
            .binaural_irs
            .as_ref()
            .expect("binaural_irs populated for Binaural");
        binaural_filter_pass(irs, &self.rotated_scratch, output, frames);
        Ok(())
    }

    fn render_binaural_with_keyframes(
        &mut self,
        input: [&[f32]; 4],
        output: [&mut [f32]; 2],
        keyframes: &[PoseKeyframe],
        chunk_samples: usize,
    ) -> Result<(), PanoramaAudioError> {
        let frames = input[0].len();
        let (w_src, y_src, z_src, x_src) = self.remap_convention(&input);

        // 1. Rotate whole buffer into scratch, sub-chunk-by-sub-chunk with
        //    a per-chunk rotation matrix + short crossfade at chunk seams.
        self.resize_rotated_scratch(frames);
        let (a, rest) = self.rotated_scratch.split_at_mut(1);
        let (b, rest) = rest.split_at_mut(1);
        let (c, d) = rest.split_at_mut(1);
        let rw = &mut a[0][..frames];
        let ry = &mut b[0][..frames];
        let rz = &mut c[0][..frames];
        let rx = &mut d[0][..frames];

        let mut cursor = 0usize;
        let mut prev_matrix: Option<[f32; 16]> = None;
        while cursor < frames {
            let end = (cursor + chunk_samples).min(frames);
            let mid = (cursor + end) / 2;
            let pose = interpolate_pose_at_sample(keyframes, mid as u64);
            let m = camera_field_rotation(pose)?;

            apply_rotation_planar(&m, w_src, y_src, z_src, x_src, rw, ry, rz, rx, frames);

            // Chunk-seam crossfade on the rotated FOA itself — only when the
            // rotation actually changed (a self-crossfade bumps amplitude).
            if let Some(m_prev) = prev_matrix.as_ref().filter(|p| **p != m) {
                let fade = ((CROSSFADE_MS / 1000.0) * self.sample_rate as f32) as usize;
                let fade = fade.min(end - cursor);
                for i in 0..fade {
                    let x = (i as f32 / fade as f32) * core::f32::consts::FRAC_PI_2;
                    let (gp, gn) = (x.cos(), x.sin());
                    let idx = cursor + i;
                    let (w, y, z, xr) = (w_src[idx], y_src[idx], z_src[idx], x_src[idx]);
                    let pw = m_prev[0] * w + m_prev[1] * y + m_prev[2] * z + m_prev[3] * xr;
                    let py = m_prev[4] * w + m_prev[5] * y + m_prev[6] * z + m_prev[7] * xr;
                    let pz = m_prev[8] * w + m_prev[9] * y + m_prev[10] * z + m_prev[11] * xr;
                    let px = m_prev[12] * w + m_prev[13] * y + m_prev[14] * z + m_prev[15] * xr;
                    rw[idx] = rw[idx] * gn + pw * gp;
                    ry[idx] = ry[idx] * gn + py * gp;
                    rz[idx] = rz[idx] * gn + pz * gp;
                    rx[idx] = rx[idx] * gn + px * gp;
                }
            }

            prev_matrix = Some(m);
            cursor = end;
        }

        // 2. One FIR sweep of the four measured-HRTF channel filters over
        // the whole rotated buffer (fresh convolvers; tail dropped).
        let irs = self
            .binaural_irs
            .as_ref()
            .expect("binaural_irs populated for Binaural");
        binaural_filter_pass(irs, &self.rotated_scratch, output, frames);

        if let Some(kf) = keyframes.last() {
            self.prev_pose = kf.pose;
            self.have_prev_pose = true;
        }
        Ok(())
    }

    // ── Shared helpers ────────────────────────────────────────────────

    /// Return borrowed slices to the four input channels, remapped from
    /// caller's convention to ACN (W, Y, Z, X). FuMa order is W X Y Z, so
    /// we swap the middle three.
    fn remap_convention<'a>(
        &self,
        input: &'a [&'a [f32]; 4],
    ) -> (&'a [f32], &'a [f32], &'a [f32], &'a [f32]) {
        match self.convention {
            ChannelConvention::AmbiX => (input[0], input[1], input[2], input[3]),
            ChannelConvention::FuMa => (input[0], input[2], input[3], input[1]),
        }
    }

    fn resize_rotated_scratch(&mut self, frames: usize) {
        for plane in &mut self.rotated_scratch {
            if plane.len() < frames {
                plane.resize(frames, 0.0);
            }
        }
    }

    // ── Diagnostics ────────────────────────────────────────────────────

    /// Snapshot the *composed* coefficients this decoder would apply at
    /// `pose`, without touching the streaming state.
    ///
    /// Purpose: let a caller (e.g. `plugin-panorama`'s `renderStereo`)
    /// print the exact numbers the wasm layer will multiply against
    /// samples, so a QA loop can distinguish "spatial audio wired up but
    /// content is W-dominant" from "decoder silently no-op". The report
    /// covers both layouts unconditionally so the same struct answers
    /// both `Stereo` and `Binaural` questions.
    pub fn coefficient_report(&self, pose: PoseYPR) -> CoefficientReport {
        // Rotation is layout-agnostic; both paths share this matrix.
        let rot = camera_field_rotation(pose).unwrap_or(IDENTITY_ROTATION);
        let stereo_matrix = build_stereo_decode_matrix(pose).unwrap_or([f32::NAN; 8]);

        // Binaural channel-filter statistics, exactly what the binaural
        // paths convolve against (per-channel taps / peak / RMS after the
        // constructor's one-shot resample to this decoder's sample rate).
        // Right-ear sign encodes the mirror-symmetry fold.
        const CHANNEL_NAMES: [&str; 4] = ["W", "Y", "Z", "X"];
        let mut ir_channels = [BinauralIrChannel {
            name: "",
            taps: 0,
            peak: 0.0,
            rms: 0.0,
            right_ear_sign: 1.0,
        }; 4];
        let irs = self.binaural_irs.as_ref().map(|irs| irs.as_slice());
        for ch in 0..4 {
            let (taps, peak, rms) = match irs {
                Some(ch_irs) => {
                    let ir = &ch_irs[ch];
                    let peak = ir.iter().fold(0.0f32, |m, &v| m.max(v.abs()));
                    let sum_sq: f32 = ir.iter().map(|&v| v * v).sum();
                    (ir.len(), peak, (sum_sq / ir.len().max(1) as f32).sqrt())
                }
                None => (0, 0.0, 0.0),
            };
            ir_channels[ch] = BinauralIrChannel {
                name: CHANNEL_NAMES[ch],
                taps,
                peak,
                rms,
                right_ear_sign: RIGHT_EAR_SIGN[ch],
            };
        }

        CoefficientReport {
            convention: self.convention,
            layout: self.layout,
            sample_rate: self.sample_rate,
            pose,
            rotation_matrix: rot,
            stereo_decode_matrix: stereo_matrix,
            binaural_ir_channels: ir_channels,
        }
    }

    /// Snapshot the matrix that was actually applied at the tail of the
    /// most recent `push_planar_chunk`, along with the decoder's current
    /// sample cursor. Returns `None` before the first successful push, so
    /// callers know when the stream hasn't started yet.
    ///
    /// Unlike [`Self::coefficient_report`] (which recomputes from a
    /// hypothetical pose), this reflects the **live** stream state — the
    /// numbers a caller sees are exactly what the last chunk's tail
    /// samples were multiplied against. Compare successive snapshots
    /// during playback to prove per-frame pose changes really propagate
    /// into the multiply.
    pub fn last_chunk_matrices(&self) -> Option<LastChunkMatrices> {
        let state = self.stream.as_ref()?;
        Some(LastChunkMatrices {
            layout: self.layout,
            sample_cursor: state.cursor,
            sample_rate: self.sample_rate,
            last_pose: self.prev_pose,
            stereo_decode_matrix: state.stereo_prev_matrix,
            rotation_matrix: state.binaural_prev_rotation,
        })
    }
}

// ─── Matrix builders ────────────────────────────────────────────────────

/// Build a 2×4 combined "rotate FOA by pose, then decode to a cardioid
/// virtual-mic pair at ±45°" matrix.
///
/// Result layout (row-major): row 0 = L coefficients [W, Y, Z, X]; row 1 = R.
/// Application: `L[i] = m[0]*W + m[1]*Y + m[2]*Z + m[3]*X`, etc.
///
/// Directivity: CARDIOID (a = 0.5), not the max-rE supercardioid the
/// reference `bformat2stereo.py` pre-research used. Reason: with a 90°
/// pair, any a < 0.5 produces NEGATIVE microphone gain somewhere on the
/// circle (supercardioid: −0.27 on the opposite channel for a hard-side
/// source, −0.08 on BOTH channels for a rear source). A negative feed is
/// phase-inverted at the speakers — the stereo image flips or collapses,
/// which showed up as mirrored/unstable rear imaging on real 4-channel
/// clips. The cardioid's response floor is exactly 0 (null at the
/// opposite direction), so every azimuth renders in phase; the cost is a
/// slightly narrower image (centre panning slope 0.71 vs 0.90).
///
/// Weights follow the virtual-microphone form `a·W + (1−a)·(sin/cos)`,
/// matching the standard AmbiX file convention (Y+ = left, X+ = front) —
/// the same convention the embedded binaural tables respond to. The W
/// coefficient 1/√2 keeps loudness parity with the binaural render.
fn build_stereo_decode_matrix(pose: PoseYPR) -> Result<[f32; 8], PanoramaAudioError> {
    let r = camera_field_rotation(pose)?;

    // Cardioid at azimuth `az`, elevation 0: g = 0.5 + 0.5·cos(θ−az).
    // Expanding into the ACN basis with Y = sin(θ), X = cos(θ):
    //   mic = 0.5·W + 0.5·sin(az)·Y + 0.5·cos(az)·X
    // The 1/√2 output scale restores the two-mic pair to loudness parity
    // with the binaural tables (measured on the legacy reference clips).
    let scale = core::f32::consts::FRAC_1_SQRT_2;
    let half = 0.5f32 * scale;
    let sl = [
        scale,
        half * STEREO_LEFT_AZ_DEG.to_radians().sin(),
        0.0,
        half * STEREO_LEFT_AZ_DEG.to_radians().cos(),
    ];
    let sr = [
        scale,
        half * STEREO_RIGHT_AZ_DEG.to_radians().sin(),
        0.0,
        half * STEREO_RIGHT_AZ_DEG.to_radians().cos(),
    ];

    // Compose S · R (row-major, 2×4). r is 4×4 row-major.
    let mut out = [0.0f32; 8];
    for col in 0..4 {
        out[col] = sl[0] * r[col] + sl[1] * r[4 + col] + sl[2] * r[8 + col] + sl[3] * r[12 + col];
        out[4 + col] =
            sr[0] * r[col] + sr[1] * r[4 + col] + sr[2] * r[8 + col] + sr[3] * r[12 + col];
    }
    Ok(out)
}

/// Convert camera rotation into the crate's ACN basis (Y+ = left,
/// X+ = front; Z untouched by yaw).
///
/// Direction validated against the legacy C++ tool's reference renders:
/// `setRotationAngle(+90)` ↔ `yaw_rad = +π/2` reproduces
/// `1_zuo50cm_bformat_binaural_r90.pcm` to −41 dB error. The matrix below
/// applies the camera rotation WITHOUT transposing `view` — the previous
/// transpose inverted the rotation direction (yaw AND pitch moved the
/// field the wrong way, masked in tests by the ±30° pair's front/back
/// symmetry and the Condon-Shortley phase on the X column).
fn camera_field_rotation(pose: PoseYPR) -> Result<[f32; 16], PanoramaAudioError> {
    if ![pose.yaw_rad, pose.pitch_rad, pose.roll_rad]
        .iter()
        .all(|v| v.is_finite())
    {
        return Err(PanoramaAudioError::Backend(
            "camera pose must be finite".into(),
        ));
    }
    let (sy, cy) = pose.yaw_rad.sin_cos();
    let (sp, cp) = pose.pitch_rad.sin_cos();
    let (sr, cr) = pose.roll_rad.sin_cos();
    let view = [
        [cy * cr - sy * sp * sr, cy * sr + sy * sp * cr, -sy * cp],
        [-cp * sr, cp * cr, sp],
        [sy * cr + cy * sp * sr, sy * sr - cy * sp * cr, cy * cp],
    ];
    let signs = [1.0, -1.0, -1.0];
    let mut field = [0.0; 16];
    field[0] = 1.0;
    for row in 0..3 {
        for col in 0..3 {
            field[(row + 1) * 4 + col + 1] = signs[row] * view[row][col] * signs[col];
        }
    }
    Ok(field)
}

// ─── Per-sample kernels (zero-alloc, tight) ────────────────────────────

/// Apply the 2×4 stereo decode matrix `m` (row-major, layout matches
/// [`build_stereo_decode_matrix`]) over samples `[cursor..end)` of the four
/// input planes, writing to the same range of the two output planes.
///
/// Hot inner loop: 8 mul + 6 add per sample per ear = 16 mul + 12 add total.
#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn apply_stereo_matrix(
    m: &[f32; 8],
    w: &[f32],
    y: &[f32],
    z: &[f32],
    x: &[f32],
    out_l: &mut [f32],
    out_r: &mut [f32],
    in_lo: usize,
    in_hi: usize,
    out_lo: usize,
) {
    // Pull rows into locals so the compiler keeps them in registers.
    let (m00, m01, m02, m03) = (m[0], m[1], m[2], m[3]);
    let (m10, m11, m12, m13) = (m[4], m[5], m[6], m[7]);
    let n = in_hi - in_lo;
    for k in 0..n {
        let (wi, yi, zi, xi) = (w[in_lo + k], y[in_lo + k], z[in_lo + k], x[in_lo + k]);
        out_l[out_lo + k] = m00 * wi + m01 * yi + m02 * zi + m03 * xi;
        out_r[out_lo + k] = m10 * wi + m11 * yi + m12 * zi + m13 * xi;
    }
}

/// Apply the 4×4 rotation matrix `m` (row-major, ACN order) to `frames`
/// samples, writing rotated W/Y/Z/X into the four output planes.
///
/// Hot inner loop: 16 mul + 12 add per sample.
#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn apply_rotation_planar(
    m: &[f32; 16],
    in_w: &[f32],
    in_y: &[f32],
    in_z: &[f32],
    in_x: &[f32],
    out_w: &mut [f32],
    out_y: &mut [f32],
    out_z: &mut [f32],
    out_x: &mut [f32],
    frames: usize,
) {
    let (m00, m01, m02, m03) = (m[0], m[1], m[2], m[3]);
    let (m10, m11, m12, m13) = (m[4], m[5], m[6], m[7]);
    let (m20, m21, m22, m23) = (m[8], m[9], m[10], m[11]);
    let (m30, m31, m32, m33) = (m[12], m[13], m[14], m[15]);
    for i in 0..frames {
        let (w, y, z, x) = (in_w[i], in_y[i], in_z[i], in_x[i]);
        out_w[i] = m00 * w + m01 * y + m02 * z + m03 * x;
        out_y[i] = m10 * w + m11 * y + m12 * z + m13 * x;
        out_z[i] = m20 * w + m21 * y + m22 * z + m23 * x;
        out_x[i] = m30 * w + m31 * y + m32 * z + m33 * x;
    }
}

// ─── Validation + pose interpolation ────────────────────────────────────

/// Verify all planar slices have identical length (== `frames`), and return it.
fn validate_planar_lengths(
    input: &[&[f32]; 4],
    output: &[&mut [f32]; 2],
) -> Result<usize, PanoramaAudioError> {
    let frames = input[0].len();
    let lens = [
        input[0].len(),
        input[1].len(),
        input[2].len(),
        input[3].len(),
    ];
    if !lens.iter().all(|&l| l == frames) {
        return Err(PanoramaAudioError::UnevenInputLength(lens));
    }
    for out in output {
        if out.len() < frames {
            return Err(PanoramaAudioError::OutputTooSmall {
                need: frames,
                got: out.len(),
            });
        }
    }
    Ok(frames)
}

/// Look up a `PoseYPR` at the given sample index by linear interpolation
/// between the two bracketing keyframes. Clamps to the endpoints outside
/// the keyframe range.
fn interpolate_pose_at_sample(keyframes: &[PoseKeyframe], sample: u64) -> PoseYPR {
    debug_assert!(!keyframes.is_empty());
    if sample <= keyframes[0].sample_index {
        return keyframes[0].pose;
    }
    let last = keyframes.last().unwrap();
    if sample >= last.sample_index {
        return last.pose;
    }
    // Linear scan — keyframe counts are ~duration/KEYFRAME_CHUNK_MS = few hundred
    // per minute, so log-n search saves little and adds branches.
    for pair in keyframes.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        if sample >= a.sample_index && sample <= b.sample_index {
            let span = (b.sample_index - a.sample_index).max(1) as f32;
            let t = (sample - a.sample_index) as f32 / span;
            return PoseYPR::lerp(a.pose, b.pose, t);
        }
    }
    last.pose
}

// ─── Diagnostic types ───────────────────────────────────────────────────

/// Row-major 4×4 identity, used for diagnostic reports of invalid poses.
/// rejects a pose (should not happen for finite YPR; guarded for safety).
const IDENTITY_ROTATION: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
];

/// Statistics of one embedded measured-HRTF channel filter, for the
/// coefficient report. `taps/peak/rms` reflect the filter after the
/// constructor's resample to the decoder's sample rate; `right_ear_sign`
/// encodes the mirror-symmetry fold applied for the right ear.
#[derive(Debug, Clone, Copy, Default)]
pub struct BinauralIrChannel {
    /// ACN channel name: "W" | "Y" | "Z" | "X".
    pub name: &'static str,
    /// Filter length in taps (0 when the decoder is stereo-only).
    pub taps: usize,
    /// Max |IR sample|.
    pub peak: f32,
    /// Root-mean-square of the IR.
    pub rms: f32,
    /// +1.0 or −1.0 — right-ear contribution sign for this channel.
    pub right_ear_sign: f32,
}

/// Snapshot of all coefficients [`PanoramaAudioDecoder`] would apply at a
/// given pose. Populated by
/// [`PanoramaAudioDecoder::coefficient_report`]; both fields are populated
/// unconditionally so a single report answers both layouts.
#[derive(Debug, Clone)]
pub struct CoefficientReport {
    pub convention: ChannelConvention,
    pub layout: OutputLayout,
    pub sample_rate: u32,
    pub pose: PoseYPR,
    /// 4×4 row-major SH rotation matrix, ACN order (rows/cols = W Y Z X).
    pub rotation_matrix: [f32; 16],
    /// 2×4 row-major stereo decode matrix.
    /// Row 0 = left ear coefficients [W, Y, Z, X]; row 1 = right ear.
    pub stereo_decode_matrix: [f32; 8],
    /// Per-channel measured-HRTF filter stats (ACN order W Y Z X) for the
    /// binaural path.
    pub binaural_ir_channels: [BinauralIrChannel; 4],
}

impl core::fmt::Display for CoefficientReport {
    /// Multi-line human-readable dump. Format is intentionally verbose so
    /// side-by-side comparisons (identity pose vs. yaw = 90° etc.) are
    /// legible in a browser devtools console or in `cargo test --nocapture`.
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        writeln!(
            f,
            "PanoramaAudioDecoder coefficients @ pose(yaw={:.3}, pitch={:.3}, roll={:.3})",
            self.pose.yaw_rad, self.pose.pitch_rad, self.pose.roll_rad,
        )?;
        writeln!(
            f,
            "  convention={:?}  layout={:?}  sample_rate={}",
            self.convention, self.layout, self.sample_rate,
        )?;
        writeln!(f, "  rotation (ACN, W Y Z X):")?;
        for row in 0..4 {
            let r = &self.rotation_matrix[row * 4..row * 4 + 4];
            writeln!(
                f,
                "    [{:>8.4} {:>8.4} {:>8.4} {:>8.4}]",
                r[0], r[1], r[2], r[3],
            )?;
        }
        writeln!(f, "  stereo decode (row L / row R, columns W Y Z X):")?;
        for (label, row) in [
            ("L", &self.stereo_decode_matrix[0..4]),
            ("R", &self.stereo_decode_matrix[4..8]),
        ] {
            writeln!(
                f,
                "    {label}: [{:>8.4} {:>8.4} {:>8.4} {:>8.4}]",
                row[0], row[1], row[2], row[3],
            )?;
        }
        writeln!(f, "  binaural measured-HRTF channel filters:")?;
        for s in self.binaural_ir_channels.iter() {
            writeln!(
                f,
                "    ir{}: taps={:>4} peak={:>8.5} rms={:>8.5} right_ear_sign={:+.0}",
                s.name, s.taps, s.peak, s.rms, s.right_ear_sign,
            )?;
        }
        Ok(())
    }
}

/// Snapshot of the matrix the decoder used at the tail of the most recent
/// streaming chunk. Populated by
/// [`PanoramaAudioDecoder::last_chunk_matrices`]; both matrix fields are
/// `Option` because only one path fills its own field per chunk.
#[derive(Debug, Clone, Copy)]
pub struct LastChunkMatrices {
    pub layout: OutputLayout,
    /// Total samples pushed so far (feeds a time-based throttle in the caller).
    pub sample_cursor: u64,
    pub sample_rate: u32,
    /// Pose applied at the tail of the most recent chunk's last sub-chunk.
    pub last_pose: PoseYPR,
    /// Populated for [`OutputLayout::Stereo`] streaming pushes; `None`
    /// otherwise.
    pub stereo_decode_matrix: Option<[f32; 8]>,
    /// Populated for [`OutputLayout::Binaural`] streaming pushes; `None`
    /// otherwise.
    pub rotation_matrix: Option<[f32; 16]>,
}

impl core::fmt::Display for LastChunkMatrices {
    /// Single line, ~200 chars, throttle-friendly. Layout chosen so a
    /// grep-friendly sequence of these lines makes matrix drift obvious
    /// at a glance without wrapping in a devtools console.
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let t = self.sample_cursor as f64 / self.sample_rate.max(1) as f64;
        write!(
            f,
            "t={t:>7.3}s pose(y={:>+6.3},p={:>+6.3},r={:>+6.3})",
            self.last_pose.yaw_rad, self.last_pose.pitch_rad, self.last_pose.roll_rad,
        )?;
        match (self.layout, self.stereo_decode_matrix, self.rotation_matrix) {
            (OutputLayout::Stereo, Some(m), _) => {
                write!(
                    f,
                    "  L[W Y Z X]=[{:+.3} {:+.3} {:+.3} {:+.3}]  R[W Y Z X]=[{:+.3} {:+.3} {:+.3} {:+.3}]",
                    m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7],
                )
            }
            (OutputLayout::Binaural, _, Some(m)) => {
                // 4×4 SH rotation is too wide for one line; print the
                // Y-out row (m[4..8]) which is the row that moves most
                // under yaw, and the Z-out row (m[8..12]) which moves
                // most under pitch. Together they characterise pose
                // drift at a glance.
                write!(
                    f,
                    "  rotY=[{:+.3} {:+.3} {:+.3} {:+.3}]  rotZ=[{:+.3} {:+.3} {:+.3} {:+.3}]",
                    m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11],
                )
            }
            _ => write!(f, "  (matrices not yet populated)"),
        }
    }
}
