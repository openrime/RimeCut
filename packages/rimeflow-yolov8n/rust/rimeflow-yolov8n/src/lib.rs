pub mod postprocess;

/// YOLOv8n preprocess shader shared by Web and native runtime adapters.
pub const PREPROCESS_WGSL: &str = include_str!("../shaders/preprocess.wgsl");

/// Web model URL used by the Public Web ONNX adapter.
pub const MODEL_URL: &str = "/models/yolov8n.onnx";

/// Embedded ONNX weights for native adapters.
#[cfg(feature = "model-embedded")]
pub const MODEL_BYTES: &[u8] = include_bytes!("../models/yolov8n.onnx");

pub const DST_SIZE: u32 = 640;
pub const INPUT_SHAPE: [i64; 4] = [1, 3, DST_SIZE as i64, DST_SIZE as i64];
