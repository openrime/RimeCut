//! Test-only real GPU provider + real GIF encoder used by the external Rust
//! consumer acceptance tests.
//!
//! This module contains NO production API. It demonstrates that the public
//! `SessionRenderDriver` and `AsyncExportJobDriver` contracts are sufficient
//! for an external host: one injected `wgpu::GpuContext` owns every rendered
//! texture, scene evaluation goes through the public Rust
//! `rimecut_timeline::build_scene_frame` contract, and export encodes those
//! compositor-produced frames into a real animated GIF with the `image`
//! crate's `GifEncoder`.
//!
//! No byte-counting driver, no synthetic payload: every reported byte comes
//! from a real encoded GIF file.

use std::collections::HashMap;
use std::fs::File;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use compositor::rasterizer::TextureRasterizer;
use compositor::Compositor;
use gpu::{wgpu, GpuContext};
use image::codecs::gif::{GifDecoder, GifEncoder, Repeat};
use image::{AnimationDecoder, Delay, Frame as ImageFrame, RgbaImage};
use parking_lot::Mutex;
use rimecut_headless::{
    AsyncExportJobDriver, BoxedFuture, EngineError, EngineErrorCode, ExportJobDriverFactory,
    ExportJobRequest, ExportStep, ExportStepResult, FrameResult, OpaqueFrameHandle,
    ProjectDocument, SessionRenderDriver, SessionRenderRequest,
};
use rimecut_timeline::{
    build_scene_frame, ExportPlan, SceneFrameMedia, SceneFrameOutput, SceneFrameRequest,
    SceneFrameTexture,
};
use serde_json::{json, Value};

pub const REAL_PROVIDER_ID: &str = "org.rimecut.test.real-wgpu-gif";
const TICKS_PER_SECOND: i128 = 120_000;

/// Leases/statistics for one real export job.
#[derive(Debug)]
pub struct JobStats {
    frames_encoded: AtomicU64,
    file_bytes: AtomicU64,
    drained: AtomicBool,
    cancelled: AtomicBool,
    entered_first_frame: AtomicBool,
    snapshot_revision: AtomicU64,
}

impl JobStats {
    fn new(snapshot_revision: u64) -> Self {
        Self {
            frames_encoded: AtomicU64::new(0),
            file_bytes: AtomicU64::new(0),
            drained: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            entered_first_frame: AtomicBool::new(false),
            snapshot_revision: AtomicU64::new(snapshot_revision),
        }
    }

    pub fn frames_encoded(&self) -> u64 {
        self.frames_encoded.load(Ordering::Acquire)
    }

    pub fn file_bytes(&self) -> u64 {
        self.file_bytes.load(Ordering::Acquire)
    }

    pub fn drained(&self) -> bool {
        self.drained.load(Ordering::Acquire)
    }

    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub fn entered_first_frame(&self) -> bool {
        self.entered_first_frame.load(Ordering::Acquire)
    }

    pub fn snapshot_revision(&self) -> u64 {
        self.snapshot_revision.load(Ordering::Acquire)
    }
}

#[derive(Default)]
struct Behavior {
    fail_after_frames: Option<u64>,
    gate_first_frame: bool,
}

/// Controls one behavior for the next factory invocation. The behavior is
/// consumed by the factory, so it cannot alter a job that already started.
pub struct RealGifExportControl {
    context: Arc<GpuContext>,
    gate: Arc<tokio::sync::Notify>,
    behavior: Mutex<Behavior>,
    jobs: Mutex<HashMap<String, Arc<JobStats>>>,
}

impl RealGifExportControl {
    fn new(context: Arc<GpuContext>) -> Self {
        Self {
            context,
            gate: Arc::new(tokio::sync::Notify::new()),
            behavior: Mutex::new(Behavior::default()),
            jobs: Mutex::new(HashMap::new()),
        }
    }

    pub fn gpu_context(&self) -> &Arc<GpuContext> {
        &self.context
    }

    /// Make the next created export job fail after `frames` successfully
    /// encoded frames, exercising the failure drain + partial-file removal path.
    pub fn arm_failure_after_frames(&self, frames: u64) {
        self.behavior.lock().fail_after_frames = Some(frames);
    }

