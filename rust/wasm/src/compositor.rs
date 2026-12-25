#![cfg(target_arch = "wasm32")]

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use compositor::{Compositor, FrameDescriptor};
use gpu::wgpu;
use js_sys::{Object, Promise, Reflect, Uint8Array};
use serde::Deserialize;
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};
use wasm_bindgen_futures::JsFuture;

use crate::gpu::{
    import_canvas_texture, import_video_frame_texture, read_offscreen_canvas_property,
    read_serde_property, read_u32_property, read_video_frame_property, with_gpu_runtime,
    with_gpu_runtime_mut, write_canvas_to_texture, write_video_frame_to_texture,
};
use crate::perf;

use ::compositor::output_camera::{
    OutputCamera, PanoramaAdapter, PanoramaPose, mat3_mul, mat3_transpose, mat3_vec,
    pose_to_matrix, validate_pose, validate_view_adapter,
};

fn avm_adapter(value: Option<JsValue>) -> Option<PanoramaAdapter> {
    let value = value.unwrap_or(JsValue::UNDEFINED);
    if value.is_null() || value.is_undefined() {
        return Some(PanoramaAdapter {
            pan_direction: 1.0,
            pre_view: None,
        });
    }
    serde_wasm_bindgen::from_value(value).ok()
}

fn avm_view_matrices(
    pose: PanoramaPose,
    adapter: &PanoramaAdapter,
) -> Option<([f64; 9], [f64; 9])> {
    validate_pose(pose).ok()?;
    let pre = validate_view_adapter(adapter).ok()?;
    let view = mat3_mul(&pose_to_matrix(pose, adapter.pan_direction), &pre);
    let tracking = mat3_mul(
        &pose_to_matrix(
            PanoramaPose {
                pan: 0.0,
                tilt: 0.0,
                roll: 0.0,
            },
            adapter.pan_direction,
        ),
        &pre,
    );
    Some((view, tracking))
}

#[wasm_bindgen(js_name = outputCameraDirection)]
pub fn output_camera_direction(
    erp: bool,
    fov: f64,
    distortion: f64,
    aspect: f64,
    u: f64,
    v: f64,
    avm: bool,
    avm_distance: Option<f64>,
    pan: Option<f64>,
    tilt: Option<f64>,
    roll: Option<f64>,
    adapter: Option<JsValue>,
) -> Option<Vec<f64>> {
    let camera = ::compositor::output_camera::OutputCamera {
        erp,
        avm,
        avm_distance: avm_distance.unwrap_or(4.0),
        fov,
        distortion,
        aspect,
    };
    if !avm {
        return camera.direction(u, v).map(|value| value.to_vec());
    }
    let adapter = avm_adapter(adapter)?;
    let (view, tracking) = avm_view_matrices(
        PanoramaPose {
            pan: pan.unwrap_or(0.0),
            tilt: tilt.unwrap_or(30.0),
            roll: roll.unwrap_or(0.0),
        },
        &adapter,
    )?;
    let source = camera.direction_with_view(u, v, &view, adapter.pan_direction)?;
    Some(mat3_vec(&mat3_transpose(&tracking), source).to_vec())
}

#[wasm_bindgen(js_name = outputCameraPoint)]
pub fn output_camera_point(
    erp: bool,
    fov: f64,
    distortion: f64,
    aspect: f64,
    x: f64,
    y: f64,
    z: f64,
    avm: bool,
    avm_distance: Option<f64>,
    pan: Option<f64>,
    tilt: Option<f64>,
    roll: Option<f64>,
    adapter: Option<JsValue>,
) -> Option<Vec<f64>> {
    let camera = ::compositor::output_camera::OutputCamera {
        erp,
        avm,
        avm_distance: avm_distance.unwrap_or(4.0),
        fov,
        distortion,
        aspect,
    };
    if !avm {
        return camera.point([x, y, z]).map(|value| value.to_vec());
    }
    let adapter = avm_adapter(adapter)?;
    let (view, tracking) = avm_view_matrices(
        PanoramaPose {
            pan: pan.unwrap_or(0.0),
            tilt: tilt.unwrap_or(30.0),
            roll: roll.unwrap_or(0.0),
        },
        &adapter,
    )?;
    camera
        .point_with_view(mat3_vec(&tracking, [x, y, z]), &view, adapter.pan_direction)
        .map(|value| value.to_vec())
}

/// Canonical forced-ERP source direction to canonical virtual-eye direction.
/// Unlike outputCameraPoint this does not clip to the current view frustum.
#[wasm_bindgen(js_name = avmTrackingViewDirection)]
pub fn avm_tracking_view_direction(
    x: f64,
    y: f64,
    z: f64,
    avm_distance: Option<f64>,
    adapter: Option<JsValue>,
) -> Option<Vec<f64>> {
    let adapter = avm_adapter(adapter)?;
    let pre = validate_view_adapter(&adapter).ok()?;
    let tracking = mat3_mul(
        &pose_to_matrix(
            PanoramaPose {
                pan: 0.0,
                tilt: 0.0,
                roll: 0.0,
            },
            adapter.pan_direction,
        ),
        &pre,
    );
    let camera = OutputCamera {
        erp: false,
        avm: true,
        avm_distance: avm_distance.unwrap_or(4.0),
        fov: 100.0,
        distortion: 0.0,
        aspect: 1.0,
    };
    let world_ray =
        camera.avm_view_direction(mat3_vec(&tracking, [x, y, z]), adapter.pan_direction)?;
    Some(mat3_vec(&mat3_transpose(&tracking), world_ray).to_vec())
}

/// Measured horizontal, vertical and diagonal coverage from the shared camera.
#[wasm_bindgen(js_name = outputCameraCoverage)]
pub fn output_camera_coverage(camera: JsValue) -> Result<Vec<f64>, JsValue> {
    let camera: OutputCamera = serde_wasm_bindgen::from_value(camera)
        .map_err(|error| JsValue::from_str(&format!("Invalid output camera: {error}")))?;
    camera
        .coverage()
        .map(|value| value.to_vec())
        .map_err(JsValue::from_str)
}

#[wasm_bindgen(js_name = sphereCameraMetrics)]
pub fn sphere_camera_metrics(fov: f64, distortion: f64, aspect: f64) -> Result<Vec<f64>, JsValue> {
    ::compositor::output_camera::sphere_camera_metrics(fov, distortion, aspect)
        .map(|v| v.to_vec())
        .map_err(JsValue::from_str)
}

#[wasm_bindgen(js_name = clampSphereCamera)]
pub fn clamp_sphere_camera(fov: f64, distortion: f64) -> Result<Vec<f64>, JsValue> {
    ::compositor::output_camera::clamp_sphere_horizontal(fov, distortion)
        .map(|v| v.to_vec())
        .map_err(JsValue::from_str)
}

