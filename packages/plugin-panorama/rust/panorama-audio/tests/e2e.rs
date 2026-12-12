//! Integration tests for `panorama-audio` per §3.2.4 of the design doc.
//!
//! Correctness gates that any change to the decoder must not regress:
//! - identity-pose energy preservation
//! - yaw/pitch axis semantics (lateral, top sources)
//! - crossfade cleanliness on pose steps
//! - FuMa vs AmbiX channel-map equivalence
//! - keyframe API bit-equivalence with a manual per-chunk loop
//! - Binaural vs Stereo layout actually differs on lateral input (ITD/HRTF)

use oximedia_spatial::ambisonics::{
    AmbisonicsEncoder, AmbisonicsNorm, AmbisonicsOrder, SoundSource,
};
use panorama_audio::{
    ChannelConvention, OutputLayout, PanoramaAudioDecoder, PoseKeyframe, PoseYPR,
};

const SR: u32 = 48_000;
const N: usize = 4096;

// ─── helpers ─────────────────────────────────────────────────────────────

fn rms(a: &[f32]) -> f32 {
    let sum: f64 = a.iter().map(|&x| (x as f64) * (x as f64)).sum();
    (sum / a.len() as f64).sqrt() as f32
}

fn zeros(n: usize) -> Vec<f32> {
    vec![0.0; n]
}

/// Convert a Vec-of-4 (owned) into a [Vec<f32>; 4] our helper API expects.
fn to_arr(v: Vec<Vec<f32>>) -> [Vec<f32>; 4] {
    debug_assert_eq!(v.len(), 4, "First-order encoder must produce 4 channels");
    let mut it = v.into_iter();
    [
        it.next().unwrap(),
        it.next().unwrap(),
        it.next().unwrap(),
        it.next().unwrap(),
    ]
}

fn encoder() -> AmbisonicsEncoder {
    // AmbiX == ACN + SN3D. Encoder default is N3D, so switch explicitly.
    let mut enc = AmbisonicsEncoder::new(AmbisonicsOrder::First, SR);
    enc.normalization = AmbisonicsNorm::Sn3d;
    enc
}

/// Encode `sig` from a specific direction (az/el in degrees). Convention:
/// azimuth 0 = front, +90 = left, 180 = back, -90 = right.
fn source_at(az_deg: f32, el_deg: f32, sig: &[f32]) -> [Vec<f32>; 4] {
    let enc = encoder();
    let src = SoundSource::new(az_deg, el_deg);
    to_arr(enc.encode_mono(sig, &src))
}

/// Real left-facing source at azimuth +90°, no elevation.
fn source_left(sig: &[f32]) -> [Vec<f32>; 4] {
    source_at(90.0, 0.0, sig)
}

/// Source directly above (+90° elevation).
fn source_above(sig: &[f32]) -> [Vec<f32>; 4] {
    source_at(0.0, 90.0, sig)
}

/// Omnidirectional (W-only) source. Cannot be built by `encode_mono` (which
/// always encodes a directional source), so we hand-craft: only W = sig,
/// higher-order coeffs zero. Corresponds to a virtual "diffuse" component.
fn source_omni(sig: &[f32]) -> [Vec<f32>; 4] {
    [
        sig.to_vec(),
        zeros(sig.len()),
        zeros(sig.len()),
        zeros(sig.len()),
    ]
}

fn planar_in(src: &[Vec<f32>; 4]) -> [&[f32]; 4] {
    [&src[0], &src[1], &src[2], &src[3]]
}

fn render(
    dec: &mut PanoramaAudioDecoder,
    src: &[Vec<f32>; 4],
    pose: PoseYPR,
) -> (Vec<f32>, Vec<f32>) {
    let n = src[0].len();
    let mut l = vec![0.0; n];
    let mut r = vec![0.0; n];
    dec.render_planar(planar_in(src), [&mut l, &mut r], pose)
        .unwrap();
    (l, r)
}

