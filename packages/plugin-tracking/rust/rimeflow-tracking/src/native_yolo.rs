//! Native YOLO backend — wraps `rimeflow_yolov8n::native_ort` with the
//! shared `PreprocessPipeline`. Consumers hand in a wgpu scene texture and
//! get back post-processed `Detection[]`.
//!
//! Enabled by feature `native`; downstream EPs (`native-directml`, ...) are
//! passed through to `rimeflow-yolov8n` unchanged.

#![cfg(all(not(target_arch = "wasm32"), feature = "native"))]

use std::sync::Arc;

use rimeflow_yolov8n::{
    native_ort::{InferError as YoloInferError, NativeOrtBackend, ResolvedEp},
    postprocess::{decode_yolo_output, nms, Detection},
    preprocess::{LetterboxParams, PreprocessPipeline},
    DST_SIZE,
};

/// Own the shared wgpu preprocess pipeline + a native ORT session.
///
/// Callers construct it once with a wgpu `Device`/`Queue` (typically the ones
/// that already back the compositor scene texture), then per frame call
/// `detect(&scene_view, src_w, src_h)`.
pub struct NativeYoloBackend {
    device: Arc<wgpu::Device>,
    queue: Arc<wgpu::Queue>,
    pipeline: PreprocessPipeline,
    ort: NativeOrtBackend,
    dst_size: u32,
}

impl NativeYoloBackend {
    pub fn new(
        device: Arc<wgpu::Device>,
        queue: Arc<wgpu::Queue>,
        model_bytes: &[u8],
    ) -> Result<Self, InferError> {
        let pipeline = PreprocessPipeline::new(
            &device,
            DST_SIZE,
            PreprocessPipeline::default_buffer_usage(),
        );
        let ort = NativeOrtBackend::new(model_bytes, &device, &queue, DST_SIZE)?;
        Ok(Self {
            device,
            queue,
            pipeline,
            ort,
            dst_size: DST_SIZE,
        })
    }

    pub fn resolved_ep(&self) -> ResolvedEp {
        self.ort.resolved_ep()
    }
    pub fn dst_size(&self) -> u32 {
        self.dst_size
    }

    /// Run preprocess + inference + NMS. The scene texture must live on the
    /// same `wgpu::Device` this backend was constructed with.
    pub fn detect(
        &mut self,
        scene_view: &wgpu::TextureView,
        src_w: u32,
        src_h: u32,
    ) -> Result<(Vec<Detection>, LetterboxParams), InferError> {
        let letterbox = LetterboxParams::compute(src_w, src_h, self.dst_size);

        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("rimeflow-tracking-native-yolo-preprocess"),
            });
        {
            self.pipeline
                .dispatch(&self.device, &self.queue, &mut enc, scene_view, letterbox);
        }
        self.queue.submit(Some(enc.finish()));

        let raw = self.ort.infer_from_wgpu_buffer(
            self.pipeline.output(),
            &self.device,
            &self.queue,
            letterbox,
        )?;
        let dets = decode_yolo_output(
            &raw,
            src_w,
            src_h,
            letterbox.scale,
            letterbox.pad_x_px(),
            letterbox.pad_y_px(),
        );
        let filtered = nms(&dets, 0.45);
        Ok((filtered, letterbox))
    }

    /// Skip the wgpu preprocess and feed a pre-normalized NCHW host slice
    /// straight through the model. Used by unit tests / smoke tests that don't
    /// have a real scene texture handy.
    pub fn detect_from_host_nchw(
        &mut self,
        nchw: &[f32],
        src_w: u32,
        src_h: u32,
    ) -> Result<(Vec<Detection>, LetterboxParams), InferError> {
        let letterbox = LetterboxParams::compute(src_w, src_h, self.dst_size);
        let raw = self.ort.infer_from_host_slice(nchw)?;
        let dets = decode_yolo_output(
            &raw,
            src_w,
            src_h,
            letterbox.scale,
            letterbox.pad_x_px(),
            letterbox.pad_y_px(),
        );
        let filtered = nms(&dets, 0.45);
        Ok((filtered, letterbox))
    }

    /// Detect on a host-side RGBA8 byte buffer (`w * h * 4` bytes). Uploads
    /// the pixels into a new wgpu texture on the backend's device, then runs
    /// the same GPU preprocess + inference path as `detect`.
    ///
    /// This is the entry point the Tauri `tracker_detect_rgba` command uses
    /// because the preview canvas RGBA is what the frontend can hand over
    /// (an IPC edge; the fully-GPU path would need a `nativeCompositor`
    /// scene texture already on this device).
    ///
    /// Wall-clock breakdown at 4K on tested hardware: ~5 ms upload,
    /// ~1 ms preprocess compute pass, ~15 ms DirectML inference,
    /// ~1 ms readback + NMS.
    pub fn detect_rgba(
        &mut self,
        rgba: &[u8],
        src_w: u32,
        src_h: u32,
    ) -> Result<(Vec<Detection>, LetterboxParams), InferError> {
        let expected = (src_w as usize) * (src_h as usize) * 4;
        if rgba.len() != expected {
            return Err(InferError::Yolo(
                rimeflow_yolov8n::native_ort::InferError::Shape {
                    expected,
                    got: rgba.len(),
                },
            ));
        }

        // Ephemeral upload texture — created per frame. wgpu recycles the
        // allocation cheaply on Dx12 / Metal; caching one would require
        // resizing whenever the source dimensions change and gains little.
        let tex = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("rimeflow-tracking-native-yolo-upload"),
            size: wgpu::Extent3d {
                width: src_w,
                height: src_h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4 * src_w),
                rows_per_image: Some(src_h),
            },
            wgpu::Extent3d {
                width: src_w,
                height: src_h,
                depth_or_array_layers: 1,
            },
        );
        let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
        self.detect(&view, src_w, src_h)
    }
}