/// Empty result means this calibration must retain its original seam.
#[wasm_bindgen(js_name = panoramaOpticalSeamNormal)]
pub fn panorama_optical_seam_normal(packed: &[f64]) -> Vec<f64> {
    ::compositor::panorama_seam::optical_seam_normal(packed)
        .map(|normal| normal.to_vec())
        .unwrap_or_default()
}

#[wasm_bindgen(js_name = zoomSphereCamera)]
pub fn zoom_sphere_camera(
    fov: f64,
    distortion: f64,
    aspect: f64,
    delta: f64,
    anchor_fov: Option<f64>,
    anchor_distortion: Option<f64>,
) -> Result<Vec<f64>, JsValue> {
    let anchor = anchor_fov.zip(anchor_distortion).map(|(h, e)| [h, e]);
    ::compositor::output_camera::zoom_sphere_horizontal(fov, distortion, aspect, delta, anchor)
        .map(|v| v.to_vec())
        .map_err(JsValue::from_str)
}

#[wasm_bindgen(js_name = outputViewDirection)]
pub fn output_view_direction(options: JsValue) -> Result<Vec<f64>, JsValue> {
    let input = serde_wasm_bindgen::from_value(options).map_err(|error| {
        JsValue::from_str(&format!("Invalid panorama direction input: {error}"))
    })?;
    ::compositor::output_camera::output_view_direction(&input)
        .map(|direction| direction.to_vec())
        .map_err(JsValue::from_str)
}

#[derive(Deserialize)]
struct WasmPanoramaDragDelta {
    from: [f64; 2],
    to: [f64; 2],
}

#[derive(Deserialize)]
struct WasmPanoramaDragOptions {
    camera: ::compositor::output_camera::OutputCamera,
    pose: ::compositor::output_camera::PanoramaPose,
    adapter: ::compositor::output_camera::PanoramaAdapter,
    delta: WasmPanoramaDragDelta,
}

#[wasm_bindgen(js_name = panoramaDragPose)]
pub fn panorama_drag_pose(options: JsValue) -> Result<JsValue, JsValue> {
    let options: WasmPanoramaDragOptions = serde_wasm_bindgen::from_value(options)
        .map_err(|error| JsValue::from_str(&format!("Invalid panorama drag input: {error}")))?;
    let result = ::compositor::output_camera::panorama_drag_pose(
        options.camera,
        options.pose,
        &options.adapter,
        options.delta.from,
        options.delta.to,
    )
    .map_err(JsValue::from_str)?;
    serde_wasm_bindgen::to_value(&result).map_err(|error| {
        JsValue::from_str(&format!(
            "Could not serialize panorama drag result: {error}"
        ))
    })
}

#[derive(Deserialize)]
struct WasmPanoramaAlignOptions {
    target: ::compositor::output_camera::PanoramaPose,
    reference: ::compositor::output_camera::PanoramaPose,
    adapter: ::compositor::output_camera::PanoramaAdapter,
}

#[wasm_bindgen(js_name = panoramaAlignPose)]
pub fn panorama_align_pose(options: JsValue) -> Result<JsValue, JsValue> {
    let options: WasmPanoramaAlignOptions =
        serde_wasm_bindgen::from_value(options).map_err(|error| {
            JsValue::from_str(&format!("Invalid panorama alignment input: {error}"))
        })?;
    let result = ::compositor::output_camera::panorama_align_pose(
        options.target,
        options.reference,
        &options.adapter,
    )
    .map_err(JsValue::from_str)?;
    serde_wasm_bindgen::to_value(&result).map_err(|error| {
        JsValue::from_str(&format!("Could not serialize panorama alignment: {error}"))
    })
}

#[derive(Clone)]
enum SurfaceCanvas {
    Html(web_sys::HtmlCanvasElement),
    Offscreen(wgpu::web_sys::OffscreenCanvas),
}

impl SurfaceCanvas {
    fn width(&self) -> u32 {
        match self {
            Self::Html(canvas) => canvas.width(),
            Self::Offscreen(canvas) => canvas.width(),
        }
    }

    fn height(&self) -> u32 {
        match self {
            Self::Html(canvas) => canvas.height(),
            Self::Offscreen(canvas) => canvas.height(),
        }
    }

    fn set_width(&self, width: u32) {
        match self {
            Self::Html(canvas) => canvas.set_width(width),
            Self::Offscreen(canvas) => canvas.set_width(width),
        }
    }

    fn set_height(&self, height: u32) {
        match self {
            Self::Html(canvas) => canvas.set_height(height),
            Self::Offscreen(canvas) => canvas.set_height(height),
        }
    }

    fn is_connected(&self) -> bool {
        matches!(self, Self::Html(canvas) if canvas.is_connected())
    }

    fn as_js_value(&self) -> JsValue {
        match self {
            Self::Html(canvas) => canvas.clone().into(),
            Self::Offscreen(canvas) => canvas.clone().into(),
        }
    }

    fn get_context(&self, context_id: &str) -> Result<Option<js_sys::Object>, JsValue> {
        match self {
            Self::Html(canvas) => canvas.get_context(context_id),
            Self::Offscreen(canvas) => canvas.get_context(context_id),
        }
    }
}
thread_local! {
    static PENDING_FRAME_BACKEND_REDRAW: std::cell::Cell<bool> = std::cell::Cell::new(false);
}

struct CompositorRuntime {
    readback_owner: Rc<()>,
    canvas: SurfaceCanvas,
    compositor: Compositor,
    surface: wgpu::Surface<'static>,
    surface_size: (u32, u32),
    surface_format: wgpu::TextureFormat,
    export_cache: Option<ExportCache>,
    independent_surfaces: HashMap<String, IndependentSurfaceCache>,
}

struct ExportCache {
    canvas: wgpu::web_sys::OffscreenCanvas,
    surface: wgpu::Surface<'static>,
    surface_format: wgpu::TextureFormat,
    size: (u32, u32),
    frame_texture: Option<wgpu::Texture>,
    frame_leased: bool,
}

