use panorama_audio::{ChannelConvention, OutputLayout, PanoramaAudioDecoder, PoseYPR};

fn main() {
    let dec = PanoramaAudioDecoder::new_first_order(
        ChannelConvention::AmbiX,
        OutputLayout::Stereo,
        48_000,
    )
    .unwrap();
    println!("── identity pose ──");
    println!("{}", dec.coefficient_report(PoseYPR::IDENTITY));

    println!("── yaw -90° ──");
    println!(
        "{}",
        dec.coefficient_report(PoseYPR {
            yaw_rad: -std::f32::consts::FRAC_PI_2,
            pitch_rad: 0.0,
            roll_rad: 0.0,
        })
    );

    println!("── pitch +45° ──");
    println!(
        "{}",
        dec.coefficient_report(PoseYPR {
            yaw_rad: 0.0,
            pitch_rad: std::f32::consts::FRAC_PI_4,
            roll_rad: 0.0,
        })
    );
}
