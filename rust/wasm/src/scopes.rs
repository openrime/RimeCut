#![cfg(target_arch = "wasm32")]

//! RimeCut Adjustment panel wasm bridge.
//!
//! The GPU-first path arms a single preview render, samples that same frame
//! after preview presentation, and presents a scope-owned atlas on an independent
//! OffscreenCanvas. It shares the compositor device and never maps pixel buffers.
//! JS serializes jobs through capture and immediate `createImageBitmap`.
//!
//! Also preserves two legacy capabilities for the Worker CPU fallback:
//!
//! 1. **GPU tap** — [`ensure_scope_tap`] allocates a persistent readback
//!    buffer; [`sample_scope_frame`] re-renders a `FrameDescriptor` off-screen,
//!    downsamples the scene into the buffer, `map_async`s it, and returns
//!    RGBA bytes. Reuses the workspace `blit.wgsl` — no new pipeline.
//! 2. **CPU analyze** — [`analyze_scope`] wraps
//!    [`scopes::OximediaAnalyzer::analyze`] and returns the pre-rendered
//!    scope image bytes (RGBA) ready for `putImageData`.
//!
//! Design decisions worth flagging:
//!
//! - **Tap is reader-driven.** `sample_scope_frame` renders on demand rather
//!   than piggy-backing on the normal `renderFrame` path. Cost: one extra
//!   `render_frame_to_texture` per sample (~2-3ms at 1080p at 20 Hz sampling
//!   = ~4-6% of one core). Benefit: zero coupling with the main preview
//!   pipeline in the legacy fallback; it can be added/removed without touching
//!   `render_frame`.
//! - **JS serializes calls.** wgpu forbids `copy_texture_to_buffer` targeting
//!   an already-mapped buffer, so JS **must** await each `sampleScopeFrame`
//!   before issuing the next. The TS `scope-service` orchestrator owns this.
//! - **Format-neutral output.** Readback bytes come out in the GPU context's
//!   native texture format (BGRA8 on WebGPU, RGBA8 on WebGL). We swizzle to
//!   canonical RGBA before handing back to JS so the Worker sees a uniform
//!   layout (matches `renderIndependentFrame`).

use std::cell::RefCell;

use compositor::scope_gpu::{SCOPE_ALL, SCOPE_ATLAS_WIDTH, SCOPE_SIZE, ScopeGpuPipeline};
use compositor::{Compositor, FrameDescriptor, FrameItemDescriptor, LayerDescriptor, ScopeTap};
use gpu::wgpu;
use js_sys::{Promise, Uint8Array};
use scopes::{OximediaAnalyzer, ScopeAnalyzer, ScopeConfig, ScopeKind};
use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};
use wasm_bindgen_futures::JsFuture;

use crate::compositor::{await_gpu_readback, with_compositor_mut};
use crate::gpu::with_gpu_runtime;

// The GPU path is independent of the legacy readback tap below. All textures,
// pipelines and the presentation surface belong to the existing shared device.
struct GpuScopeRuntime {
    pipeline: ScopeGpuPipeline,
    sample: wgpu::Texture,
    canonical: wgpu::Texture,
    canonical_view: wgpu::TextureView,
    conversion: wgpu::RenderPipeline,
    conversion_bind_group: wgpu::BindGroup,
    atlas: wgpu::Texture,
    atlas_view: wgpu::TextureView,
    canvas: wgpu::web_sys::OffscreenCanvas,
    surface: wgpu::Surface<'static>,
    surface_format: wgpu::TextureFormat,
    armed: Option<(u32, String)>,
    completed: Option<Promise>,
}

thread_local! {
    static GPU_SCOPE_RUNTIME: RefCell<Option<GpuScopeRuntime>> = const { RefCell::new(None) };
}

