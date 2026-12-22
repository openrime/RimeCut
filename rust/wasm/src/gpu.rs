#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;

use effects::EffectPipeline;
use gpu::{GpuContext, wgpu};
use js_sys::{Object, Reflect};
use masks::MaskFeatherPipeline;
use serde::Deserialize;
use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};

use crate::video_upload::VideoUploadCorrection;

#[wasm_bindgen(inline_js = r#"
let capturedDevice = null;
let pendingDevice = null;
let originalRequestDevice = null;
const namedProgramBuffers = new Map();
const expiredProgramBuffers = new FinalizationRegistry(({key, ref}) => {
    if (namedProgramBuffers.get(key) === ref) namedProgramBuffers.delete(key);
});

export function program_webgpu_interop() {
    if (!capturedDevice) return undefined;
    return {
        device: capturedDevice,
        buffer(namespace, id) {
            if (!id.startsWith("webgpu/")) return undefined;
            const key = !namespace || namespace === "default" ? id : namespace + "/" + id;
            return namedProgramBuffers.get(key)?.deref();
        },
    };
}

export function capture_webgpu_device() {
    if (originalRequestDevice || typeof GPUAdapter === "undefined") return;
    originalRequestDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function(...args) {
        if (capturedDevice) return capturedDevice;
        if (pendingDevice) return pendingDevice;
        pendingDevice = originalRequestDevice.apply(this, args).then((device) => {
            const createBuffer = device.createBuffer;
            const prefix = "rimecut-program-webgpu:";
            device.createBuffer = function(descriptor) {
                const buffer = createBuffer.call(this, descriptor);
                if (descriptor.label?.startsWith(prefix)) {
                    const key = descriptor.label.slice(prefix.length);
                    const ref = new WeakRef(buffer);
                    namedProgramBuffers.set(key, ref);
                    expiredProgramBuffers.register(buffer, {key, ref});
                }
                return buffer;
            };
            capturedDevice = device;
            return device;
        }).finally(() => {
            pendingDevice = null;
        });
        return pendingDevice;
    };
}
"#)]
extern "C" {
    fn capture_webgpu_device();
    fn program_webgpu_interop() -> JsValue;
}

#[wasm_bindgen(js_name = getProgramWebGpuInterop)]
pub fn get_program_webgpu_interop() -> JsValue {
    program_webgpu_interop()
}

pub(crate) struct GpuRuntime {
    pub(crate) context: GpuContext,
    pub(crate) effects: EffectPipeline,
    pub(crate) masks: MaskFeatherPipeline,
    pub(crate) video_upload: RefCell<VideoUploadCorrection>,
}

thread_local! {
    static GPU_RUNTIME: RefCell<Option<GpuRuntime>> = const { RefCell::new(None) };
}

fn set_panic_hook() {
    static SET_HOOK: std::sync::Once = std::sync::Once::new();
    SET_HOOK.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            // Keep the first-cause diagnostic in Window and Worker realms.
            let _ = Reflect::set(
                &js_sys::global(),
                &JsValue::from_str("__wasmPanic"),
                &JsValue::from_str(&info.to_string()),
            );
            console_error_panic_hook::hook(info);
        }));
    });
}

#[wasm_bindgen(js_name = initializeGpu)]
pub async fn initialize_gpu() -> Result<(), JsValue> {
    set_panic_hook();

    if GPU_RUNTIME.with(|runtime| runtime.borrow().is_some()) {
        return Ok(());
    }

    // Capture the first GPUDevice created in this page and return it for every
    // later requestDevice call so all WebGPU consumers share one device.
    capture_webgpu_device();

    let context = GpuContext::new()
        .await
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let effects = EffectPipeline::new(&context);
    let masks = MaskFeatherPipeline::new(&context);

    GPU_RUNTIME.with(|runtime| {
        runtime.replace(Some(GpuRuntime {
            context,
            effects,
            masks,
            video_upload: RefCell::default(),
        }));
    });

    Ok(())
}

pub(crate) fn with_gpu_runtime<T>(
    action: impl FnOnce(&GpuRuntime) -> Result<T, JsValue>,
) -> Result<T, JsValue> {
    GPU_RUNTIME.with(|runtime| {
        let borrow = runtime.borrow();
        let Some(gpu_runtime) = borrow.as_ref() else {
            return Err(JsValue::from_str(
                "GPU context not initialized. Call initializeGpu() first.",
            ));
        };
        action(gpu_runtime)
    })
}