    /// Make the next created export job block on its first frame until the
    /// driver is cancelled/drained (or `notify_gate` is called).
    pub fn arm_gate_on_first_frame(&self) {
        self.behavior.lock().gate_first_frame = true;
    }

    pub fn notify_gate(&self) {
        self.gate.notify_one();
    }

    pub fn job(&self, job_id: &str) -> Option<Arc<JobStats>> {
        self.jobs.lock().get(job_id).cloned()
    }

    fn take_behavior(&self) -> (Option<u64>, bool) {
        let mut behavior = self.behavior.lock();
        let taken = (behavior.fail_after_frames.take(), behavior.gate_first_frame);
        behavior.gate_first_frame = false;
        taken
    }
}

/// An externally owned GPU consumer with one injected context.
pub struct RealGpuMediaProvider {
    pub context: Arc<GpuContext>,
    pub renderer: Arc<RealGpuSceneRenderer>,
    pub control: Arc<RealGifExportControl>,
    pub export_driver_factory: ExportJobDriverFactory,
}

/// Create the real provider. A missing wgpu adapter is an explicit failure:
/// these consumer tests never silently skip their GPU promises.
pub fn real_gpu_media_provider() -> RealGpuMediaProvider {
    let context = pollster::block_on(GpuContext::new()).unwrap_or_else(|error| {
        panic!(
            "real wgpu adapter unavailable; external consumer acceptance requires a GPU: {error:?}"
        )
    });
    let context = Arc::new(context);
    let renderer = Arc::new(RealGpuSceneRenderer::new(context.clone()));
    let control = Arc::new(RealGifExportControl::new(context.clone()));

    let factory_control = control.clone();
    let export_driver_factory: ExportJobDriverFactory = Arc::new(
        move |request: &ExportJobRequest,
              _plan: &ExportPlan,
              snapshot: &Value|
              -> Result<Arc<dyn AsyncExportJobDriver>, EngineError> {
            let (fail_after_frames, gate_first_frame) = factory_control.take_behavior();
            let document: ProjectDocument =
                serde_json::from_value(snapshot.clone()).map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("export snapshot is not a project document: {error}"),
                    )
                })?;
            let destination = PathBuf::from(&request.destination.locator);
            if destination
                .extension()
                .and_then(|extension| extension.to_str())
                .map_or(true, |extension| !extension.eq_ignore_ascii_case("gif"))
            {
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!(
                        "real GIF export provider requires a .gif destination, got {}",
                        destination.display()
                    ),
                ));
            }
            let scene_exists = document
                .scenes
                .iter()
                .any(|scene| scene.scene_id == request.scene_id);
            if !scene_exists {
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!(
                        "export scene {} is missing from the bound snapshot",
                        request.scene_id
                    ),
                ));
            }
            let (width, height) = canvas_size(&document);
            let stats = Arc::new(JobStats::new(document.revision.counter));
            factory_control
                .jobs
                .lock()
                .insert(request.job_id.clone(), stats.clone());
            let context = factory_control.context.clone();
            let compositor = Mutex::new(Compositor::new(&context));
            Ok(Arc::new(RealGifExportDriver {
                context,
                compositor,
                document,
                scene_id: request.scene_id.clone(),
                destination,
                width,
                height,
                encoder: Mutex::new(None),
                stats,
                fail_after_frames,
                gate_first_frame,
                gate: factory_control.gate.clone(),
            }) as Arc<dyn AsyncExportJobDriver>)
        },
    );

    RealGpuMediaProvider {
        context,
        renderer,
        control,
        export_driver_factory,
    }
}

fn canvas_size(document: &ProjectDocument) -> (u32, u32) {
    document
        .render_settings
        .as_ref()
        .map(|settings| (settings.width, settings.height))
        .filter(|(width, height)| *width > 0 && *height > 0)
        .unwrap_or((640, 360))
}

fn us_to_ticks(time_us: i64) -> Result<i64, String> {
    if time_us < 0 {
        return Err("render time must be non-negative microseconds".into());
    }
    let ticks = (i128::from(time_us) * TICKS_PER_SECOND + 500_000) / 1_000_000;
    i64::try_from(ticks).map_err(|_| "render time exceeds media-time range".to_string())
}