struct IndependentSurfaceCache {
    canvas: wgpu::web_sys::OffscreenCanvas,
    surface: wgpu::Surface<'static>,
    surface_format: wgpu::TextureFormat,
    size: (u32, u32),
    transparent: bool,
    frame_texture: wgpu::Texture,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndependentFrameSurfaceOptions {
    frame: FrameDescriptor,
    surface_id: String,
}

thread_local! {
    static COMPOSITOR_RUNTIME: RefCell<Option<CompositorRuntime>> = const { RefCell::new(None) };
    /// The surface element survives [`release_compositor`] so the host can
    /// re-initialize the session onto the same canvas it already mounted
    /// (Rust owns canvas creation for the HTML surface path).
    static RETAINED_COMPOSITOR_CANVAS: RefCell<Option<SurfaceCanvas>> = const { RefCell::new(None) };
}

/// Unconfigure a WebGPU canvas context so its swapchain textures are freed
/// even though the canvas element itself stays alive (the host keeps it
/// mounted across a session release).
fn unconfigure_canvas_context(context: Result<Option<js_sys::Object>, JsValue>) {
    let Ok(Some(context)) = context else {
        return;
    };
    let context: JsValue = context.into();
    let Some(unconfigure) = js_sys::Reflect::get(&context, &JsValue::from_str("unconfigure"))
        .ok()
        .and_then(|value| value.dyn_into::<js_sys::Function>().ok())
    else {
        return;
    };
    let _ = unconfigure.call0(&context);
}

/// Release every GPU resource owned by the compositor session.
///
/// Not a permanent dispose: the GPU device lives in [`crate::gpu`] and stays
/// alive, and the canvas is retained so `initCompositor`/`initCompositorOffscreen`
/// rebuild the session on the same surface. Dropping the runtime frees stored
/// textures, texture/output pools, named program textures and buffers, readback
/// staging, output taps, the globe cache, and the export/independent surfaces;
/// the retained canvas is unconfigured so its swapchain textures go too.
///
/// Callers must first drain asynchronous work (frame presentation, program
/// passes, readbacks) that holds borrows or awaits GPU mapping: this only
/// releases resources that are not in flight. Repeated calls, including calls
/// before the first initialization, are no-ops.
#[wasm_bindgen(js_name = releaseCompositor)]
pub fn release_compositor() -> Result<(), JsValue> {
    COMPOSITOR_RUNTIME.with(|runtime| {
        let mut borrow = runtime.try_borrow_mut().map_err(|_| {
            JsValue::from_str("Compositor is busy while releasing session resources")
        })?;
        crate::scopes::release_gpu_scopes();
        let Some(released) = borrow.take() else {
            return Ok(());
        };
        let canvas = released.canvas.clone();
        let export_canvases: Vec<wgpu::web_sys::OffscreenCanvas> = released
            .export_cache
            .iter()
            .map(|cache| cache.canvas.clone())
            .collect();
        let independent_canvases: Vec<wgpu::web_sys::OffscreenCanvas> = released
            .independent_surfaces
            .values()
            .map(|cache| cache.canvas.clone())
            .collect();
        // Drop the surfaces and their configured swapchains first, then
        // unconfigure every canvas context that outlives the runtime.
        drop(released);
        let _ = with_gpu_runtime(|runtime| {
            runtime.video_upload.borrow_mut().release_staging();
            Ok(())
        });
        for offscreen in &export_canvases {
            unconfigure_canvas_context(offscreen.get_context("webgpu"));
        }
        for offscreen in &independent_canvases {
            unconfigure_canvas_context(offscreen.get_context("webgpu"));
        }
        unconfigure_canvas_context(canvas.get_context("webgpu"));
        RETAINED_COMPOSITOR_CANVAS.with(|retained| {
            *retained.borrow_mut() = Some(canvas);
        });
        Ok(())
    })
}

fn defer_compositor_operation(operation: impl FnOnce() -> Result<(), JsValue> + 'static) {
    let callback = Closure::once(move || {
        if let Err(error) = operation() {
            web_sys::console::error_2(
                &JsValue::from_str("Deferred compositor operation failed"),
                &error,
            );
        }
    });
    if let Some(window) = web_sys::window() {
        if window
            .set_timeout_with_callback_and_timeout_and_arguments_0(
                callback.as_ref().unchecked_ref(),
                0,
            )
            .is_ok()
        {
            callback.forget();
        }
        return;
    }
    let global = js_sys::global();
    if let Ok(worker) = global.dyn_into::<web_sys::WorkerGlobalScope>() {
        if worker
            .set_timeout_with_callback_and_timeout_and_arguments_0(
                callback.as_ref().unchecked_ref(),
                0,
            )
            .is_ok()
        {
            callback.forget();
        }
        return;
    }
    web_sys::console::error_1(&JsValue::from_str(
        "Cannot defer compositor operation without Window or WorkerGlobalScope",
    ));
}

/// Access `&mut Compositor` from the wasm-side compositor runtime.
///
/// Mirrors [`crate::gpu::with_gpu_runtime_mut`] and returns a well-formed
/// error if `initCompositor` has not been called yet. Used by sibling
/// modules (see `crate::scopes`) that need to drive the shared compositor
/// without duplicating its thread-local plumbing.
pub(crate) fn with_compositor_mut<T>(
    action: impl FnOnce(&mut Compositor) -> Result<T, JsValue>,
) -> Result<T, JsValue> {
    COMPOSITOR_RUNTIME.with(|runtime| {
        let mut borrow = runtime.borrow_mut();
        let Some(rt) = borrow.as_mut() else {
            return Err(JsValue::from_str(
                "Compositor is not initialized. Call initCompositor() first.",
            ));
        };
        action(&mut rt.compositor)
    })
}

#[wasm_bindgen(js_name = initCompositor)]
pub fn init_compositor(width: u32, height: u32) -> Result<(), JsValue> {
    with_gpu_runtime(|gpu_runtime| {
        // A session released by `releaseCompositor` keeps its canvas so the
        // host does not have to re-mount the surface into the document.
        if let Some(canvas) =
            RETAINED_COMPOSITOR_CANVAS.with(|canvas| canvas.borrow().as_ref().cloned())
        {
            let result = init_compositor_runtime(gpu_runtime, canvas, width, height);
            if result.is_ok() {
                RETAINED_COMPOSITOR_CANVAS.with(|canvas| {
                    *canvas.borrow_mut() = None;
                });
            }
            return result;
        }
        let canvas = if let Some(gl_canvas) = gpu_runtime.context.gl_canvas() {
            SurfaceCanvas::Html(gl_canvas.clone())
        } else {
            let document = web_sys::window()
                .and_then(|window| window.document())
                .ok_or_else(|| JsValue::from_str("Document is not available"))?;
            SurfaceCanvas::Html(
                document
                    .create_element("canvas")?
                    .dyn_into::<web_sys::HtmlCanvasElement>()
                    .map_err(|_| JsValue::from_str("Failed to create compositor canvas"))?,
            )
        };
        init_compositor_runtime(gpu_runtime, canvas, width, height)
    })
}

#[wasm_bindgen(js_name = initCompositorOffscreen)]
pub fn init_compositor_offscreen(
    canvas: wgpu::web_sys::OffscreenCanvas,
    width: u32,
    height: u32,
) -> Result<(), JsValue> {
    with_gpu_runtime(|gpu_runtime| {
        let result =
            init_compositor_runtime(gpu_runtime, SurfaceCanvas::Offscreen(canvas), width, height);
        if result.is_ok() {
            // The caller supplied its own canvas; a retained one is stale.
            RETAINED_COMPOSITOR_CANVAS.with(|canvas| {
                *canvas.borrow_mut() = None;
            });
        }
        result
    })
}

fn init_compositor_runtime(
    gpu_runtime: &crate::gpu::GpuRuntime,
    canvas: SurfaceCanvas,
    width: u32,
    height: u32,
) -> Result<(), JsValue> {
    canvas.set_width(width);
    canvas.set_height(height);
    let compositor = Compositor::new(&gpu_runtime.context);
    let surface = match &canvas {
        SurfaceCanvas::Html(canvas) => gpu_runtime
            .context
            .instance()
            .create_surface(wgpu::SurfaceTarget::Canvas(canvas.clone())),
        SurfaceCanvas::Offscreen(canvas) => gpu_runtime
            .context
            .instance()
            .create_surface(wgpu::SurfaceTarget::OffscreenCanvas(canvas.clone())),
    }
    .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let surface_format = gpu_runtime
        .context
        .configure_surface(&surface, width, height)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    COMPOSITOR_RUNTIME.with(|runtime| {
        runtime.replace(Some(CompositorRuntime {
            readback_owner: Rc::new(()),
            canvas,
            compositor,
            surface,
            surface_size: (width, height),
            surface_format,
            export_cache: None,
            independent_surfaces: HashMap::new(),
        }));
    });
    Ok(())
}

#[wasm_bindgen(js_name = resizeCompositor)]
pub fn resize_compositor(width: u32, height: u32) -> Result<(), JsValue> {
    with_gpu_runtime(|gpu_runtime| {
        let canvas = COMPOSITOR_RUNTIME.with(|runtime| {
            let borrow = runtime.try_borrow().map_err(|_| {
                JsValue::from_str("Compositor is busy while resolving the resize canvas")
            })?;
            let runtime = borrow.as_ref().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;
            Ok::<SurfaceCanvas, JsValue>(runtime.canvas.clone())
        })?;
        if canvas.width() != width {
            canvas.set_width(width);
        }
        if canvas.height() != height {
            canvas.set_height(height);
        }

        COMPOSITOR_RUNTIME.with(|runtime| {
            let Ok(mut borrow) = runtime.try_borrow_mut() else {
                defer_compositor_operation(move || resize_compositor(width, height));
                return Ok(());
            };
            let Some(runtime) = borrow.as_mut() else {
                return Err(JsValue::from_str(
                    "Compositor is not initialized. Call initCompositor() first.",
                ));
            };
            if runtime.surface_size != (width, height) {
                let fmt = gpu_runtime
                    .context
                    .configure_surface(&runtime.surface, width, height)
                    .map_err(|error| JsValue::from_str(&error.to_string()))?;
                runtime.surface_size = (width, height);
                runtime.surface_format = fmt;
            }
            Ok(())
        })
    })
}

#[wasm_bindgen(js_name = getCompositorCanvas)]
pub fn get_compositor_canvas() -> Result<JsValue, JsValue> {
    COMPOSITOR_RUNTIME.with(|runtime| {
        let borrow = runtime.borrow();
        let runtime = borrow.as_ref().ok_or_else(|| {
            JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
        })?;
        Ok(runtime.canvas.as_js_value())
    })
}

#[wasm_bindgen(js_name = uploadTexture)]
pub fn upload_texture(options: JsValue) -> Result<(), JsValue> {
    let UploadTextureOptions {
        id,
        source,
        width,
        height,
    } = parse_upload_texture_options(options)?;

    upload_texture_inner(id, source, width, height)
}

fn upload_texture_inner(
    id: String,
    source: wgpu::web_sys::OffscreenCanvas,
    width: u32,
    height: u32,
) -> Result<(), JsValue> {
    with_gpu_runtime(|gpu_runtime| {
        let existing = COMPOSITOR_RUNTIME.with(|runtime| {
            let borrow = runtime.try_borrow().map_err(|_| {
                JsValue::from_str("Compositor is busy while resolving an upload texture")
            })?;
            let runtime = borrow.as_ref().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;
            Ok::<Option<wgpu::Texture>, JsValue>(
                runtime
                    .compositor
                    .reuse_texture(&id, width, height)
                    .cloned(),
            )
        })?;

        if let Some(existing) = existing {
            write_canvas_to_texture(&gpu_runtime.context, &source, &existing, width, height);
            return Ok(());
        }

        let texture = import_canvas_texture(
            &gpu_runtime.context,
            &source,
            width,
            height,
            "compositor-upload-texture",
        );
        COMPOSITOR_RUNTIME.with(|runtime| {
            let mut borrow = runtime.try_borrow_mut().map_err(|_| {
                JsValue::from_str("Compositor became busy while committing an upload texture")
            })?;
            let runtime = borrow.as_mut().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;
            runtime
                .compositor
                .upsert_texture(id, texture, width, height);
            Ok(())
        })
    })
}
#[wasm_bindgen(js_name = uploadLut3dTexture)]
pub fn upload_lut3d_texture(options: JsValue) -> Result<(), JsValue> {
    let object: Object = options
        .dyn_into()
        .map_err(|_| JsValue::from_str("uploadLut3dTexture expects an options object"))?;
    let id: String = read_serde_property(&object, "id")?;
    let data: Uint8Array = Reflect::get(&object, &JsValue::from_str("data"))?
        .dyn_into()
        .map_err(|_| JsValue::from_str("uploadLut3dTexture data must be a Uint8Array"))?;
    let data = data.to_vec();

    with_gpu_runtime_mut(|gpu_runtime| {
        gpu_runtime
            .effects
            .register_lut3d_asset(&gpu_runtime.context, &id, &data)
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        let result = with_compositor_mut(|compositor| {
            compositor
                .register_lut3d_asset(&gpu_runtime.context, &id, &data)
                .map_err(|error| JsValue::from_str(&error.to_string()))
        });
        if result.is_err() {
            gpu_runtime.effects.release_lut3d_asset(&id);
        }
        result
    })
}

#[wasm_bindgen(js_name = uploadVideoFrameTexture)]
pub fn upload_video_frame_texture(options: JsValue) -> Result<(), JsValue> {
    upload_video_frame_texture_inner(parse_upload_video_frame_options(options)?)
}

fn upload_video_frame_texture_inner(options: UploadVideoFrameOptions) -> Result<(), JsValue> {
    let UploadVideoFrameOptions {
        id,
        source,
        width,
        height,
        restore_source_gamma22,
    } = options;
    with_gpu_runtime(|gpu_runtime| {
        let existing = COMPOSITOR_RUNTIME.with(|runtime| {
            let borrow = runtime.try_borrow().map_err(|_| {
                JsValue::from_str("Compositor is busy while resolving a video texture")
            })?;
            let runtime = borrow.as_ref().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;
            Ok::<Option<wgpu::Texture>, JsValue>(
                runtime
                    .compositor
                    .reuse_texture(&id, width, height)
                    .cloned(),
            )
        })?;

        let context = &gpu_runtime.context;
        let correct = restore_source_gamma22 && context.supports_surface_rendering();
        let write = |texture: &wgpu::Texture| {
            if correct {
                gpu_runtime
                    .video_upload
                    .borrow_mut()
                    .write(context, &source, texture, width, height)
            } else {
                write_video_frame_to_texture(context, &source, texture, width, height)
            }
        };
        if let Some(existing) = existing {
            write(&existing)?;
            return Ok(());
        }

        const LABEL: &str = "compositor-upload-video-frame-texture";
        let texture = if correct {
            let texture = context.create_render_texture(width, height, LABEL);
            write(&texture)?;
            texture
        } else {
            import_video_frame_texture(context, &source, width, height, LABEL)?
        };
        COMPOSITOR_RUNTIME.with(|runtime| {
            let mut borrow = runtime.try_borrow_mut().map_err(|_| {
                JsValue::from_str("Compositor became busy while committing a video texture")
            })?;
            let runtime = borrow.as_mut().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;
            runtime
                .compositor
                .upsert_texture(id, texture, width, height);
            Ok(())
        })
    })
}

#[wasm_bindgen(js_name = releaseTexture)]
pub fn release_texture(id: String) -> Result<(), JsValue> {
    COMPOSITOR_RUNTIME.with(|runtime| {
        let Ok(mut borrow) = runtime.try_borrow_mut() else {
            defer_compositor_operation(move || release_texture(id));
            return Ok(());
        };
        let Some(runtime) = borrow.as_mut() else {
            return Err(JsValue::from_str(
                "Compositor is not initialized. Call initCompositor() first.",
            ));
        };
        runtime.compositor.release_texture(&id);
        Ok(())
    })
}

#[wasm_bindgen(js_name = promoteVideoFrameTexture)]
pub fn promote_video_frame_texture(
    prepared_id: String,
    render_id: String,
) -> Result<bool, JsValue> {
    if prepared_id == render_id {
        return Ok(false);
    }
    with_compositor_mut(|compositor| Ok(compositor.promote_texture(&prepared_id, render_id)))
}

#[wasm_bindgen(js_name = releaseLut3dTexture)]
pub fn release_lut3d_texture(id: String) -> Result<(), JsValue> {
    with_gpu_runtime_mut(|gpu_runtime| {
        gpu_runtime.effects.release_lut3d_asset(&id);
        with_compositor_mut(|compositor| {
            compositor.release_texture(&id);
            Ok(())
        })
    })
}

#[wasm_bindgen(js_name = registerPluginShader)]
pub fn register_plugin_shader(signature: JsValue) -> Result<(), JsValue> {
    let parsed: effects::ShaderSignature = serde_wasm_bindgen::from_value(signature.clone())
        .map_err(|error| JsValue::from_str(&format!("Invalid shader registration: {error}")))?;
    let deferred = signature.clone();
    with_gpu_runtime(|gpu_runtime| {
        COMPOSITOR_RUNTIME.with(|runtime| {
            let Ok(mut borrow) = runtime.try_borrow_mut() else {
                defer_compositor_operation(move || register_plugin_shader(deferred));
                return Ok(());
            };
            let Some(runtime) = borrow.as_mut() else {
                return Err(JsValue::from_str(
                    "Compositor is not initialized. Call initCompositor() first.",
                ));
            };
            runtime
                .compositor
                .register_plugin_shader_program(&gpu_runtime.context, &parsed)
                .map_err(|error| JsValue::from_str(&error.to_string()))?;
            Ok(())
        })
    })
}

#[wasm_bindgen(js_name = renderFrame)]
pub fn render_frame(options: JsValue) -> Result<(), JsValue> {
    perf::reset();

    let t_deserialize = perf::now_ms();
    let frame: FrameDescriptor = serde_wasm_bindgen::from_value(options)
        .map_err(|error| JsValue::from_str(&format!("Invalid frame descriptor: {error}")))?;
    perf::record("wasm.deserialize", perf::now_ms() - t_deserialize);

    render_frame_inner(frame)
}

fn render_frame_inner(frame: FrameDescriptor) -> Result<(), JsValue> {
    with_gpu_runtime(|gpu_runtime| {
        let (canvas, surface_size) = COMPOSITOR_RUNTIME.with(|runtime| {
            let borrow = runtime.try_borrow().map_err(|_| {
                JsValue::from_str("Compositor is busy while resolving the render canvas")
            })?;
            let runtime = borrow.as_ref().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;
            Ok::<(SurfaceCanvas, (u32, u32)), JsValue>((
                runtime.canvas.clone(),
                runtime.surface_size,
            ))
        })?;

        // Updating the canvas can synchronously invoke ResizeObserver on
        // WebKitGTK. Do it outside the runtime borrow so the reentrant resize
        // handler can update the shared surface state safely.
        if surface_size != (frame.width, frame.height) {
            if canvas.width() != frame.width {
                canvas.set_width(frame.width);
            }
            if canvas.height() != frame.height {
                canvas.set_height(frame.height);
            }
        }

        COMPOSITOR_RUNTIME.with(|runtime| {
            let Ok(mut borrow) = runtime.try_borrow_mut() else {
                defer_compositor_operation(move || render_frame_inner(frame));
                return Ok(());
            };
            let Some(runtime) = borrow.as_mut() else {
                return Err(JsValue::from_str(
                    "Compositor is not initialized. Call initCompositor() first.",
                ));
            };

            if runtime.surface_size != (frame.width, frame.height) {
                let t_surface = perf::now_ms();
                let fmt = gpu_runtime
                    .context
                    .configure_surface(&runtime.surface, frame.width, frame.height)
                    .map_err(|error| JsValue::from_str(&error.to_string()))?;
                perf::record("wasm.surfaceConfigure", perf::now_ms() - t_surface);
                runtime.surface_size = (frame.width, frame.height);
                runtime.surface_format = fmt;
            }

            let t_composite = perf::now_ms();
            let texture = runtime
                .compositor
                .render_frame_to_texture(&gpu_runtime.context, &frame)
                .map_err(|error| crate::render_error::to_js_value(error, "renderFrame"))?;
            perf::record("wasm.compositeToTexture", perf::now_ms() - t_composite);

            let t_present = perf::now_ms();
            if gpu_runtime.context.supports_surface_rendering() {
                let result = gpu_runtime
                    .context
                    .render_texture_to_surface(&texture, &runtime.surface, runtime.surface_format);
                if let Err(ref e) = result {
                    web_sys::console::error_1(
                        &format!(
                            "[gpu] render_texture_to_surface FAILED: {:?}, format={:?}, size={}x{}, canvas_connected={}",
                            e, runtime.surface_format, runtime.surface_size.0, runtime.surface_size.1,
                            runtime.canvas.is_connected(),
                        ).into(),
                    );
                }
                result.map_err(|error| JsValue::from_str(&error.to_string()))?;
            } else {
                gpu_runtime
                    .context
                    .present_texture_to_surface(&texture, &runtime.surface)
                    .map_err(|error| JsValue::from_str(&error.to_string()))?;
            }
            perf::record("wasm.presentToSurface", perf::now_ms() - t_present);

            // Scope failures must not reject an already-presented preview.
            // Device traps remain fatal: only ordinary Result errors are isolated.
            if let Err(error) = crate::scopes::encode_gpu_scope_frame(
                &gpu_runtime.context, &mut runtime.compositor, &texture, &frame,
            ) {
                web_sys::console::warn_2(&JsValue::from_str("GPU scope frame skipped"), &error);
            }

            Ok(())
        })
    })
}

#[wasm_bindgen(js_name = supportsExportFrameSurface)]
pub fn supports_export_frame_surface() -> Result<bool, JsValue> {
    with_gpu_runtime(|gpu_runtime| Ok(gpu_runtime.context.supports_surface_rendering()))
}

/// Render an export frame into a surface that is never leased to preview.
#[wasm_bindgen(js_name = renderExportFrame)]
pub async fn render_export_frame(
    options: JsValue,
) -> Result<wgpu::web_sys::OffscreenCanvas, JsValue> {
    let frame: FrameDescriptor = serde_wasm_bindgen::from_value(options)
        .map_err(|error| JsValue::from_str(&format!("Invalid frame descriptor: {error}")))?;

    let (canvas, work_done) = with_gpu_runtime(|gpu_runtime| {
        if !gpu_runtime.context.supports_surface_rendering() {
            return Err(JsValue::from_str(
                "Export-only frame surfaces require the WebGPU surface backend",
            ));
        }

        COMPOSITOR_RUNTIME.with(|runtime| {
            let mut borrow = runtime.borrow_mut();
            let runtime = borrow.as_mut().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;

            if runtime
                .export_cache
                .as_ref()
                .is_some_and(|cache| cache.frame_leased)
            {
                return Err(JsValue::from_str(
                    "Previous export frame has not been released",
                ));
            }

            if runtime
                .export_cache
                .as_ref()
                .is_none_or(|cache| cache.size != (frame.width, frame.height))
            {
                let canvas = wgpu::web_sys::OffscreenCanvas::new(frame.width, frame.height)?;
                let surface = gpu_runtime
                    .context
                    .instance()
                    .create_surface(wgpu::SurfaceTarget::OffscreenCanvas(canvas.clone()))
                    .map_err(|error| JsValue::from_str(&error.to_string()))?;
                let surface_format = gpu_runtime
                    .context
                    .configure_surface(&surface, frame.width, frame.height)
                    .map_err(|error| JsValue::from_str(&error.to_string()))?;
                runtime.export_cache = Some(ExportCache {
                    canvas,
                    surface,
                    surface_format,
                    size: (frame.width, frame.height),
                    frame_texture: None,
                    frame_leased: false,
                });
            }

            let texture = runtime
                .compositor
                .render_frame_to_texture(&gpu_runtime.context, &frame)
                .map_err(|error| crate::render_error::to_js_value(error, "renderExportFrame"))?;
            // The export cache leases this texture until releaseExportFrame;
            // claim it so a preview/export render on the shared compositor
            // cannot recycle it in the meantime.
            runtime.compositor.take_texture_ownership(&texture);

            let cache = runtime
                .export_cache
                .as_ref()
                .ok_or_else(|| JsValue::from_str("Export frame surface was not initialized"))?;
            gpu_runtime
                .context
                .render_texture_to_surface(&texture, &cache.surface, cache.surface_format)
                .map_err(|error| JsValue::from_str(&error.to_string()))?;

            let cache = runtime
                .export_cache
                .as_mut()
                .ok_or_else(|| JsValue::from_str("Export frame surface was not initialized"))?;
            cache.frame_texture = Some(texture);
            cache.frame_leased = true;
            let canvas = cache.canvas.clone();
            let work_done = Promise::new(&mut |resolve, _reject| {
                gpu_runtime.context.queue().on_submitted_work_done(move || {
                    let _ = resolve.call0(&JsValue::UNDEFINED);
                });
            });
            Ok((canvas, work_done))
        })
    })?;

    JsFuture::from(work_done).await?;
    Ok(canvas)
}

#[wasm_bindgen(js_name = releaseExportFrame)]
pub fn release_export_frame() {
    COMPOSITOR_RUNTIME.with(|runtime| {
        let mut borrow = runtime.borrow_mut();
        let Some(cache) = borrow
            .as_mut()
            .and_then(|runtime| runtime.export_cache.as_mut())
        else {
            return;
        };
        cache.frame_texture = None;
        cache.frame_leased = false;
    });
}

#[wasm_bindgen(js_name = resetExportFrameSurface)]
pub fn reset_export_frame_surface() {
    COMPOSITOR_RUNTIME.with(|runtime| {
        if let Some(runtime) = runtime.borrow_mut().as_mut() {
            runtime.export_cache = None;
        }
    });
}

#[wasm_bindgen(js_name = runProgramPasses)]
pub async fn run_program_passes(submission: JsValue) -> Result<js_sys::Array, JsValue> {
    let submission: compositor::ProgramPassSubmission = serde_wasm_bindgen::from_value(submission)
        .map_err(|error| JsValue::from_str(&format!("Invalid program submission: {error}")))?;
    let pending = with_gpu_runtime(|gpu_runtime| {
        with_compositor_mut(|compositor| {
            compositor
                .submit_program_passes(&gpu_runtime.context, &submission)
                .map_err(|error| crate::render_error::to_js_value(error, "runProgramPasses"))
        })
    })?;
    map_program_readbacks(pending).await
}

async fn map_program_readbacks(
    pending: Vec<compositor::PendingReadback>,
) -> Result<js_sys::Array, JsValue> {
    let results = js_sys::Array::new();
    if pending.is_empty() {
        return Ok(results);
    }
    let owner = COMPOSITOR_RUNTIME.with(|runtime| {
        runtime
            .borrow()
            .as_ref()
            .map(|r| Rc::clone(&r.readback_owner))
    });
    // All copies are in the same submission. Register every map, including its
    // rejection handler, before yielding to the browser.
    let mut mappings = Vec::with_capacity(pending.len());
    for job in pending {
        let slice = job.buffer.slice(..);
        let promise = Promise::new(&mut |resolve, reject| {
            slice.map_async(wgpu::MapMode::Read, move |result| match result {
                Ok(()) => {
                    let _ = resolve.call0(&JsValue::UNDEFINED);
                }
                Err(error) => {
                    let _ = reject.call1(
                        &JsValue::UNDEFINED,
                        &JsValue::from_str(&format!("Frame readback map failed: {error}")),
                    );
                }
            });
        });
        mappings.push((job, JsFuture::from(promise)));
    }
    let mut completed = Vec::with_capacity(mappings.len());
    let mut first_error = None;
    for (job, mapping) in mappings {
        if let Err(error) = mapping.await {
            first_error.get_or_insert(error);
            continue;
        }
        let result = {
            let mapped = job.buffer.slice(..).get_mapped_range();
            job.compact(&mapped)
        };
        job.buffer.unmap();
        completed.push((job, result));
    }
    // A codec switch may release and recreate the compositor while maps are
    // pending. Staging buffers may only go back to the pool that issued them.
    COMPOSITOR_RUNTIME.with(|runtime| {
        let mut borrow = runtime
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("Compositor is busy while recycling readbacks"))?;
        let current = borrow
            .as_mut()
            .filter(|r| {
                owner
                    .as_ref()
                    .is_some_and(|id| Rc::ptr_eq(id, &r.readback_owner))
            })
            .ok_or_else(|| JsValue::from_str("Compositor released during readback"))?;
        for (job, result) in completed {
            current.compositor.recycle_readback(job);
            if first_error.is_none() {
                let entry = readback_entry(result)?;
                results.push(&entry);
            }
        }
        first_error.map_or(Ok(results), Err)
    })
}

