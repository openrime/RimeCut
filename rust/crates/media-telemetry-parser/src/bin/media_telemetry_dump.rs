//! Extract MediaTelemetry from an .osv / .insv / .360 / any supported container
//! and print it as JSON, using the pinned upstream parser and RimeCut's
//! GPS and panorama conversion layer.
//!
//! Usage:
//!     media_telemetry_dump <input>
//!
//! Emits JSON to stdout. The frame-level DJI `frame_meta[i].imu_attitude_after_fusion`
//! is exposed via `quaternions` (already extracted by `to_media_telemetry`),
//! plus `dual_lens_calibration` for model-specific intrinsics and `Extr` mapping.

use std::env;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    if args.len() != 2 {
        eprintln!("usage: media_telemetry_dump <input-video>");
        return ExitCode::from(2);
    }
    let path = &args[1];
    let data = match std::fs::read(path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("error: cannot read {}: {}", path, e);
            return ExitCode::from(2);
        }
    };

    match media_telemetry_parser::parse_file(&data) {
        Ok(telemetry) => match serde_json::to_string(&telemetry) {
            Ok(s) => {
                println!("{}", s);
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("error: serialize telemetry: {}", e);
                ExitCode::from(1)
            }
        },
        Err(e) => {
            eprintln!("error: parse_file: {:?}", e);
            ExitCode::from(1)
        }
    }
}
