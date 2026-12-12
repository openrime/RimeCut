use std::collections::HashMap;
use std::time::Instant;

use compositor::{FrameDescriptor, RenderFrameOptions};
use effects::{ApplyEffectsOptions, EffectPass, UniformValue};
use masks::ApplyMaskFeatherOptions;
use serde::Deserialize;
use tauri::ipc::Response;
use tauri::State;

use super::state::{RenderRuntime, RenderState};
use super::texture_bridge;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectPassInput {
    pub shader: String,
    pub uniforms: HashMap<String, UniformValueInput>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum UniformValueInput {
    Number(f32),
    Vector(Vec<f32>),
}

#[tauri::command]
pub async fn gpu_init(
    webview_window: tauri::WebviewWindow,
    state: State<'_, RenderState>,
) -> Result<bool, String> {
    if state.0.lock().unwrap().is_some() {
        return Ok(true);
    }
    let runtime = RenderRuntime::new(&webview_window).await?;
    *state.0.lock().unwrap() = Some(runtime);
    Ok(true)
}

#[tauri::command]
pub fn gpu_upload_texture(
    state: State<'_, RenderState>,
    id: String,
    rgba_data: Vec<u8>,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    let texture = texture_bridge::upload_rgba(&rt.context, &rgba_data, width, height);
    rt.compositor.upsert_texture(id, texture, width, height);
    Ok(())
}

#[tauri::command]
pub fn gpu_release_texture(state: State<'_, RenderState>, id: String) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    rt.compositor.release_texture(&id);
    Ok(())
}

#[tauri::command]
pub fn gpu_render_frame(
    state: State<'_, RenderState>,
    frame: FrameDescriptor,
) -> Result<Response, String> {
    let t0 = Instant::now();
    let mut guard = state.0.lock().unwrap();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;

    let t_lock = t0.elapsed();
    let (texture, render_cmds) = rt
        .compositor
        .encode_frame_to_texture(&rt.context, &frame)
        .map_err(|e| e.to_string())?;
    let t_render = t0.elapsed();

    let ring = rt
        .readback_ring
        .get_or_insert_with(|| texture_bridge::ReadbackRing::new(&rt.context, frame.width, frame.height));
    let rgba = ring.submit_and_read(&rt.context, render_cmds, &texture, frame.width, frame.height);
    let t_readback = t0.elapsed();

    let size_mb = (frame.width * frame.height * 4) as f64 / (1024.0 * 1024.0);
    eprintln!(
        "[render] {}x{} ({:.1}MB) lock={:.1}ms gpu={:.1}ms readback={:.1}ms total={:.1}ms",
        frame.width,
        frame.height,
        size_mb,
        t_lock.as_secs_f64() * 1000.0,
        (t_render - t_lock).as_secs_f64() * 1000.0,
        (t_readback - t_render).as_secs_f64() * 1000.0,
        t_readback.as_secs_f64() * 1000.0,
    );

    Ok(Response::new(rgba))
}

#[tauri::command]
pub fn gpu_apply_effect(
    state: State<'_, RenderState>,
    rgba_data: Vec<u8>,
    width: u32,
    height: u32,
    passes: Vec<EffectPassInput>,
) -> Result<Response, String> {
    let mut guard = state.0.lock().unwrap();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;

    let source = texture_bridge::upload_rgba(&rt.context, &rgba_data, width, height);
    let effect_passes: Vec<EffectPass> = passes.into_iter().map(convert_effect_pass).collect();

    let result = rt
        .effects
        .apply(
            &rt.context,
            ApplyEffectsOptions {
                source: &source,
                width,
                height,
                passes: &effect_passes,
                time: 0.0,
            },
        )
        .map_err(|e| e.to_string())?;

    let rgba = texture_bridge::readback_rgba(&rt.context, &result, width, height);
    Ok(Response::new(rgba))
}

#[tauri::command]
pub fn gpu_apply_mask_feather(
    state: State<'_, RenderState>,
    mask_data: Vec<u8>,
    width: u32,
    height: u32,
    feather: f32,
) -> Result<Response, String> {
    let mut guard = state.0.lock().unwrap();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;

    let mask = texture_bridge::upload_rgba(&rt.context, &mask_data, width, height);

    let result = rt.masks.apply_mask_feather(
        &rt.context,
        ApplyMaskFeatherOptions {
            mask: &mask,
            width,
            height,
            feather,
        },
    );

    let rgba = texture_bridge::readback_rgba(&rt.context, &result, width, height);
    Ok(Response::new(rgba))
}

#[tauri::command]
pub fn gpu_position_surface(
    state: State<'_, RenderState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let guard = state.0.lock().unwrap();
    let rt = guard.as_ref().ok_or("GPU not initialized")?;
    let overlay = rt.overlay.as_ref().ok_or("No surface overlay")?;
    unsafe { overlay.set_position(x, y, width, height) };
    Ok(())
}

#[tauri::command]
pub fn gpu_render_frame_surface(
    state: State<'_, RenderState>,
    frame: FrameDescriptor,
) -> Result<(), String> {
    let t0 = std::time::Instant::now();
    let mut guard = state.0.lock().unwrap();
    let rt = guard.as_mut().ok_or("GPU not initialized")?;
    let overlay = rt.overlay.as_ref().ok_or("No surface overlay")?;
    let result = rt.compositor
        .render_frame(
            &rt.context,
            RenderFrameOptions {
                frame: &frame,
                surface: overlay.surface(),
            },
        )
        .map_err(|e| e.to_string());
    eprintln!("[surface-render] {}x{} {:.1}ms", frame.width, frame.height, t0.elapsed().as_secs_f64() * 1000.0);
    result
}

fn convert_effect_pass(input: EffectPassInput) -> EffectPass {
    let uniforms = input
        .uniforms
        .into_iter()
        .map(|(k, v)| {
            let value = match v {
                UniformValueInput::Number(n) => UniformValue::Number(n),
                UniformValueInput::Vector(v) => UniformValue::Vector(v),
            };
            (k, value)
        })
        .collect();
    EffectPass {
        shader: input.shader,
        uniforms,
    }
}