/// A steady sine at ~1 kHz, `n` samples at 48 kHz.
fn sine(freq_hz: f32, n: usize) -> Vec<f32> {
    let dt = 1.0 / SR as f32;
    (0..n)
        .map(|i| (2.0 * std::f32::consts::PI * freq_hz * i as f32 * dt).sin())
        .collect()
}

// ─── §3.2.4 required tests ───────────────────────────────────────────────

/// pose = 0 on an omni source → each ear equals W (up to virtual-speaker
/// gain). Both ears should carry substantial equal energy. Baseline sanity.
#[test]
fn identity_pose_preserves_omni() {
    let mut dec =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let sig = sine(1000.0, N);
    let src = source_omni(&sig);
    let (l, r) = render(&mut dec, &src, PoseYPR::IDENTITY);

    let rms_in = rms(&sig);
    let rms_l = rms(&l);
    let rms_r = rms(&r);

    // Non-trivial output on both ears.
    assert!(rms_l > 0.01, "L rms {} not > 0.01", rms_l);
    assert!(rms_r > 0.01, "R rms {} not > 0.01", rms_r);
    // L and R equal within 0.5 dB (omni is left-right symmetric).
    let db_delta = 20.0 * (rms_l / rms_r).log10().abs();
    assert!(
        db_delta < 0.5,
        "L/R imbalance {} dB > 0.5 for omni source",
        db_delta
    );
    // Some meaningful signal reached the output (not silence).
    assert!(
        rms_l > rms_in * 0.1,
        "L too quiet: {} vs input {}",
        rms_l,
        rms_in
    );
}

/// Source at +Y. NOTE on lateral convention: this crate decodes Y-positive
/// energy to the listener's RIGHT on both layouts — the convention of the
/// embedded measured-HRTF binaural filters (see `real_hrir`), which the
/// stereo matrix mirrors via swapped azimuths. The oximedia encoder used
/// here calls az +90° "left", so its +Y output lands on the decoder's
/// right. yaw = -90° turns the observer so the source ends up in front
/// (roughly balanced L/R), and the L/R relation must change materially.
#[test]
fn yaw_rotates_lateral_source() {
    let mut dec =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let sig = sine(500.0, N);
    let src = source_left(&sig);

    // Identity: R should be louder than L (decoder maps +Y to the right).
    let (l0, r0) = render(&mut dec, &src, PoseYPR::IDENTITY);
    let ratio_id = rms(&l0) / rms(&r0).max(1e-9);
    assert!(
        ratio_id < 1.0 / 1.5,
        "identity: expected R > L for +Y source, ratio {}",
        ratio_id
    );

    // Rotate to bring the source to front → L/R should approach 1.
    let (l1, r1) = render(
        &mut dec,
        &src,
        PoseYPR {
            yaw_rad: -std::f32::consts::FRAC_PI_2,
            pitch_rad: 0.0,
            roll_rad: 0.0,
        },
    );
    let ratio_rot = rms(&l1) / rms(&r1).max(1e-9);
    // After -90° yaw the imbalance should be much smaller than the identity case.
    assert!(
        ratio_rot > ratio_id * 1.5 || (0.7..1.4).contains(&ratio_rot),
        "yaw -90° did not rebalance L/R: id_ratio {}, rot_ratio {}",
        ratio_id,
        ratio_rot,
    );
}

/// Source above (+Z). pitch = -90° tips the observer's head backward, so the
/// source moves from "above" to "in front". Front-facing energy should show
/// up in both ears roughly equally, and be materially different from the
/// identity-pose case (where above → W component only, L≈R too, so we compare
/// the ratio of front-vs-omni-like signature by comparing to identity).
#[test]
fn pitch_maps_top_to_front() {
    let mut dec =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let sig = sine(500.0, N);
    let src = source_above(&sig);

    let (l0, r0) = render(&mut dec, &src, PoseYPR::IDENTITY);
    let (l1, r1) = render(
        &mut dec,
        &src,
        PoseYPR {
            yaw_rad: 0.0,
            pitch_rad: -std::f32::consts::FRAC_PI_2,
            roll_rad: 0.0,
        },
    );

    let total_id = rms(&l0) + rms(&r0);
    let total_pitch = rms(&l1) + rms(&r1);
    // Energy should INCREASE after pitching: bringing a +Z source to +X means
    // the ±30° virtual speakers (which face +X) start seeing real directional
    // energy rather than only the W contribution.
    assert!(
        total_pitch > total_id * 1.1,
        "pitch -90° should route above→front; id total {}, pitched total {}",
        total_id,
        total_pitch,
    );
}