fn scope_texture(
    context: &gpu::GpuContext,
    width: u32,
    format: wgpu::TextureFormat,
) -> wgpu::Texture {
    context.device().create_texture(&wgpu::TextureDescriptor {
        label: Some("gpu-scope-owned-texture"),
        size: wgpu::Extent3d {
            width,
            height: SCOPE_SIZE,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    })
}

impl GpuScopeRuntime {
    fn new(context: &gpu::GpuContext) -> Result<Self, JsValue> {
        let pipeline = ScopeGpuPipeline::new(context)
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        let canvas = wgpu::web_sys::OffscreenCanvas::new(SCOPE_ATLAS_WIDTH, SCOPE_SIZE)?;
        let surface = context
            .instance()
            .create_surface(wgpu::SurfaceTarget::OffscreenCanvas(canvas.clone()))
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        let surface_format = context
            .configure_surface(&surface, SCOPE_ATLAS_WIDTH, SCOPE_SIZE)
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        // The shared blit pipeline targets the context format (normally BGRA8).
        // Sampling that texture returns logical RGBA; textureLoad into RGBA8
        // canonicalizes storage without another filter or transfer function.
        let sample = scope_texture(context, SCOPE_SIZE, context.texture_format());
        let canonical = scope_texture(context, SCOPE_SIZE, wgpu::TextureFormat::Rgba8Unorm);
        let canonical_view = canonical.create_view(&Default::default());
        let atlas = scope_texture(context, SCOPE_ATLAS_WIDTH, wgpu::TextureFormat::Rgba8Unorm);
        let atlas_view = atlas.create_view(&Default::default());
        let device = context.device();
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-scope-canonicalize"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
@group(0) @binding(0) var input: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let positions = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
    return vec4(positions[i], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    return textureLoad(input, vec2<i32>(p.xy), 0);
}
"#
                .into(),
            ),
        });
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("gpu-scope-canonical-layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("gpu-scope-canonical-layout"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let conversion = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("gpu-scope-canonical-pipeline"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let conversion_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("gpu-scope-canonical-bind-group"),
            layout: &layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(
                    &sample.create_view(&Default::default()),
                ),
            }],
        });
        Ok(Self {
            pipeline,
            sample,
            canonical,
            canonical_view,
            conversion,
            conversion_bind_group,
            atlas,
            atlas_view,
            canvas,
            surface,
            surface_format,
            armed: None,
            completed: None,
        })
    }
}

/// Probe and allocate scope-owned resources on the shared device, without arming
/// a render. Empty capture ID selects the presented logical output. Bits 1/2/4
/// select Parade/Overlay/Vectorscope. Unsupported backends return false.
#[wasm_bindgen(js_name = configureGpuScopes)]
pub fn configure_gpu_scopes(kinds_mask: u32, _capture_id: String) -> Result<bool, JsValue> {
    if kinds_mask & !SCOPE_ALL != 0 {
        return Err(JsValue::from_str("configureGpuScopes: invalid kinds mask"));
    }
    if kinds_mask == 0 {
        disarm_gpu_scopes();
        return Ok(false);
    }
    with_gpu_runtime(|gpu_rt| {
        let context = &gpu_rt.context;
        let limits = context.device().limits();
        if !context.supports_surface_rendering()
            || limits.max_storage_buffers_per_shader_stage < 2
            || limits.max_storage_buffer_binding_size < 1_245_184
            || limits.max_buffer_size < 1_245_184
            || limits.max_compute_invocations_per_workgroup < 64
            || limits.max_compute_workgroup_size_x < 64
            || limits.max_compute_workgroup_size_y < 8
            || limits.max_compute_workgroups_per_dimension < 3840
            || !context
                .adapter()
                .get_downlevel_capabilities()
                .flags
                .contains(wgpu::DownlevelFlags::COMPUTE_SHADERS)
        {
            return Ok(false);
        }
        GPU_SCOPE_RUNTIME.with(|cell| {
            if cell.borrow().is_none() {
                match GpuScopeRuntime::new(context) {
                    Ok(runtime) => {
                        cell.replace(Some(runtime));
                    }
                    Err(error) => return Err(error),
                }
            }
            Ok(true)
        })
    })
}

/// Arm exactly one subsequent preview render. JS serializes jobs through the
/// immediate createImageBitmap after capture. Mask zero cancels a skipped frame.
#[wasm_bindgen(js_name = armGpuScopes)]
pub fn arm_gpu_scopes(kinds_mask: u32, capture_id: String) -> Result<bool, JsValue> {
    if !configure_gpu_scopes(kinds_mask, capture_id.clone())? {
        return Ok(false);
    }
    GPU_SCOPE_RUNTIME.with(|cell| {
        let mut borrow = cell.borrow_mut();
        let Some(runtime) = borrow.as_mut() else {
            return Ok(false);
        };
        if runtime.completed.is_some() || runtime.armed.is_some() {
            return Ok(false);
        }
        runtime.armed = Some((kinds_mask, capture_id));
        Ok(true)
    })
}

