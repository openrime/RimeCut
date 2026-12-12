include!(concat!(env!("OUT_DIR"), "/ort_bridge_generated.rs"));
pub use rimeflow_webonnx_base::ort_bridge::{extract_web_gpu_buffer, get_f64, get_output_f32};