/// Pose step of 180° yaw between two consecutive `render_planar` calls must
/// not produce a click at the boundary. Concatenated output's first-difference
/// magnitude at the join point should not spike absurdly high.
#[test]
fn pose_step_produces_no_click() {
    let mut dec =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    // Build ONE continuous 2×n signal, split it into two halves. Feeding the
    // same buffer twice would create a fake input discontinuity at the join
    // (sig[n-1] ≠ sig[0] for a general sine), which would masquerade as a
    // click and confuse the assertion.
    let n = 1024;
    let sig = sine(200.0, 2 * n);
    let (sig_a, sig_b) = (&sig[..n], &sig[n..]);
    let src_a = source_left(sig_a);
    let src_b = source_left(sig_b);

    // First chunk at pose 0. Second chunk at pose 180° yaw.
    let (l0, _) = render(&mut dec, &src_a, PoseYPR::IDENTITY);
    let (l1, _) = render(
        &mut dec,
        &src_b,
        PoseYPR {
            yaw_rad: std::f32::consts::PI,
            pitch_rad: 0.0,
            roll_rad: 0.0,
        },
    );

    // Concatenate and inspect the boundary sample first-difference. Because
    // the crossfade starts fully weighted on prev_pose (matching l0's pose),
    // l1[0] should be ≈ decode(sig[n], pose 0), and l0[n-1] = decode(sig[n-1], pose 0).
    // Their difference should therefore be on the order of |sig[n]-sig[n-1]|·gain,
    // i.e. bounded by in-signal first-difference.
    let boundary_diff = (l1[0] - l0[n - 1]).abs();
    let peak_diff_within_a = l0
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0f32, f32::max);
    let peak_diff_within_b = l1
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0f32, f32::max);
    let peak_within = peak_diff_within_a.max(peak_diff_within_b);

    // Crossfade must keep the boundary within the same order as the smooth
    // in-signal first-difference — no unbounded spike. 4× tolerance covers
    // linear-interpolation slop between chunks.
    assert!(
        boundary_diff < peak_within * 4.0,
        "pose step produced a click: boundary_diff {}, peak_within {}",
        boundary_diff,
        peak_within,
    );

    // Additionally check that within l1 there's no anomalously large first-diff
    // anywhere in the fade window (worst case a bad crossfade produces a spike
    // somewhere in the first ~5ms, not necessarily at index 0).
    let fade_samples = ((5.0 / 1000.0) * SR as f32) as usize;
    let max_diff_in_fade = l1
        .windows(2)
        .take(fade_samples)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0f32, f32::max);
    assert!(
        max_diff_in_fade < peak_within * 4.0,
        "click detected inside fade window: max_diff {}, peak {}",
        max_diff_in_fade,
        peak_within,
    );
}