/// Native YOLO tracker — preprocess + inference + NMS + ByteTrack.
///
/// The tracker keeps cross-frame state (`ByteTracker`), so consumers keep a
/// single instance alive across frames.
pub struct NativeYoloTracker {
    backend: NativeYoloBackend,
    tracker: crate::bytetrack::ByteTracker,
}

impl NativeYoloTracker {
    pub fn new(
        device: Arc<wgpu::Device>,
        queue: Arc<wgpu::Queue>,
        model_bytes: &[u8],
    ) -> Result<Self, InferError> {
        Ok(Self {
            backend: NativeYoloBackend::new(device, queue, model_bytes)?,
            tracker: crate::bytetrack::ByteTracker::new(30, 3),
        })
    }

    pub fn resolved_ep(&self) -> ResolvedEp {
        self.backend.resolved_ep()
    }

    pub fn detect_and_track(
        &mut self,
        scene_view: &wgpu::TextureView,
        src_w: u32,
        src_h: u32,
    ) -> Result<Vec<crate::bytetrack::Track>, InferError> {
        let (dets, _lb) = self.backend.detect(scene_view, src_w, src_h)?;
        Ok(self.tracker.update(&dets))
    }

    /// Same as `detect_and_track`, but for host-side RGBA8 input (see
    /// `NativeYoloBackend::detect_rgba` for the rationale).
    pub fn detect_and_track_rgba(
        &mut self,
        rgba: &[u8],
        src_w: u32,
        src_h: u32,
    ) -> Result<Vec<crate::bytetrack::Track>, InferError> {
        let (dets, _lb) = self.backend.detect_rgba(rgba, src_w, src_h)?;
        Ok(self.tracker.update(&dets))
    }

    pub fn find_nearest_track(&self, x: f32, y: f32) -> Option<u32> {
        self.tracker.find_nearest_track(x, y).map(|t| t.track_id)
    }

    pub fn reset(&mut self) {
        self.tracker.reset();
    }
}

/// Error surface for the native backend. Wraps the algorithm layer error so
/// callers can treat "session build failed" and "runtime infer failed"
/// identically at the API boundary.
#[derive(Debug, thiserror::Error)]
pub enum InferError {
    #[error("rimeflow-yolov8n: {0}")]
    Yolo(#[from] YoloInferError),
}