pub(crate) fn disarm_gpu_scopes() {
    GPU_SCOPE_RUNTIME.with(|cell| {
        if let Some(runtime) = cell.borrow_mut().as_mut() {
            runtime.armed = None;
            runtime.completed = None;
        }
    });
}

// Persistent taps may survive many frames. Accept only a capture pass that
// necessarily produced a texture in this render, not just an old matching ID.
fn frame_declares_scope_tap(frame: &FrameDescriptor, capture_id: &str) -> bool {
    fn layer_declares(layer: &LayerDescriptor, id: &str) -> bool {
        if layer.motion.is_some() || layer.globe.is_some() {
            return false;
        }
        layer.pre_transform_passes.iter().any(|pass| {
            if pass.op != effects::PassOp::Render {
                return false;
            }
            let Some(capture) = pass.capture_id.as_deref() else {
                return false;
            };
            let namespace = pass.namespace();
            let key = if namespace.is_empty() || namespace == "default" {
                capture.to_owned()
            } else {
                format!("{namespace}/{capture}")
            };
            key == id
        })
    }
    frame.items.iter().any(|item| match item {
        FrameItemDescriptor::Layer(layer) => layer_declares(layer, capture_id),
        FrameItemDescriptor::Transition(transition) => {
            layer_declares(&transition.layer_a, capture_id)
                || layer_declares(&transition.layer_b, capture_id)
        }
        FrameItemDescriptor::SceneEffect { .. } => false,
    })
}

/// Called only after preview present, while this frame's source still belongs
/// to the compositor. Sample, compute and surface blit are submitted before
/// returning; neither a pooled source nor a RefCell borrow crosses an await.
pub(crate) fn encode_gpu_scope_frame(
    context: &gpu::GpuContext,
    compositor: &mut Compositor,
    texture: &wgpu::Texture,
    frame: &FrameDescriptor,
) -> Result<(), JsValue> {
    GPU_SCOPE_RUNTIME.with(|cell| {
        let mut borrow = cell.borrow_mut();
        let Some(runtime) = borrow.as_mut() else {
            return Ok(());
        };
        let Some((mask, capture_id)) = runtime.armed.take() else {
            return Ok(());
        };
        runtime.completed = None;
        let source = if capture_id.is_empty() {
            texture
        } else {
            if !frame_declares_scope_tap(frame, &capture_id) {
                return Ok(());
            }
            let Some(tap) = compositor.output_tap_texture(&capture_id) else {
                return Ok(());
            };
            tap
        };
        let surface_texture = context
            .acquire_surface_texture(&runtime.surface)
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("gpu-scope-frame"),
                });
        context.encode_texture_blit_to_view(
            &mut encoder,
            source,
            &runtime.sample.create_view(&Default::default()),
            "gpu-scope-downsample",
        );
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("gpu-scope-canonicalize"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &runtime.canonical_view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&runtime.conversion);
            pass.set_bind_group(0, &runtime.conversion_bind_group, &[]);
            pass.draw(0..3, 0..1);
        }
        runtime
            .pipeline
            .encode(
                context,
                &mut encoder,
                &runtime.canonical,
                &runtime.atlas_view,
                mask,
            )
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        context.encode_texture_blit_to_surface_view(
            &mut encoder,
            &runtime.atlas,
            &surface_texture.texture.create_view(&Default::default()),
            runtime.surface_format,
            "gpu-scope-present",
        );
        context.queue().submit([encoder.finish()]);
        surface_texture.present();
        runtime.completed = Some(Promise::new(&mut |resolve, _reject| {
            context.queue().on_submitted_work_done(move || {
                let _ = resolve.call0(&JsValue::UNDEFINED);
            });
        }));
        Ok(())
    })
}