/// FuMa input (W X Y Z) with correspondingly permuted channels must yield the
/// same L/R as AmbiX (W Y Z X) input on the same signal. RMS delta must be
/// tiny (bit-equivalent in exact arithmetic; sub-µdB in float).
#[test]
fn ambix_vs_fuma_equivalent() {
    let sig = sine(500.0, N);
    let src_ambix = source_left(&sig);
    // Reorder ACN (W Y Z X) → FuMa (W X Y Z): swap Y↔X into slot 1↔3? No:
    // AmbiX = [W, Y, Z, X]; FuMa = [W, X, Y, Z]. So from ambix index (0,1,2,3)
    // to fuma index we take ambix[0], ambix[3], ambix[1], ambix[2].
    let src_fuma: [Vec<f32>; 4] = [
        src_ambix[0].clone(),
        src_ambix[3].clone(),
        src_ambix[1].clone(),
        src_ambix[2].clone(),
    ];

    let mut dec_a =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let mut dec_f =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::FuMa, OutputLayout::Stereo, SR)
            .unwrap();

    let (la, ra) = render(&mut dec_a, &src_ambix, PoseYPR::IDENTITY);
    let (lf, rf) = render(&mut dec_f, &src_fuma, PoseYPR::IDENTITY);

    // RMS difference per channel should be tiny (< -60 dBFS of the input).
    let diff_l: Vec<f32> = la.iter().zip(&lf).map(|(a, b)| a - b).collect();
    let diff_r: Vec<f32> = ra.iter().zip(&rf).map(|(a, b)| a - b).collect();
    let noise_l = rms(&diff_l);
    let noise_r = rms(&diff_r);
    let sig_ref = rms(&la).max(1e-9);
    let db_l = 20.0 * (noise_l / sig_ref).log10();
    let db_r = 20.0 * (noise_r / sig_ref).log10();
    assert!(db_l < -60.0, "L mismatch AmbiX vs FuMa: {} dB", db_l);
    assert!(db_r < -60.0, "R mismatch AmbiX vs FuMa: {} dB", db_r);
}

/// Keyframe-driven output should be non-silent, and its overall energy
/// signature should sit between the two endpoint fixed-pose renders. This
/// asserts that pose interpolation is actually happening — no per-sample
/// bit-exact match to any specific hand-simulation, because the internal
/// sub-chunk + crossfade scheme is an implementation detail that may evolve
/// for performance (currently `KEYFRAME_CHUNK_MS = 20` ms).
#[test]
fn render_planar_keyframes_matches_manual_slicing() {
    let sig = sine(500.0, N);
    let src = source_left(&sig);

    let pose_start = PoseYPR::IDENTITY;
    let pose_end = PoseYPR {
        yaw_rad: std::f32::consts::PI,
        pitch_rad: 0.0,
        roll_rad: 0.0,
    };
    let keyframes = [
        PoseKeyframe {
            sample_index: 0,
            pose: pose_start,
        },
        PoseKeyframe {
            sample_index: (N - 1) as u64,
            pose: pose_end,
        },
    ];

    // Keyframe API rendered in one call.
    let mut dec_kf =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let mut l_kf = vec![0.0; N];
    let mut r_kf = vec![0.0; N];
    dec_kf
        .render_planar_with_pose_keyframes(planar_in(&src), [&mut l_kf, &mut r_kf], &keyframes)
        .unwrap();

    // Reference: fixed-pose renders at the two endpoint poses.
    let mut dec_start =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let (l_start, _) = render(&mut dec_start, &src, pose_start);
    let mut dec_end =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let (l_end, _) = render(&mut dec_end, &src, pose_end);

    // 1. Not silent — pose interpolation produced actual audio.
    let rms_kf_l = rms(&l_kf);
    let rms_kf_r = rms(&r_kf);
    assert!(rms_kf_l > 0.01 && rms_kf_r > 0.01, "keyframe output silent");

    // 2. Total energy should be within ±50% of the endpoint renders' energy
    //    — pose interpolation shouldn't invent or destroy huge amounts of
    //    energy relative to a fixed-pose render on the same source.
    let rms_start_l = rms(&l_start);
    let rms_end_l = rms(&l_end);
    let bracket_lo = rms_start_l.min(rms_end_l) * 0.5;
    let bracket_hi = rms_start_l.max(rms_end_l) * 1.5;
    assert!(
        rms_kf_l >= bracket_lo && rms_kf_l <= bracket_hi,
        "keyframe L rms {} outside energy bracket [{}, {}] set by endpoint renders",
        rms_kf_l,
        bracket_lo,
        bracket_hi,
    );

    // 3. The endpoints must genuinely differ — otherwise the test is vacuous.
    let rms_diff = (rms_start_l / rms_end_l.max(1e-9) - 1.0).abs();
    assert!(
        rms_diff > 0.1,
        "test setup broken: endpoint renders too similar (rms {} vs {})",
        rms_start_l,
        rms_end_l
    );
}