fn media_map(document: &ProjectDocument) -> HashMap<String, SceneFrameMedia> {
    let mut media = HashMap::new();
    for reference in &document.media {
        let nested = reference.metadata.get("metadata");
        let number = |key: &str| {
            reference
                .metadata
                .get(key)
                .or_else(|| nested.and_then(|value| value.get(key)))
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
        };
        let (Some(width), Some(height)) = (number("width"), number("height")) else {
            continue;
        };
        if width <= 0.0 || height <= 0.0 {
            continue;
        }
        media.insert(
            reference.media_id.clone(),
            SceneFrameMedia {
                width: width as u32,
                height: height as u32,
                rotation: number("rotation").unwrap_or(0.0),
            },
        );
    }
    media
}

fn scene_frame_request(
    document: &ProjectDocument,
    scene_id: &str,
    ticks: i64,
    width: u32,
    height: u32,
) -> Result<SceneFrameRequest, String> {
    let scene = document
        .scenes
        .iter()
        .find(|scene| scene.scene_id == scene_id)
        .ok_or_else(|| format!("scene {scene_id} is not present in the document"))?;
    Ok(SceneFrameRequest {
        payload: scene.payload.clone(),
        time: ticks,
        width,
        height,
        position_scale: 1.0,
        background: document
            .render_settings
            .as_ref()
            .map(|settings| settings.background.clone()),
        media: media_map(document),
        contributions: json!({}),
    })
}

fn scene_id_for(
    document: &ProjectDocument,
    request: &SessionRenderRequest,
) -> Result<String, EngineError> {
    if let Some(scene_id) = request
        .render_payload
        .as_ref()
        .and_then(|payload| payload.get("sceneId"))
        .and_then(Value::as_str)
    {
        return Ok(scene_id.to_string());
    }
    document
        .current_scene_id
        .clone()
        .or_else(|| document.scenes.first().map(|scene| scene.scene_id.clone()))
        .ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::RenderFailed,
                "document has no current scene to render",
            )
        })
}

fn render_ticks(request: &SessionRenderRequest) -> Result<i64, EngineError> {
    if let Some(ticks) = request
        .render_payload
        .as_ref()
        .and_then(|payload| payload.get("timeTicks"))
        .and_then(Value::as_i64)
    {
        return Ok(ticks);
    }
    us_to_ticks(request.time_us)
        .map_err(|error| EngineError::new(EngineErrorCode::RenderFailed, error))
}

fn texture_bytes(rgba: Vec<u8>, format: wgpu::TextureFormat) -> Vec<u8> {
    match format {
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => {
            let mut bytes = rgba;
            for pixel in bytes.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
            bytes
        }
        _ => rgba,
    }
}