/// Consume the last successful armed render and wait for its GPU work, without
/// reading pixels. Caller must immediately createImageBitmap before another job.
#[wasm_bindgen(js_name = captureGpuScopeSurface)]
pub async fn capture_gpu_scope_surface() -> Result<Option<wgpu::web_sys::OffscreenCanvas>, JsValue>
{
    let pending = GPU_SCOPE_RUNTIME.with(|cell| {
        let mut borrow = cell.borrow_mut();
        let runtime = borrow.as_mut()?;
        // A skipped/failed preview must not leave a demand for a later frame.
        runtime.armed = None;
        Some((runtime.canvas.clone(), runtime.completed.take()?))
    });
    let Some((canvas, done)) = pending else {
        return Ok(None);
    };
    JsFuture::from(done).await?;
    // A release during the await invalidates this result, including reopen.
    let still_current = GPU_SCOPE_RUNTIME.with(|cell| {
        cell.borrow()
            .as_ref()
            .is_some_and(|runtime| js_sys::Object::is(runtime.canvas.as_ref(), canvas.as_ref()))
    });
    Ok(still_current.then_some(canvas))
}

/// Drop only scope-owned resources. The shared GPU device remains alive.
/// The host drains capture/bitmap jobs before releasing a session.
#[wasm_bindgen(js_name = releaseGpuScopes)]
pub fn release_gpu_scopes() {
    GPU_SCOPE_RUNTIME.with(|cell| {
        if let Some(runtime) = cell.borrow_mut().take() {
            let canvas = runtime.canvas.clone();
            drop(runtime);
            if let Ok(Some(context)) = canvas.get_context("webgpu") {
                if let Ok(method) =
                    js_sys::Reflect::get(&context, &JsValue::from_str("unconfigure"))
                {
                    if let Ok(method) = method.dyn_into::<js_sys::Function>() {
                        let _ = method.call0(&context);
                    }
                }
            }
        }
    });
}

struct ScopeRuntime {
    tap_width: u32,
    tap_height: u32,
    padded_bytes_per_row: u32,
    readback_buffer: wgpu::Buffer,
}

thread_local! {
    static SCOPE_RUNTIME: RefCell<Option<ScopeRuntime>> = const { RefCell::new(None) };
}

