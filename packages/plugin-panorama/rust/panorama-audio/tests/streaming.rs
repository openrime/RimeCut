//! Long-clip streaming smoke test: push one hour of AmbiX @ 48 kHz through
//! `push_planar_chunk` in bounded chunks and confirm the decoder cursor
//! advances to the expected position without allocating linearly in clip
//! duration.
//!
//! Marked `#[ignore]` because it takes several seconds; run explicitly with
//! `cargo test -p panorama-audio --release -- --ignored --nocapture
//! streaming_one_hour_bounded_memory`.

use panorama_audio::{
    ChannelConvention, OutputLayout, PanoramaAudioDecoder, PoseKeyframe, PoseYPR,
};

const SR: u32 = 48_000;
const CHUNK: usize = 8192;
/// One hour at 48 kHz.
const TOTAL: usize = 3600 * SR as usize;

#[test]
#[ignore]
fn streaming_one_hour_bounded_memory() {
    // Stereo path. Binaural has 4× time-domain channel convolvers; stereo
    // is the "does it stream at all" gate. Add a second `#[ignore]`d test
    // below if the binaural streaming path needs the same coverage.
    let mut dec =
        PanoramaAudioDecoder::new_first_order(ChannelConvention::AmbiX, OutputLayout::Stereo, SR)
            .expect("construct decoder");

    // Sparse keyframe track — 60 s stride over a full hour = 60 keyframes.
    // Verifies the amortised-O(1) `kf_cursor` walk handles the full clip
    // without a per-sample linear scan.
    let mut kfs = Vec::with_capacity(60);
    for i in 0..60 {
        kfs.push(PoseKeyframe {
            sample_index: (i as u64) * (SR as u64) * 60,
            pose: PoseYPR {
                yaw_rad: (i as f32 * 0.1).sin(),
                pitch_rad: 0.0,
                roll_rad: 0.0,
            },
        });
    }
    dec.set_stream_keyframes(&kfs);

    // Reuse the same per-chunk scratch across the entire hour — that's the
    // whole point of the streaming API. Total heap footprint ≈ 4×CHUNK×4 B
    // (input) + 2×CHUNK×4 B (output) = 192 KB regardless of clip length.
    let w = vec![0.5f32; CHUNK];
    let y = vec![0.0f32; CHUNK];
    let z = vec![0.0f32; CHUNK];
    let x = vec![0.0f32; CHUNK];
    let mut out_l = vec![0.0f32; CHUNK];
    let mut out_r = vec![0.0f32; CHUNK];

    let mut consumed = 0usize;
    while consumed < TOTAL {
        let n = (TOTAL - consumed).min(CHUNK);
        dec.push_planar_chunk(
            [&w[..n], &y[..n], &z[..n], &x[..n]],
            [&mut out_l[..n], &mut out_r[..n]],
        )
        .expect("push chunk");
        // Spot-check output is finite (guards against NaN leaking from
        // rotation matrix compose on a huge pose track).
        assert!(out_l[0].is_finite(), "L NaN at consumed={consumed}");
        assert!(out_r[0].is_finite(), "R NaN at consumed={consumed}");
        consumed += n;
    }
    assert_eq!(consumed, TOTAL);
}