/// Materialize one Rust scene texture request on the injected context.
///
/// `kind == "scene"` carries a fully Rust-built nested `SceneFrameOutput`
/// (template clip). It is rendered recursively on the same compositor/context
/// and the resulting offscreen texture is registered under the parent texture
/// id, so the parent's own layer/group descriptor handles scale, rotation,
/// shear and group opacity without host geometry math.
fn materialize_scene_texture(
    context: &GpuContext,
    compositor: &mut Compositor,
    texture: &SceneFrameTexture,
) -> Result<(), String> {
    if texture.width == 0 || texture.height == 0 {
        return Err(format!("texture {} has invalid dimensions", texture.id));
    }
    match texture.kind.as_str() {
        "scene" => {
            let nested = texture.scene.as_deref().ok_or_else(|| {
                format!(
                    "scene texture {} has no nested SceneFrameOutput; the real provider does not synthesize template pixels",
                    texture.id
                )
            })?;
            let mut materialized: Vec<String> = Vec::with_capacity(nested.textures.len());
            for nested_texture in &nested.textures {
                if let Err(error) = materialize_scene_texture(context, compositor, nested_texture) {
                    for id in materialized {
                        compositor.release_texture(&id);
                    }
                    return Err(error);
                }
                materialized.push(nested_texture.id.clone());
            }
            let rendered = compositor
                .render_frame_to_texture(context, &nested.frame)
                .map_err(|error| format!("nested template render failed: {error}"));
            for id in materialized {
                compositor.release_texture(&id);
            }
            let rendered = rendered?;
            let width = rendered.width();
            let height = rendered.height();
            compositor.upsert_texture(texture.id.clone(), rendered, width, height);
            Ok(())
        }
        _ => {
            // Every non-scene source is materialized through the shared
            // public recipe rasterizer so graphic/stroke/text/css semantics
            // are not reimplemented (and never bypassed) by this provider.
            let recipe = texture.recipe.as_ref().ok_or_else(|| {
                format!(
                    "texture {} kind {} has no materialization recipe; the real provider has no media decoder or effect IO for it",
                    texture.id, texture.kind
                )
            })?;
            let recipe_json = serde_json::to_string(recipe).map_err(|error| {
                format!("texture {} recipe is not serializable: {error}", texture.id)
            })?;
            let rgba = TextureRasterizer::rasterize_recipe_json(&recipe_json).map_err(|error| {
                format!(
                    "texture {} recipe rasterization failed: {error}",
                    texture.id
                )
            })?;
            let expected = texture.width as usize * texture.height as usize * 4;
            if rgba.len() != expected {
                return Err(format!(
                    "texture {} recipe rasterized {} bytes, expected {} for {}x{}",
                    texture.id,
                    rgba.len(),
                    expected,
                    texture.width,
                    texture.height
                ));
            }
            let bytes = texture_bytes(rgba, context.texture_format());
            let gpu_texture =
                context.create_render_texture(texture.width, texture.height, "scene-source");
            context.queue().write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &gpu_texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &bytes,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(texture.width * 4),
                    rows_per_image: Some(texture.height),
                },
                wgpu::Extent3d {
                    width: texture.width,
                    height: texture.height,
                    depth_or_array_layers: 1,
                },
            );
            compositor.upsert_texture(
                texture.id.clone(),
                gpu_texture,
                texture.width,
                texture.height,
            );
            Ok(())
        }
    }
}

/// Materialize a `SceneFrameOutput` with the shared compositor on the injected
/// context and return the real rendered texture.
fn compositor_render(
    context: &GpuContext,
    compositor: &mut Compositor,
    output: &SceneFrameOutput,
) -> Result<wgpu::Texture, String> {
    let mut materialized = Vec::with_capacity(output.textures.len());
    for texture in &output.textures {
        materialize_scene_texture(context, compositor, texture)?;
        materialized.push(texture.id.clone());
    }
    let rendered = compositor
        .render_frame_to_texture(context, &output.frame)
        .map_err(|error| format!("compositor render failed: {error}"));
    for id in materialized {
        compositor.release_texture(&id);
    }
    rendered
}

fn read_texture_rgba(
    context: &GpuContext,
    texture: &wgpu::Texture,
) -> Result<(u32, u32, Vec<u8>), String> {
    let width = texture.width();
    let height = texture.height();
    let unpadded_bytes_per_row = width * 4;
    let padded_bytes_per_row = unpadded_bytes_per_row.div_ceil(256) * 256;
    let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("external-consumer-readback"),
        size: u64::from(padded_bytes_per_row) * u64::from(height),
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("external-consumer-readback-encoder"),
        });
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded_bytes_per_row),
                rows_per_image: Some(height),
            },
        },
        wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit([encoder.finish()]);
    let slice = buffer.slice(..);
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    context
        .device()
        .poll(wgpu::PollType::wait_indefinitely())
        .map_err(|error| format!("device poll failed: {error:?}"))?;
    receiver
        .recv()
        .map_err(|_| "texture readback callback was dropped".to_string())?
        .map_err(|error| format!("texture readback failed: {error:?}"))?;
    let mapped = slice.get_mapped_range();
    let mut rgba = Vec::with_capacity((unpadded_bytes_per_row * height) as usize);
    for row in 0..height {
        let start = (row * padded_bytes_per_row) as usize;
        rgba.extend_from_slice(&mapped[start..start + unpadded_bytes_per_row as usize]);
    }
    drop(mapped);
    buffer.unmap();
    if matches!(
        context.texture_format(),
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb
    ) {
        for pixel in rgba.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
    }
    Ok((width, height, rgba))
}