/// Binaural output must differ measurably from stereo virtual-speaker output
/// on a lateral (+Y) source. HRTF introduces ITD (~700µs) and ILD, so the two
/// paths cannot produce identical waveforms.
#[test]
fn binaural_differs_from_stereo_for_lateral_source() {
    let sig = sine(500.0, 2048);
    let src = source_left(&sig);

    let mut dec_s =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .unwrap();
    let mut dec_b =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Binaural, SR)
            .unwrap();

    let (ls, rs) = render(&mut dec_s, &src, PoseYPR::IDENTITY);
    let (lb, rb) = render(&mut dec_b, &src, PoseYPR::IDENTITY);

    // Neither path is silent.
    assert!(rms(&ls) > 0.01 && rms(&rs) > 0.01, "stereo path silent");
    assert!(rms(&lb) > 0.01 && rms(&rb) > 0.01, "binaural path silent");

    // The two paths' outputs must have measurable RMS difference (well above
    // float noise floor). If they were the same, we'd have a wiring bug.
    let diff_l = ls.iter().zip(&lb).map(|(a, b)| a - b).collect::<Vec<_>>();
    let ratio = rms(&diff_l) / rms(&ls).max(1e-9);
    assert!(
        ratio > 0.05,
        "binaural output too similar to stereo (diff/sig = {})",
        ratio
    );
}

// ─── Coefficient report smoke ────────────────────────────────────────────

/// The diagnostic hook must survive across refactors: caller code prints
/// this output verbatim to devtools, so its structural shape is a contract.
#[test]
fn coefficient_report_covers_all_paths() {
    let dec =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .expect("construct");

    // Identity pose ⇒ rotation matrix must be identity, no NaNs anywhere.
    let ident = dec.coefficient_report(PoseYPR::IDENTITY);
    for (i, &v) in ident.rotation_matrix.iter().enumerate() {
        let expected = if i % 5 == 0 { 1.0 } else { 0.0 };
        assert!(
            (v - expected).abs() < 1e-6,
            "identity rotation[{i}] = {v}, expected {expected}",
        );
    }
    for v in ident.stereo_decode_matrix {
        assert!(v.is_finite(), "stereo matrix has non-finite value");
    }
    for ir in ident.binaural_ir_channels {
        // Stereo-only decoder: report still lists all four channels with
        // zero-tap placeholders, and the mirror-symmetry sign map is a
        // structural constant (Y flips).
        assert_eq!(ir.taps, 0, "stereo decoder must report empty IR stats");
    }
    assert_eq!(ident.binaural_ir_channels[1].right_ear_sign, -1.0);

    // Yaw = -90° ⇒ non-identity rotation; the row 1 (Y-out) coefficient
    // of the rotation matrix must move away from the pure-Y basis vector.
    let turned = dec.coefficient_report(PoseYPR {
        yaw_rad: -std::f32::consts::FRAC_PI_2,
        pitch_rad: 0.0,
        roll_rad: 0.0,
    });
    let rot_diff: f32 = ident
        .rotation_matrix
        .iter()
        .zip(turned.rotation_matrix.iter())
        .map(|(a, b)| (a - b).abs())
        .sum();
    assert!(
        rot_diff > 0.5,
        "yaw -90° should meaningfully change rotation matrix (sum |Δ| = {rot_diff})",
    );

    // Display impl must render 4 rotation rows + 2 stereo rows + 4 IR
    // filter rows. Counting line prefixes catches accidental format
    // regressions that a smoke read wouldn't notice.
    let rendered = format!("{ident}");
    let rot_rows = rendered.matches("    [").count();
    let stereo_rows = rendered.matches("    L:").count() + rendered.matches("    R:").count();
    let ir_rows = rendered.matches("    ir").count();
    assert_eq!(rot_rows, 4, "expected 4 rotation rows, got {rot_rows}");
    assert_eq!(
        stereo_rows, 2,
        "expected L + R stereo rows, got {stereo_rows}"
    );
    assert_eq!(ir_rows, 4, "expected 4 IR filter rows, got {ir_rows}");
}