fn readback_entry(result: effects::ReadbackResult) -> Result<Object, JsValue> {
    let effects::ReadbackResult {
        id,
        bytes,
        frame_index,
        width,
        height,
    } = result;
    let entry = Object::new();
    Reflect::set(&entry, &JsValue::from_str("id"), &JsValue::from_str(&id))?;
    Reflect::set(
        &entry,
        &JsValue::from_str("bytes"),
        &Uint8Array::from(bytes.as_slice()),
    )?;
    Reflect::set(
        &entry,
        &JsValue::from_str("frameIndex"),
        &JsValue::from_f64(frame_index as f64),
    )?;
    if let Some(width) = width {
        Reflect::set(
            &entry,
            &JsValue::from_str("width"),
            &JsValue::from_f64(width as f64),
        )?;
    }
    if let Some(height) = height {
        Reflect::set(
            &entry,
            &JsValue::from_str("height"),
            &JsValue::from_f64(height as f64),
        )?;
    }
    Ok(entry)
}

#[wasm_bindgen(js_name = resetProgramResources)]
pub fn reset_program_resources(namespace: Option<String>) -> Result<(), JsValue> {
    // Without a session there are no provider resources to reset. A present
    // session must still report its own failures.
    COMPOSITOR_RUNTIME.with(|runtime| {
        let mut borrow = runtime
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("Compositor is busy while resetting resources"))?;
        if let Some(runtime) = borrow.as_mut() {
            runtime
                .compositor
                .reset_program_resources(namespace.as_deref().unwrap_or(""));
        }
        Ok(())
    })
}

