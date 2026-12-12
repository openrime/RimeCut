#![cfg(target_arch = "wasm32")]

use effects::{ApplyEffectsOptions, EffectPass, UniformValue, parse_cube};
use gpu::wgpu;
use js_sys::{Object, Uint8Array};
use serde::Deserialize;
use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};

use crate::gpu::{
    import_canvas_texture, read_offscreen_canvas_property, read_property, read_serde_property,
    read_u32_property, render_texture_to_canvas, with_gpu_runtime_mut,
};

struct ApplyEffectPassesOptions {
    source: wgpu::web_sys::OffscreenCanvas,
    aux_source: Option<wgpu::web_sys::OffscreenCanvas>,
    width: u32,
    height: u32,
    passes: Vec<EffectPassInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EffectPassInput {
    shader: String,
    uniforms: Vec<EffectUniformInput>,
    #[serde(default)]
    lut3d_asset_id: Option<String>,
    #[serde(default)]
    aux_texture_id: Option<String>,
}

#[wasm_bindgen(js_name = validateCubeLut)]
pub fn validate_cube_lut(data: Uint8Array) -> Result<(), JsValue> {
    parse_cube(&data.to_vec())
        .map(|_| ())
        .map_err(|error| JsValue::from_str(&error.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EffectUniformInput {
    name: String,
    value: Vec<f32>,
}

#[wasm_bindgen(js_name = applyEffectPasses)]
pub fn apply_effect_passes(options: JsValue) -> Result<wgpu::web_sys::OffscreenCanvas, JsValue> {
    let ApplyEffectPassesOptions {
        source,
        aux_source,
        width,
        height,
        passes,
    } = parse_apply_effect_passes_options(options)?;

    with_gpu_runtime_mut(|runtime| {
        let source_texture = import_canvas_texture(
            &runtime.context,
            &source,
            width,
            height,
            "effects-input-texture",
        );
        let aux_texture = aux_source.map(|canvas| {
            let w = canvas.width();
            let h = canvas.height();
            import_canvas_texture(&runtime.context, &canvas, w, h, "effects-aux-texture")
        });
        let effect_passes = map_effect_passes(passes);
        let aux_refs: Vec<Option<&wgpu::Texture>> = vec![aux_texture.as_ref(); effect_passes.len()];
        let result_texture = runtime
            .effects
            .apply(
                &runtime.context,
                ApplyEffectsOptions {
                    source: &source_texture,
                    aux_textures: &aux_refs,
                    aux_textures_2: &[],
                    aux_storage_buffers: &[],
                    width,
                    height,
                    passes: &effect_passes,
                    time: 0.0,
                },
            )
            .map_err(|error| JsValue::from_str(&error.to_string()))?;
        render_texture_to_canvas(&runtime.context, &result_texture, width, height)
    })
}

fn map_effect_passes(effect_passes: Vec<EffectPassInput>) -> Vec<EffectPass> {
    effect_passes
        .into_iter()
        .map(|pass| EffectPass {
            shader: pass.shader,
            uniforms: pass
                .uniforms
                .into_iter()
                .map(|uniform| {
                    let value = if uniform.value.len() == 1 {
                        UniformValue::Number(uniform.value[0])
                    } else {
                        UniformValue::Vector(uniform.value)
                    };
                    (uniform.name, value)
                })
                .collect(),
            packed_params: None,
            aux_texture_id: pass.aux_texture_id,
            lut3d_asset_id: pass.lut3d_asset_id,
            bindings: Default::default(),
            capture_id: None,
            capture_only: false,
            ..Default::default()
        })
        .collect()
}

fn parse_apply_effect_passes_options(value: JsValue) -> Result<ApplyEffectPassesOptions, JsValue> {
    let object: Object = value
        .dyn_into()
        .map_err(|_| JsValue::from_str("applyEffectPasses expects an options object"))?;

    let aux_source = read_property(&object, "auxSource")
        .ok()
        .filter(|v: &JsValue| !v.is_undefined() && !v.is_null())
        .and_then(|v: JsValue| v.dyn_into::<wgpu::web_sys::OffscreenCanvas>().ok());

    Ok(ApplyEffectPassesOptions {
        source: read_offscreen_canvas_property(&object, "source")?,
        aux_source,
        width: read_u32_property(&object, "width")?,
        height: read_u32_property(&object, "height")?,
        passes: read_serde_property(&object, "passes")?,
    })
}
