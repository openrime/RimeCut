fn main() {
    // Generate ORT bridge for WASM yolo tracking.
    // Feature gate doesn't work in build.rs, but the generation is idempotent.
    #[cfg(feature = "wasm-yolo")]
    {
        use rimeflow_webonnx_base::build_helper::{generate_extern_block, BridgeConfig};
        use std::path::Path;

        generate_extern_block(&BridgeConfig {
            wgsl_path: Path::new(
                "../../../rimeflow-yolov8n/rust/rimeflow-yolov8n/shaders/preprocess.wgsl",
            ),
            dst_size: rimeflow_yolov8n::DST_SIZE,
        })
        .expect("rimeflow-webonnx-base build helper failed");
    }
}