#[wasm_bindgen(js_name = renderIndependentFrameSurface)]
pub fn render_independent_frame_surface(options: JsValue) -> Result<Promise, JsValue> {
    let IndependentFrameSurfaceOptions { frame, surface_id } =
        serde_wasm_bindgen::from_value(options).map_err(|error| {
            JsValue::from_str(&format!("Invalid independent surface options: {error}"))
        })?;
    if surface_id.is_empty() {
        return Err(JsValue::from_str(
            "Independent frame surface id must not be empty",
        ));
    }

    with_gpu_runtime(|gpu_runtime| {
        if !gpu_runtime.context.supports_surface_rendering() {
            return Err(JsValue::from_str(
                "Independent frame surfaces require the WebGPU surface backend",
            ));
        }

        COMPOSITOR_RUNTIME.with(|runtime| {
            let mut borrow = runtime.borrow_mut();
            let runtime = borrow.as_mut().ok_or_else(|| {
                JsValue::from_str("Compositor is not initialized. Call initCompositor() first.")
            })?;

            let size = (frame.width, frame.height);
            let transparent = frame.clear.color[3] < 1.0;
            if runtime
                .independent_surfaces
                .get(&surface_id)
                .is_none_or(|cache| cache.size != size || cache.transparent != transparent)
            {
                let canvas = wgpu::web_sys::OffscreenCanvas::new(frame.width, frame.height)?;
                let surface = gpu_runtime
                    .context
                    .instance()
                    .create_surface(wgpu::SurfaceTarget::OffscreenCanvas(canvas.clone()))
                    .map_err(|error| JsValue::from_str(&error.to_string()))?;
                let context = &gpu_runtime.context;
                let surface_format = if transparent {
                    context.configure_transparent_surface(&surface, frame.width, frame.height)
                } else {
                    context.configure_surface(&surface, frame.width, frame.height)
                }
                .map_err(|error| JsValue::from_str(&error.to_string()))?;
                let frame_texture = context.create_render_texture(
                    frame.width,
                    frame.height,
                    "independent-surface-frame",
                );
                runtime.independent_surfaces.insert(
                    surface_id.clone(),
                    IndependentSurfaceCache {
                        canvas,
                        surface,
                        surface_format,
                        size,
                        transparent,
                        frame_texture,
                    },
                );
            }

            let frame_texture = runtime
                .independent_surfaces
                .get(&surface_id)
                .ok_or_else(|| JsValue::from_str("Independent frame surface was not initialized"))?
                .frame_texture
                .clone();
            let commands = runtime
                .compositor
                .encode_independent_frame_into_texture(&gpu_runtime.context, &frame, &frame_texture)
                .map_err(|error| {
                    crate::render_error::to_js_value(error, "renderIndependentFrameSurface")
                })?;
            let cache = runtime
                .independent_surfaces
                .get(&surface_id)
                .ok_or_else(|| {
                    JsValue::from_str("Independent frame surface was not initialized")
                })?;
            let surface_texture = gpu_runtime
                .context
                .acquire_surface_texture(&cache.surface)
                .map_err(|error| JsValue::from_str(&error.to_string()))?;
            let surface_view = surface_texture
                .texture
                .create_view(&wgpu::TextureViewDescriptor::default());
            let mut blit_encoder = gpu_runtime.context.device().create_command_encoder(
                &wgpu::CommandEncoderDescriptor {
                    label: Some("independent-surface-present-encoder"),
                },
            );
            gpu_runtime.context.encode_texture_blit_to_surface_view(
                &mut blit_encoder,
                &frame_texture,
                &surface_view,
                cache.surface_format,
                "independent-surface-present",
            );
            gpu_runtime
                .context
                .queue()
                .submit([commands, blit_encoder.finish()]);
            surface_texture.present();
            let canvas = cache.canvas.clone();
            let work_done = Promise::new(&mut |resolve, _reject| {
                let canvas = canvas.clone();
                gpu_runtime.context.queue().on_submitted_work_done(move || {
                    let _ = resolve.call1(&JsValue::UNDEFINED, &canvas);
                });
            });
            Ok(work_done)
        })
    })
}

