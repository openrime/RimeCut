use panorama_audio::{
    ChannelConvention, OutputLayout, PanoramaAudioDecoder, PoseKeyframe, PoseYPR,
};

fn main() {
    let mut dec = PanoramaAudioDecoder::new_first_order(
        ChannelConvention::AmbiX,
        OutputLayout::Stereo,
        48_000,
    )
    .unwrap();

    // Fake clip: 5 seconds, pose ramps yaw from 0 → π over the clip so the
    // stereo matrix is monotonically drifting — exactly the "did the matrix
    // actually change frame-to-frame?" scenario a QA loop cares about.
    let sample_rate = 48_000u64;
    let total_seconds = 5;
    let total_samples = sample_rate * total_seconds;
    let kf_stride = sample_rate / 200; // 5 ms
    let mut kfs = Vec::new();
    let mut sample_idx = 0u64;
    while sample_idx <= total_samples {
        let t = sample_idx as f32 / total_samples as f32;
        kfs.push(PoseKeyframe {
            sample_index: sample_idx,
            pose: PoseYPR {
                yaw_rad: -std::f32::consts::PI * t, // 0 → -π ("full head turn")
                pitch_rad: 0.0,
                roll_rad: 0.0,
            },
        });
        sample_idx += kf_stride;
    }
    dec.set_stream_keyframes(&kfs);

    // Push in 8192-frame chunks, dump the live matrix line at every ~1 s.
    let chunk = 8192usize;
    let w = vec![0.5f32; chunk];
    let y = vec![0.0f32; chunk];
    let z = vec![0.0f32; chunk];
    let x = vec![0.0f32; chunk];
    let mut out_l = vec![0.0f32; chunk];
    let mut out_r = vec![0.0f32; chunk];

    let stride = sample_rate; // 1 s
    let mut next_trace: u64 = 0;
    let mut consumed = 0u64;
    while consumed < total_samples {
        let n = ((total_samples - consumed) as usize).min(chunk);
        dec.push_planar_chunk(
            [&w[..n], &y[..n], &z[..n], &x[..n]],
            [&mut out_l[..n], &mut out_r[..n]],
        )
        .unwrap();
        if let Some(m) = dec.last_chunk_matrices() {
            if m.sample_cursor >= next_trace {
                println!("{m}");
                next_trace = m.sample_cursor + stride;
            }
        }
        consumed += n as u64;
    }
}