struct RetainedTexture {
    session_id: String,
    texture: wgpu::Texture,
}

/// Real `SessionRenderDriver`: retained wgpu textures on one injected context.
pub struct RealGpuSceneRenderer {
    context: Arc<GpuContext>,
    compositor: Mutex<Compositor>,
    next_frame: AtomicU64,
    retained: Mutex<HashMap<String, RetainedTexture>>,
    disposed_sessions: Mutex<Vec<String>>,
    released: AtomicU64,
}

impl RealGpuSceneRenderer {
    fn new(context: Arc<GpuContext>) -> Self {
        let compositor = Compositor::new(&context);
        Self {
            context,
            compositor: Mutex::new(compositor),
            next_frame: AtomicU64::new(1),
            retained: Mutex::new(HashMap::new()),
            disposed_sessions: Mutex::new(Vec::new()),
            released: AtomicU64::new(0),
        }
    }

    pub fn gpu_context(&self) -> &Arc<GpuContext> {
        &self.context
    }

    pub fn live_frame_count(&self) -> usize {
        self.retained.lock().len()
    }

    pub fn released_frame_count(&self) -> u64 {
        self.released.load(Ordering::Acquire)
    }

    pub fn disposed_sessions(&self) -> Vec<String> {
        self.disposed_sessions.lock().clone()
    }

    /// Independent test-boundary readback of a retained texture.
    pub fn read_frame_rgba(
        &self,
        frame_id: &str,
    ) -> Result<Option<(u32, u32, Vec<u8>)>, EngineError> {
        let retained = self.retained.lock();
        let Some(frame) = retained.get(frame_id) else {
            return Ok(None);
        };
        read_texture_rgba(&self.context, &frame.texture)
            .map(Some)
            .map_err(|error| EngineError::new(EngineErrorCode::RenderFailed, error))
    }
}

impl SessionRenderDriver for RealGpuSceneRenderer {
    fn render<'a>(
        &'a self,
        document: &'a ProjectDocument,
        request: &'a SessionRenderRequest,
    ) -> BoxedFuture<'a, Vec<FrameResult>> {
        Box::pin(async move {
            if request.cancelled {
                return Err(EngineError::new(
                    EngineErrorCode::RenderCancelled,
                    "render was cancelled before frame materialization",
                ));
            }
            let scene_id = scene_id_for(document, request)?;
            let ticks = render_ticks(request)?;
            let frame_request =
                scene_frame_request(document, &scene_id, ticks, request.width, request.height)
                    .map_err(|error| EngineError::new(EngineErrorCode::RenderFailed, error))?;
            let output = build_scene_frame(&frame_request).map_err(|error| {
                EngineError::new(
                    EngineErrorCode::RenderFailed,
                    format!("Rust scene frame evaluation failed: {error}"),
                )
            })?;
            let texture = {
                let mut compositor = self.compositor.lock();
                let texture = compositor_render(&self.context, &mut compositor, &output)
                    .map_err(|error| EngineError::new(EngineErrorCode::RenderFailed, error))?;
                // This Session keeps the frame texture alive until the consumer
                // releases it. Claim it while the compositor is still locked so
                // the next frame's recycle cannot reuse it as an intermediate
                // and overwrite pixels a prior lease still reads.
                compositor.take_texture_ownership(&texture);
                texture
            };
            let width = texture.width();
            let height = texture.height();
            let index = self.next_frame.fetch_add(1, Ordering::AcqRel);
            let frame_id = format!("{}:gpu-frame:{index}", request.session_id);
            self.retained.lock().insert(
                frame_id.clone(),
                RetainedTexture {
                    session_id: request.session_id.clone(),
                    texture,
                },
            );
            Ok(vec![FrameResult {
                handle: OpaqueFrameHandle {
                    frame_id: frame_id.clone(),
                    owner_provider_id: REAL_PROVIDER_ID.to_string(),
                    handle_kind: "wgpu-texture".to_string(),
                    handle_version: 1,
                    width,
                    height,
                    pts_us: request.time_us,
                    sample_index: index,
                    lifetime_token: frame_id,
                    compatible_capabilities: vec!["render.compositor/v1".to_string()],
                    gpu_interop: "wgpu-texture".to_string(),
                },
                capability: "render.compositor/v1".to_string(),
                provider_id: REAL_PROVIDER_ID.to_string(),
                diagnostics: None,
            }])
        })
    }

    fn release_frame<'a>(&'a self, _session_id: &'a str, frame_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            if self.retained.lock().remove(frame_id).is_some() {
                self.released.fetch_add(1, Ordering::AcqRel);
            }
            Ok(())
        })
    }

    fn dispose_session<'a>(&'a self, session_id: &'a str) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            let leaked = {
                let mut retained = self.retained.lock();
                let leaked = retained
                    .iter()
                    .filter(|(_, frame)| frame.session_id == session_id)
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>();
                for id in &leaked {
                    retained.remove(id);
                }
                leaked
            };
            self.disposed_sessions.lock().push(session_id.to_string());
            if !leaked.is_empty() {
                return Err(EngineError::new(
                    EngineErrorCode::RenderFailed,
                    format!(
                        "session {session_id} disposed with {} unreleased GPU frames",
                        leaked.len()
                    ),
                ));
            }
            Ok(())
        })
    }
}