#[wasm_bindgen(js_name = releaseIndependentFrameSurface)]
pub fn release_independent_frame_surface(surface_id: String) {
    if surface_id.is_empty() {
        return;
    }
    COMPOSITOR_RUNTIME.with(|runtime| {
        // Reentrant release (dispose chains driven from inside a render
        // failure, resize observers) must not panic on the already-held
        // borrow: the owning call path clears the surfaces map, so dropping
        // this release is safe.
        if let Ok(mut borrow) = runtime.try_borrow_mut() {
            if let Some(runtime) = borrow.as_mut() {
                runtime.independent_surfaces.remove(&surface_id);
            }
        }
    });
}

pub(crate) async fn await_gpu_readback(
    device: wgpu::Device,
    map_promise: Promise,
) -> Result<(), JsValue> {
    let poll_callback = Closure::<dyn FnMut()>::new(move || {
        let _ = device.poll(wgpu::PollType::Poll);
    });
    let (interval, clear_interval): (i32, Box<dyn FnOnce(i32)>) =
        if let Some(window) = web_sys::window() {
            let id = window.set_interval_with_callback_and_timeout_and_arguments_0(
                poll_callback.as_ref().unchecked_ref(),
                16,
            )?;
            (id, Box::new(move |i| window.clear_interval_with_handle(i)))
        } else {
            use wasm_bindgen::JsCast as _;
            let scope = js_sys::global()
                .dyn_into::<web_sys::WorkerGlobalScope>()
                .map_err(|_| {
                    JsValue::from_str("Window is unavailable and global is not a WorkerGlobalScope")
                })?;
            let id = scope.set_interval_with_callback_and_timeout_and_arguments_0(
                poll_callback.as_ref().unchecked_ref(),
                16,
            )?;
            (id, Box::new(move |i| scope.clear_interval_with_handle(i)))
        };
    let map_result = JsFuture::from(map_promise).await;
    clear_interval(interval);
    drop(poll_callback);
    map_result.map(|_| ())
}

