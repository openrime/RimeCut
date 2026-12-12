pub const PREPROCESS_WGSL: &str = rimeflow_yolov8n::PREPROCESS_WGSL;

pub use rimeflow_webonnx_base::{LetterboxParams, PreprocessUniform};

pub struct PreprocessPipeline {
    inner: rimeflow_webonnx_base::PreprocessPipeline,
}

impl PreprocessPipeline {
    pub fn new(device: &wgpu::Device, dst_buffer_usage: wgpu::BufferUsages) -> Self {
        Self {
            inner: rimeflow_webonnx_base::PreprocessPipeline::new(
                device,
                rimeflow_yolov8n::DST_SIZE,
                dst_buffer_usage,
                PREPROCESS_WGSL,
            ),
        }
    }

    pub fn default_buffer_usage() -> wgpu::BufferUsages {
        rimeflow_webonnx_base::PreprocessPipeline::default_buffer_usage()
    }

    pub fn dispatch(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        scene_view: &wgpu::TextureView,
        letterbox: LetterboxParams,
    ) {
        self.inner
            .dispatch(device, queue, encoder, scene_view, letterbox)
    }

    pub fn output(&self) -> &wgpu::Buffer {
        self.inner.output()
    }
}