pub(crate) fn with_gpu_runtime_mut<T>(
    action: impl FnOnce(&mut GpuRuntime) -> Result<T, JsValue>,
) -> Result<T, JsValue> {
    GPU_RUNTIME.with(|runtime| {
        let mut borrow = runtime.borrow_mut();
        let Some(gpu_runtime) = borrow.as_mut() else {
            return Err(JsValue::from_str(
                "GPU context not initialized. Call initializeGpu() first.",
            ));
        };
        action(gpu_runtime)
    })
}

#[wasm_bindgen(js_name = supportsStorageBuffers)]
pub fn supports_storage_buffers() -> Result<bool, JsValue> {
    with_gpu_runtime(|gpu_runtime| {
        Ok(gpu_runtime
            .context
            .device()
            .limits()
            .max_storage_buffers_per_shader_stage
            > 0)
    })
}

pub(crate) fn import_canvas_texture(
    context: &GpuContext,
    canvas: &wgpu::web_sys::OffscreenCanvas,
    width: u32,
    height: u32,
    label: &'static str,
) -> wgpu::Texture {
    context.import_offscreen_canvas_texture(canvas, width, height, label)
}

pub(crate) fn import_video_frame_texture(
    context: &GpuContext,
    video_frame: &web_sys::VideoFrame,
    width: u32,
    height: u32,
    label: &'static str,
) -> Result<wgpu::Texture, JsValue> {
    context.import_video_frame_texture(video_frame, width, height, label)
}

pub(crate) fn write_video_frame_to_texture(
    context: &GpuContext,
    video_frame: &web_sys::VideoFrame,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
) -> Result<(), JsValue> {
    context.write_video_frame_to_texture(video_frame, texture, width, height)
}

pub(crate) fn write_canvas_to_texture(
    context: &GpuContext,
    canvas: &wgpu::web_sys::OffscreenCanvas,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
) {
    context.write_canvas_to_texture(canvas, texture, width, height)
}

pub(crate) fn render_texture_to_canvas(
    context: &GpuContext,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
) -> Result<wgpu::web_sys::OffscreenCanvas, JsValue> {
    let canvas = wgpu::web_sys::OffscreenCanvas::new(width, height)?;
    context
        .render_texture_to_offscreen_canvas(texture, &canvas, width, height)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    Ok(canvas)
}

pub(crate) fn read_property(object: &Object, name: &str) -> Result<JsValue, JsValue> {
    Reflect::get(object, &JsValue::from_str(name))
        .map_err(|_| JsValue::from_str(&format!("Missing property '{name}'")))
}

pub(crate) fn read_offscreen_canvas_property(
    object: &Object,
    name: &str,
) -> Result<wgpu::web_sys::OffscreenCanvas, JsValue> {
    read_property(object, name)?
        .dyn_into::<wgpu::web_sys::OffscreenCanvas>()
        .map_err(|_| JsValue::from_str(&format!("Property '{name}' must be an OffscreenCanvas")))
}

pub(crate) fn read_video_frame_property(
    object: &Object,
    name: &str,
) -> Result<web_sys::VideoFrame, JsValue> {
    read_property(object, name)?
        .dyn_into::<web_sys::VideoFrame>()
        .map_err(|_| JsValue::from_str(&format!("Property '{name}' must be a VideoFrame")))
}

pub(crate) fn read_u32_property(object: &Object, name: &str) -> Result<u32, JsValue> {
    let value = read_property(object, name)?;
    let Some(number) = value.as_f64() else {
        return Err(JsValue::from_str(&format!(
            "Property '{name}' must be a number"
        )));
    };
    Ok(number as u32)
}

pub(crate) fn read_f32_property(object: &Object, name: &str) -> Result<f32, JsValue> {
    let value = read_property(object, name)?;
    let Some(number) = value.as_f64() else {
        return Err(JsValue::from_str(&format!(
            "Property '{name}' must be a number"
        )));
    };
    Ok(number as f32)
}

pub(crate) fn read_serde_property<T>(object: &Object, name: &str) -> Result<T, JsValue>
where
    T: for<'de> Deserialize<'de>,
{
    let value = read_property(object, name)?;
    serde_wasm_bindgen::from_value(value)
        .map_err(|error| JsValue::from_str(&format!("Invalid property '{name}': {error}")))
}