/// Render an independent scene and return tightly packed RGBA bytes without
/// resizing or overwriting the preview surface.
#[wasm_bindgen(js_name = renderIndependentFrame)]
pub async fn render_independent_frame(options: JsValue) -> Result<Uint8Array, JsValue> {
    let frame: FrameDescriptor = serde_wasm_bindgen::from_value(options)
        .map_err(|error| JsValue::from_str(&format!("Invalid frame descriptor: {error}")))?;
    let unpadded_bytes_per_row = frame
        .width
        .checked_mul(4)
        .ok_or_else(|| JsValue::from_str("Independent frame row size overflow"))?;
    let alignment = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
    let padded_bytes_per_row = unpadded_bytes_per_row.div_ceil(alignment) * alignment;
    let buffer_size = u64::from(padded_bytes_per_row)
        .checked_mul(u64::from(frame.height))
        .ok_or_else(|| JsValue::from_str("Independent frame buffer size overflow"))?;

    let (_texture, buffer, map_promise, is_bgra, device) = with_gpu_runtime(|gpu_runtime| {
        COMPOSITOR_RUNTIME.with(|runtime| {
            let mut borrow = runtime.borrow_mut();
            let Some(runtime) = borrow.as_mut() else {
                return Err(JsValue::from_str(
                    "Compositor is not initialized. Call initCompositor() first.",
                ));
            };
            let (texture, render_commands) = runtime
                .compositor
                .encode_independent_frame_to_texture(&gpu_runtime.context, &frame)
                .map_err(|error| {
                    crate::render_error::to_js_value(error, "renderIndependentFrame")
                })?;
            let buffer = gpu_runtime
                .context
                .device()
                .create_buffer(&wgpu::BufferDescriptor {
                    label: Some("independent-frame-readback"),
                    size: buffer_size,
                    usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
            let mut encoder = gpu_runtime.context.device().create_command_encoder(
                &wgpu::CommandEncoderDescriptor {
                    label: Some("independent-frame-readback-encoder"),
                },
            );
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &buffer,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(padded_bytes_per_row),
                        rows_per_image: Some(frame.height),
                    },
                },
                wgpu::Extent3d {
                    width: frame.width,
                    height: frame.height,
                    depth_or_array_layers: 1,
                },
            );
            gpu_runtime
                .context
                .queue()
                .submit([render_commands, encoder.finish()]);
            let slice = buffer.slice(..);
            let map_promise = Promise::new(&mut |resolve, reject| {
                slice.map_async(wgpu::MapMode::Read, move |result| match result {
                    Ok(()) => {
                        let _ = resolve.call0(&JsValue::UNDEFINED);
                    }
                    Err(error) => {
                        let _ = reject
                            .call1(&JsValue::UNDEFINED, &JsValue::from_str(&error.to_string()));
                    }
                });
            });
            let _ = gpu_runtime.context.device().poll(wgpu::PollType::Poll);
            Ok((
                texture,
                buffer,
                map_promise,
                gpu_runtime.context.texture_format() == wgpu::TextureFormat::Bgra8Unorm,
                gpu_runtime.context.device().clone(),
            ))
        })
    })?;

    await_gpu_readback(device, map_promise).await?;
    let mapped = buffer.slice(..).get_mapped_range();
    let mut rgba = Vec::with_capacity((unpadded_bytes_per_row * frame.height) as usize);
    for row in mapped.chunks_exact(padded_bytes_per_row as usize) {
        rgba.extend_from_slice(&row[..unpadded_bytes_per_row as usize]);
    }
    drop(mapped);
    buffer.unmap();
    if is_bgra {
        for pixel in rgba.chunks_exact_mut(4) {
            pixel.swap(0, 2);
        }
    }
    Ok(Uint8Array::from(rgba.as_slice()))
}