/// Real async export driver: scene frames -> compositor -> animated GIF file.
struct RealGifExportDriver {
    context: Arc<GpuContext>,
    compositor: Mutex<Compositor>,
    document: ProjectDocument,
    scene_id: String,
    destination: PathBuf,
    width: u32,
    height: u32,
    encoder: Mutex<Option<GifEncoder<File>>>,
    stats: Arc<JobStats>,
    fail_after_frames: Option<u64>,
    gate_first_frame: bool,
    gate: Arc<tokio::sync::Notify>,
}

impl RealGifExportDriver {
    fn render_and_encode(&self, ticks: i64, duration_us: i64) -> Result<(), EngineError> {
        let request = scene_frame_request(
            &self.document,
            &self.scene_id,
            ticks,
            self.width,
            self.height,
        )
        .map_err(|error| EngineError::new(EngineErrorCode::ExportFailed, error))?;
        let output = build_scene_frame(&request).map_err(|error| {
            EngineError::new(
                EngineErrorCode::ExportFailed,
                format!("Rust scene frame evaluation failed: {error}"),
            )
        })?;
        let rendered = {
            let mut compositor = self.compositor.lock();
            compositor_render(&self.context, &mut compositor, &output)
                .map_err(|error| EngineError::new(EngineErrorCode::ExportFailed, error))?
        };
        let (width, height, rgba) = read_texture_rgba(&self.context, &rendered)
            .map_err(|error| EngineError::new(EngineErrorCode::ExportFailed, error))?;
        drop(rendered);
        let buffer = RgbaImage::from_raw(width, height, rgba).ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ExportFailed,
                "compositor readback size does not match its pixels",
            )
        })?;
        // `duration_us` is the authoritative bounded frame duration emitted by
        // the Rust export schedule; no host timing math is applied here.
        let duration_us = u32::try_from(duration_us.max(1)).unwrap_or(u32::MAX);
        let mut encoder_guard = self.encoder.lock();
        let encoder = encoder_guard.as_mut().ok_or_else(|| {
            EngineError::new(
                EngineErrorCode::ExportFailed,
                "GIF encoder was not initialized before the first frame",
            )
        })?;
        encoder
            .encode_frame(ImageFrame::from_parts(
                buffer,
                0,
                0,
                Delay::from_numer_denom_ms(duration_us, 1_000),
            ))
            .map_err(|error| {
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("real GIF frame encode failed: {error}"),
                )
            })?;
        self.stats.frames_encoded.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }

    fn discard_partial_output(&self) {
        // Dropping the encoder flushes the GIF trailer and closes the file.
        drop(self.encoder.lock().take());
        match std::fs::remove_file(&self.destination) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                eprintln!(
                    "warning: failed to remove partial export {}: {error}",
                    self.destination.display()
                );
            }
        }
    }
}

