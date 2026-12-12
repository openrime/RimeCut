//! §14.3.5 readback contract — Rust wire invariant.
//!
//! Mirrors `packages/api/__tests__/headless-readback.test.ts`.
//! Asserts a fully-populated `SharedFrameBuffer` serialises small
//! and contains no known pixel-bytes-shaped key. If either side
//! ever grows a `pixels`/`data`/`buffer`/... field, both tests fail
//! simultaneously and the IPC pixel-guard would reject the payload.

use rimecut_headless::{ReadbackPixelFormat, SharedFrameBuffer, SharedMemoryTransport};
use serde_json::Value;

const PIXEL_KEYS: &[&str] = &[
    "pixels", "data", "buffer", "bytes", "bitmap", "payload", "raw", "array",
];

fn assert_no_pixel_keys(value: &Value, path: &str) {
    match value {
        Value::Object(map) => {
            for (key, sub) in map {
                let lower = key.to_ascii_lowercase();
                assert!(
                    !PIXEL_KEYS.contains(&lower.as_str()),
                    "readback wire shape contains a forbidden pixel key \"{key}\" at {path}",
                );
                assert_no_pixel_keys(sub, &format!("{path}.{key}"));
            }
        }
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                assert_no_pixel_keys(item, &format!("{path}[{i}]"));
            }
        }
        _ => {}
    }
}

fn transports() -> Vec<SharedMemoryTransport> {
    vec![
        SharedMemoryTransport::PosixShm {
            name: "/rimecut-frame-1".into(),
            offset: 0,
        },
        SharedMemoryTransport::WindowsFileMapping {
            handle_id: "hnd-1".into(),
            offset: 0,
        },
        SharedMemoryTransport::WebgpuBuffer {
            buffer_key: "buf-1".into(),
        },
        SharedMemoryTransport::InProcessArraybuffer {
            buffer_key: "buf-2".into(),
        },
    ]
}

fn formats() -> Vec<ReadbackPixelFormat> {
    vec![
        ReadbackPixelFormat::Rgba8unorm,
        ReadbackPixelFormat::Bgra8unorm,
        ReadbackPixelFormat::Rgba16float,
        ReadbackPixelFormat::Rgba32float,
        ReadbackPixelFormat::Nv12,
        ReadbackPixelFormat::Yuv420p,
        ReadbackPixelFormat::Y8,
    ]
}

#[test]
fn shared_frame_buffer_serialises_small_and_carries_no_pixel_keys() {
    for transport in transports() {
        for format in formats() {
            let buffer = SharedFrameBuffer {
                buffer_id: "buf-A".into(),
                format,
                width: 1920,
                height: 1080,
                stride_bytes: 7680,
                byte_length: 7680 * 1080,
                transport: transport.clone(),
            };
            let encoded = serde_json::to_vec(&buffer).expect("serialise");
            assert!(
                encoded.len() < 1024,
                "descriptor exceeded 1 KiB (got {} bytes)",
                encoded.len(),
            );
            let value: Value = serde_json::from_slice(&encoded).expect("parse");
            assert_no_pixel_keys(&value, "$");
        }
    }
}

#[test]
fn readback_pixel_format_serde_matches_ts_kebab_case() {
    let cases = [
        (ReadbackPixelFormat::Rgba8unorm, "rgba8unorm"),
        (ReadbackPixelFormat::Bgra8unorm, "bgra8unorm"),
        (ReadbackPixelFormat::Rgba16float, "rgba16float"),
        (ReadbackPixelFormat::Rgba32float, "rgba32float"),
        (ReadbackPixelFormat::Nv12, "nv12"),
        (ReadbackPixelFormat::Yuv420p, "yuv420p"),
        (ReadbackPixelFormat::Y8, "y8"),
    ];
    for (format, expected) in cases {
        let json = serde_json::to_value(format).unwrap();
        assert_eq!(json.as_str(), Some(expected));
    }
}