#[derive(Debug)]
struct UploadTextureOptions {
    id: String,
    source: wgpu::web_sys::OffscreenCanvas,
    width: u32,
    height: u32,
}

fn parse_upload_texture_options(value: JsValue) -> Result<UploadTextureOptions, JsValue> {
    let object: Object = value
        .dyn_into()
        .map_err(|_| JsValue::from_str("uploadTexture expects an options object"))?;

    Ok(UploadTextureOptions {
        id: read_serde_property(&object, "id")?,
        source: read_offscreen_canvas_property(&object, "source")?,
        width: read_u32_property(&object, "width")?,
        height: read_u32_property(&object, "height")?,
    })
}

#[derive(Debug)]
struct UploadVideoFrameOptions {
    id: String,
    source: web_sys::VideoFrame,
    width: u32,
    height: u32,
    restore_source_gamma22: bool,
}

fn parse_upload_video_frame_options(value: JsValue) -> Result<UploadVideoFrameOptions, JsValue> {
    let object: Object = value
        .dyn_into()
        .map_err(|_| JsValue::from_str("uploadVideoFrameTexture expects an options object"))?;

    Ok(UploadVideoFrameOptions {
        id: read_serde_property(&object, "id")?,
        source: read_video_frame_property(&object, "source")?,
        width: read_u32_property(&object, "width")?,
        height: read_u32_property(&object, "height")?,
        restore_source_gamma22: Reflect::get(&object, &JsValue::from_str("restoreSourceGamma22"))?
            .as_bool()
            .unwrap_or(false),
    })
}