/// Idempotently install a persistent scope readback buffer at
/// `width × height` (RGBA8, padded to `COPY_BYTES_PER_ROW_ALIGNMENT`).
///
/// Re-calling with different dimensions re-allocates. Re-calling with the
/// same dimensions is a no-op.
///
/// # Errors
///
/// Fails if the GPU runtime is not initialized (`initializeGpu()` must have
/// completed successfully first).
#[wasm_bindgen(js_name = ensureScopeTap)]
pub fn ensure_scope_tap(width: u32, height: u32) -> Result<(), JsValue> {
    if width == 0 || height == 0 {
        return Err(JsValue::from_str(
            "ensureScopeTap: width and height must be > 0",
        ));
    }

    SCOPE_RUNTIME.with(|cell| {
        if let Some(existing) = cell.borrow().as_ref()
            && existing.tap_width == width
            && existing.tap_height == height
        {
            return Ok(());
        }
        with_gpu_runtime(|gpu_rt| {
            let padded = ScopeTap::padded_bytes_per_row_for(width);
            let size = ScopeTap::required_buffer_size(width, height);
            let buffer = gpu_rt
                .context
                .device()
                .create_buffer(&wgpu::BufferDescriptor {
                    label: Some("scope-tap-readback"),
                    size,
                    usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
            cell.replace(Some(ScopeRuntime {
                tap_width: width,
                tap_height: height,
                padded_bytes_per_row: padded,
                readback_buffer: buffer,
            }));
            Ok(())
        })
    })
}

/// Release the scope readback buffer.
///
/// Safe to call when no tap is installed (no-op). Callers should invoke this
/// when the Adjustment panel closes so the ~400 KiB VRAM buffer is freed.
#[wasm_bindgen(js_name = releaseScopeTap)]
pub fn release_scope_tap() {
    SCOPE_RUNTIME.with(|cell| {
        cell.borrow_mut().take();
    });
}

/// Re-render `frame_options` (a `FrameDescriptor` JS object) into an
/// off-screen texture, downsample the scene into the tap buffer, map the
/// buffer, and return the pixel bytes as a tightly-packed RGBA `Uint8Array`
/// of length `tap_width * tap_height * 4`.
///
/// The caller is expected to have installed a tap via [`ensure_scope_tap`]
/// first, and to serialize concurrent calls (only one outstanding read).
///
/// # Errors
///
/// - GPU/compositor not initialized
/// - Tap not installed
/// - `frame_options` fails to deserialize as `FrameDescriptor`
/// - GPU-side render or readback failure
#[wasm_bindgen(js_name = sampleScopeFrame)]
pub async fn sample_scope_frame(frame_options: JsValue) -> Result<Uint8Array, JsValue> {
    let frame: FrameDescriptor = serde_wasm_bindgen::from_value(frame_options)
        .map_err(|error| JsValue::from_str(&format!("Invalid frame descriptor: {error}")))?;

    // Phase 1: synchronous — render + submit + kick map_async while holding
    // gpu / compositor / scope borrows. All borrows are dropped before we
    // hit the .await below.
    let (map_promise, is_bgra, device, tap_w, tap_h, padded_bpr) = with_gpu_runtime(|gpu_rt| {
        SCOPE_RUNTIME.with(|scope_cell| {
            let scope_borrow = scope_cell.borrow();
            let Some(scope_rt) = scope_borrow.as_ref() else {
                return Err(JsValue::from_str(
                    "Scope tap not initialized. Call ensureScopeTap() first.",
                ));
            };

            let (submit_result, promise, tap_w, tap_h, padded_bpr) =
                with_compositor_mut(|compositor| {
                    let scene = compositor
                        .render_frame_to_texture(&gpu_rt.context, &frame)
                        .map_err(|e| JsValue::from_str(&e.to_string()))?;
                    let tap = ScopeTap {
                        width: scope_rt.tap_width,
                        height: scope_rt.tap_height,
                        readback_buffer: &scope_rt.readback_buffer,
                        padded_bytes_per_row: scope_rt.padded_bytes_per_row,
                    };
                    compositor
                        .sample_scene_to_buffer(&gpu_rt.context, &scene, &tap)
                        .map_err(|e| JsValue::from_str(&e.to_string()))?;
                    let slice = scope_rt.readback_buffer.slice(..);
                    let promise = Promise::new(&mut |resolve, reject| {
                        slice.map_async(wgpu::MapMode::Read, move |result| match result {
                            Ok(()) => {
                                let _ = resolve.call0(&JsValue::UNDEFINED);
                            }
                            Err(err) => {
                                let _ = reject.call1(
                                    &JsValue::UNDEFINED,
                                    &JsValue::from_str(&err.to_string()),
                                );
                            }
                        });
                    });
                    Ok((
                        (),
                        promise,
                        scope_rt.tap_width,
                        scope_rt.tap_height,
                        scope_rt.padded_bytes_per_row,
                    ))
                })?;
            let _ = submit_result;

            let _ = gpu_rt.context.device().poll(wgpu::PollType::Poll);
            Ok((
                promise,
                gpu_rt.context.texture_format() == wgpu::TextureFormat::Bgra8Unorm,
                gpu_rt.context.device().clone(),
                tap_w,
                tap_h,
                padded_bpr,
            ))
        })
    })?;

    finish_scope_readback(map_promise, is_bgra, device, tap_w, tap_h, padded_bpr).await
}

/// Downsample a compositor output tap into the installed scope readback buffer.
#[wasm_bindgen(js_name = sampleOutputTap)]
pub async fn sample_output_tap(capture_id: String) -> Result<Uint8Array, JsValue> {
    if capture_id.is_empty() {
        return Err(JsValue::from_str(
            "sampleOutputTap: capture ID must not be empty",
        ));
    }

    let (map_promise, is_bgra, device, tap_w, tap_h, padded_bpr) = with_gpu_runtime(|gpu_rt| {
        SCOPE_RUNTIME.with(|scope_cell| {
            let scope_borrow = scope_cell.borrow();
            let Some(scope_rt) = scope_borrow.as_ref() else {
                return Err(JsValue::from_str(
                    "Scope tap not initialized. Call ensureScopeTap() first.",
                ));
            };

            let promise = with_compositor_mut(|compositor| {
                let scene = compositor
                    .output_tap_texture(&capture_id)
                    .cloned()
                    .ok_or_else(|| {
                        JsValue::from_str(&format!(
                            "Compositor output tap '{capture_id}' is unavailable"
                        ))
                    })?;
                let tap = ScopeTap {
                    width: scope_rt.tap_width,
                    height: scope_rt.tap_height,
                    readback_buffer: &scope_rt.readback_buffer,
                    padded_bytes_per_row: scope_rt.padded_bytes_per_row,
                };
                compositor
                    .sample_scene_to_buffer(&gpu_rt.context, &scene, &tap)
                    .map_err(|error| JsValue::from_str(&error.to_string()))?;
                let slice = scope_rt.readback_buffer.slice(..);
                Ok(Promise::new(&mut |resolve, reject| {
                    slice.map_async(wgpu::MapMode::Read, move |result| match result {
                        Ok(()) => {
                            let _ = resolve.call0(&JsValue::UNDEFINED);
                        }
                        Err(error) => {
                            let _ = reject
                                .call1(&JsValue::UNDEFINED, &JsValue::from_str(&error.to_string()));
                        }
                    });
                }))
            })?;

            let _ = gpu_rt.context.device().poll(wgpu::PollType::Poll);
            Ok((
                promise,
                gpu_rt.context.texture_format() == wgpu::TextureFormat::Bgra8Unorm,
                gpu_rt.context.device().clone(),
                scope_rt.tap_width,
                scope_rt.tap_height,
                scope_rt.padded_bytes_per_row,
            ))
        })
    })?;

    finish_scope_readback(map_promise, is_bgra, device, tap_w, tap_h, padded_bpr).await
}

async fn finish_scope_readback(
    map_promise: Promise,
    is_bgra: bool,
    device: wgpu::Device,
    tap_w: u32,
    tap_h: u32,
    padded_bpr: u32,
) -> Result<Uint8Array, JsValue> {
    await_gpu_readback(device, map_promise).await?;

    let unpadded_bpr = tap_w
        .checked_mul(4)
        .ok_or_else(|| JsValue::from_str("Scope tap row size overflow"))?;
    SCOPE_RUNTIME.with(|scope_cell| -> Result<Uint8Array, JsValue> {
        let borrow = scope_cell.borrow();
        let Some(scope_rt) = borrow.as_ref() else {
            return Err(JsValue::from_str(
                "Scope tap was released while sample was in flight",
            ));
        };
        let mapped = scope_rt.readback_buffer.slice(..).get_mapped_range();
        let mut rgba = Vec::with_capacity((unpadded_bpr * tap_h) as usize);
        for row in mapped.chunks_exact(padded_bpr as usize) {
            rgba.extend_from_slice(&row[..unpadded_bpr as usize]);
        }
        drop(mapped);
        scope_rt.readback_buffer.unmap();
        if is_bgra {
            for pixel in rgba.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
        }
        Ok(Uint8Array::from(rgba.as_slice()))
    })
}

/// Analyze an RGBA frame in-process (CPU) and return the pre-rendered scope
/// image as tightly-packed RGBA bytes of length `scope_width * scope_height * 4`.
///
/// This is designed to run inside a Web Worker so the main thread stays
/// under budget. `rgba` is transferred (not copied) via
/// `postMessage(..., [rgba.buffer])`.
///
/// `kind` accepts:
/// - `"rgb-parade"` → [`ScopeKind::WaveformRgbParade`]
/// - `"vectorscope"` → [`ScopeKind::Vectorscope`]
///
/// # Errors
///
/// - Unknown `kind` string
/// - `rgba.len() < width * height * 4`
/// - Underlying oximedia analysis failure
#[wasm_bindgen(js_name = analyzeScope)]
pub fn analyze_scope(
    rgba: &[u8],
    width: u32,
    height: u32,
    kind: &str,
    scope_width: u32,
    scope_height: u32,
) -> Result<Uint8Array, JsValue> {
    let kind = parse_scope_kind(kind)?;
    let analyzer = OximediaAnalyzer::new(ScopeConfig {
        width: scope_width,
        height: scope_height,
        show_graticule: true,
        show_labels: true,
    });
    let frame = analyzer
        .analyze(rgba, width, height, kind)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    Ok(Uint8Array::from(frame.data.as_slice()))
}

fn parse_scope_kind(name: &str) -> Result<ScopeKind, JsValue> {
    match name {
        "rgb-parade" => Ok(ScopeKind::WaveformRgbParade),
        "rgb-overlay" => Ok(ScopeKind::WaveformRgbOverlay),
        "vectorscope" => Ok(ScopeKind::Vectorscope),
        other => Err(JsValue::from_str(&format!(
            "Unknown scope kind '{other}'. Expected one of: rgb-parade, rgb-overlay, vectorscope",
        ))),
    }
}