impl AsyncExportJobDriver for RealGifExportDriver {
    fn provider_id(&self) -> &str {
        REAL_PROVIDER_ID
    }

    fn initialize<'a>(
        &'a self,
        _document_snapshot: &'a Value,
    ) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            let file = File::create(&self.destination).map_err(|error| {
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!(
                        "failed to create export destination {}: {error}",
                        self.destination.display()
                    ),
                )
            })?;
            let mut encoder = GifEncoder::new(file);
            encoder.set_repeat(Repeat::Infinite).map_err(|error| {
                EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("failed to configure real GIF repeat mode: {error}"),
                )
            })?;
            *self.encoder.lock() = Some(encoder);
            Ok(ExportStepResult::bytes(0))
        })
    }

    fn drive<'a>(
        &'a self,
        step: ExportStep,
        _document_snapshot: &'a Value,
    ) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            // Yield so an in-flight cancel can be observed between frames.
            tokio::task::yield_now().await;
            let ExportStep::Frame {
                index,
                ticks,
                duration_us,
                ..
            } = step
            else {
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    "real GIF export provider has no native audio encoder; audio windows are unavailable",
                ));
            };
            if self.gate_first_frame && index == 0 {
                self.stats
                    .entered_first_frame
                    .store(true, Ordering::Release);
                self.gate.notified().await;
            }
            if self.stats.cancelled.load(Ordering::Acquire) {
                return Ok(ExportStepResult::bytes(0));
            }
            if self.fail_after_frames == Some(index as u64) {
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    format!("injected real encoder failure after {index} frames"),
                ));
            }
            self.render_and_encode(ticks, duration_us)?;
            Ok(ExportStepResult::bytes(0))
        })
    }

    fn finalize<'a>(&'a self, _document_snapshot: &'a Value) -> BoxedFuture<'a, ExportStepResult> {
        Box::pin(async move {
            // Dropping the encoder writes the real GIF trailer.
            drop(self.encoder.lock().take());
            let bytes = std::fs::metadata(&self.destination)
                .map_err(|error| {
                    EngineError::new(
                        EngineErrorCode::ExportFailed,
                        format!("failed to stat encoded GIF: {error}"),
                    )
                })?
                .len();
            if bytes == 0 {
                return Err(EngineError::new(
                    EngineErrorCode::ExportFailed,
                    "real GIF encoder produced an empty file",
                ));
            }
            self.stats.file_bytes.store(bytes, Ordering::Release);
            Ok(ExportStepResult::bytes(bytes))
        })
    }

    fn request_cancel(&self) {
        self.stats.cancelled.store(true, Ordering::Release);
        self.gate.notify_one();
    }

    fn drain<'a>(&'a self) -> BoxedFuture<'a, ()> {
        Box::pin(async move {
            self.stats.cancelled.store(true, Ordering::Release);
            self.stats.drained.store(true, Ordering::Release);
            self.gate.notify_one();
            self.discard_partial_output();
            Ok(())
        })
    }
}

/// Decode a real GIF with per-frame delays in milliseconds.
pub fn decode_gif_timed(path: &std::path::Path) -> Result<Vec<(u32, u32, Vec<u8>, f64)>, String> {
    let file = File::open(path).map_err(|error| format!("open GIF failed: {error}"))?;
    let decoder = GifDecoder::new(std::io::BufReader::new(file))
        .map_err(|error| format!("GIF decoder failed: {error}"))?;
    let frames = decoder
        .into_frames()
        .collect::<image::ImageResult<Vec<_>>>()
        .map_err(|error| format!("GIF frame decode failed: {error}"))?;
    let mut decoded = Vec::with_capacity(frames.len());
    for frame in frames {
        let (numerator, denominator) = frame.delay().numer_denom_ms();
        let delay_ms = numerator as f64 / denominator.max(1) as f64;
        let width = frame.buffer().width();
        let height = frame.buffer().height();
        decoded.push((width, height, frame.into_buffer().into_raw(), delay_ms));
    }
    Ok(decoded)
}
