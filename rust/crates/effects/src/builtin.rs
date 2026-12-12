//! Authoritative pass evaluation for the public built-in effects.
//!
//! The registry below is the single owner of the built-in effect type ->
//! shader/pass/uniform mapping. Hosts may still provide plugin-owned passes
//! through contributions, but they never have to re-implement these builtins
//! to obtain a renderable descriptor.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{EffectPass, UniformValue};

const GAUSSIAN_BLUR_SHADER_ID: &str = "gaussian-blur";
const INTENSITY_TO_SIGMA_DIVISOR: f64 = 5.0;
const BLUR_REFERENCE_WIDTH: f64 = 1920.0;
const BLUR_REFERENCE_HEIGHT: f64 = 1080.0;
const MAX_SINGLE_PASS_SIGMA: f64 = 10.0;
const MAX_EFFECTIVE_SIGMA: f64 = MAX_SINGLE_PASS_SIGMA * 4.0;
const MAX_ITERATIONS: usize = 8;
const DEFAULT_LUT_FILE: &str = "/effects/luts/Apple/Apple Intense.png";

/// External texture a built-in pass needs but cannot materialize itself.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinAuxTexture {
    pub id: String,
    pub url: String,
}

#[derive(Clone, Copy)]
enum BuiltinKind {
    Pass,
    GaussianBlur,
    Lut,
}

#[derive(Clone, Copy)]
enum BuiltinDefault {
    Number(f64),
    HexColor(&'static str),
}

struct BuiltinParam {
    key: &'static str,
    default: BuiltinDefault,
}

const fn pn(key: &'static str, default: f64) -> BuiltinParam {
    BuiltinParam {
        key,
        default: BuiltinDefault::Number(default),
    }
}

const fn pc(key: &'static str, default: &'static str) -> BuiltinParam {
    BuiltinParam {
        key,
        default: BuiltinDefault::HexColor(default),
    }
}

struct BuiltinEffect {
    effect_type: &'static str,
    shader: &'static str,
    kind: BuiltinKind,
    params: &'static [BuiltinParam],
}

/// Public built-in effect registry. Keep this in sync with the shader IDs
/// registered by `EffectPipeline`; `effect_type` is the authored document
/// value and `shader` is the stable shader id.
static BUILTIN_EFFECTS: &[BuiltinEffect] = &[
    BuiltinEffect {
        effect_type: "effect-ascii-art",
        shader: "effect-ascii-art",
        kind: BuiltinKind::Pass,
        params: &[pn("gamma", 1.0), pn("size", 0.1), pn("tint", 1.0)],
    },
    BuiltinEffect {
        effect_type: "effect-bilateral-denoise",
        shader: "effect-bilateral-denoise",
        kind: BuiltinKind::Pass,
        params: &[pn("sigmaR", 0.1), pn("sigmaS", 2.0)],
    },
    BuiltinEffect {
        effect_type: "blur",
        shader: GAUSSIAN_BLUR_SHADER_ID,
        kind: BuiltinKind::GaussianBlur,
        params: &[],
    },
    BuiltinEffect {
        effect_type: "effect-bad-tv",
        shader: "effect-bad-tv",
        kind: BuiltinKind::Pass,
        params: &[
            pn("distortion1", 1.0),
            pn("distortion2", 5.0),
            pn("noiseLevel", 0.5),
            pn("scanLineIntensity", 0.5),
            pn("scanLineOffset", 0.0),
            pn("scanLineThickness", 25.0),
            pn("scroll", 0.0),
            pn("speed", 0.3),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-bleach-bypass",
        shader: "effect-bleach-bypass",
        kind: BuiltinKind::Pass,
        params: &[pn("amount", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-brightness",
        shader: "effect-brightness",
        kind: BuiltinKind::Pass,
        params: &[pn("bright", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-bulge",
        shader: "effect-bulge",
        kind: BuiltinKind::Pass,
        params: &[
            pn("amount", 0.5),
            pn("centerX", 0.5),
            pn("centerY", 0.5),
            pn("radius", 0.5),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-bump-distortion",
        shader: "effect-bump-distortion",
        kind: BuiltinKind::Pass,
        params: &[
            pn("centerX", 0.5),
            pn("centerY", 0.5),
            pn("level", 0.5),
            pn("radius", 0.25),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-channel-slide",
        shader: "effect-channel-slide",
        kind: BuiltinKind::Pass,
        params: &[pn("reflection", 0.0), pc("slideAmt", "#ffffff")],
    },
    BuiltinEffect {
        effect_type: "effect-chromatic-aberration",
        shader: "effect-chromatic-aberration",
        kind: BuiltinKind::Pass,
        params: &[pn("amount", 5.0), pn("angle", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-cmyk-halftone",
        shader: "effect-cmyk-halftone",
        kind: BuiltinKind::Pass,
        params: &[pn("gridSize", 45.0), pn("smoothing", 0.15)],
    },
    BuiltinEffect {
        effect_type: "effect-color-adjust",
        shader: "effect-color-adjust",
        kind: BuiltinKind::Pass,
        params: &[
            pn("contrast", 1.0),
            pn("exposure", 0.0),
            pn("saturation", 1.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-color-controls",
        shader: "effect-color-controls",
        kind: BuiltinKind::Pass,
        params: &[
            pn("bright", 0.0),
            pn("contrast", 1.0),
            pn("hue", 0.0),
            pn("saturation", 1.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-color-invert",
        shader: "effect-color-invert",
        kind: BuiltinKind::Pass,
        params: &[],
    },
    BuiltinEffect {
        effect_type: "effect-color-monochrome",
        shader: "effect-color-monochrome",
        kind: BuiltinKind::Pass,
        params: &[pc("color", "#ffffff"), pn("intensity", 1.0)],
    },
    BuiltinEffect {
        effect_type: "effect-color-posterize",
        shader: "effect-color-posterize",
        kind: BuiltinKind::Pass,
        params: &[pn("levels", 30.0)],
    },
    BuiltinEffect {
        effect_type: "effect-convergence",
        shader: "effect-convergence",
        kind: BuiltinKind::Pass,
        params: &[
            pn("color_magnitude", 1.0),
            pn("horizontal_magnitude", 0.125),
            pn("mode", 0.0),
            pn("vertical_magnitude", 0.125),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-crosshatch",
        shader: "effect-crosshatch",
        kind: BuiltinKind::Pass,
        params: &[
            pc("back", "#ffffff"),
            pc("front", "#ffffff"),
            pn("greyscale", 0.75),
            pn("invert", 0.0),
            pn("separation", 0.25),
            pn("thickness", 0.75),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-crt-mask",
        shader: "effect-crt-mask",
        kind: BuiltinKind::Pass,
        params: &[pn("Amount", 0.5), pn("style", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-data-glitch",
        shader: "effect-data-glitch",
        kind: BuiltinKind::Pass,
        params: &[pn("blockSize", 20.0), pn("intensity", 0.5), pn("seed", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-directional-blur",
        shader: "effect-directional-blur",
        kind: BuiltinKind::Pass,
        params: &[pn("amount", 10.0), pn("angle", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-dither-bayer",
        shader: "effect-dither-bayer",
        kind: BuiltinKind::Pass,
        params: &[pn("colorize", 0.0), pn("matrixMode", 2.0)],
    },
    BuiltinEffect {
        effect_type: "effect-dot-screen",
        shader: "effect-dot-screen",
        kind: BuiltinKind::Pass,
        params: &[
            pn("angle", 0.0),
            pn("colorize", 0.0),
            pn("scale", 1.0),
            pn("sharpness", 1.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-double-vision",
        shader: "effect-double-vision",
        kind: BuiltinKind::Pass,
        params: &[
            pn("hShift", 0.0),
            pn("mixAmount1", 0.5),
            pn("mixAmount2", 0.5),
            pn("vShift", 0.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-emboss",
        shader: "effect-emboss",
        kind: BuiltinKind::Pass,
        params: &[
            pn("brightness", 0.5),
            pn("colorize", 1.0),
            pn("intensity", 2.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-exposure-adjust",
        shader: "effect-exposure-adjust",
        kind: BuiltinKind::Pass,
        params: &[pn("inputEV", 0.5)],
    },
    BuiltinEffect {
        effect_type: "effect-false-color",
        shader: "effect-false-color",
        kind: BuiltinKind::Pass,
        params: &[pc("brightColor", "#ffffff"), pc("darkColor", "#000000")],
    },
    BuiltinEffect {
        effect_type: "effect-fibonacci-bokeh",
        shader: "effect-fibonacci-bokeh",
        kind: BuiltinKind::Pass,
        params: &[pn("radius", 10.0), pn("samples", 32.0)],
    },
    BuiltinEffect {
        effect_type: "effect-film-grain",
        shader: "effect-film-grain",
        kind: BuiltinKind::Pass,
        params: &[pn("intensity", 0.3), pn("size", 1.0)],
    },
    BuiltinEffect {
        effect_type: "effect-frosted-glass",
        shader: "effect-frosted-glass",
        kind: BuiltinKind::Pass,
        params: &[pn("magnitude", 0.01), pn("seed", 0.345)],
    },
    BuiltinEffect {
        effect_type: "effect-gamma-correction",
        shader: "effect-gamma-correction",
        kind: BuiltinKind::Pass,
        params: &[pn("gamma", 0.5)],
    },
    BuiltinEffect {
        effect_type: "effect-glitch-analog",
        shader: "effect-glitch-analog",
        kind: BuiltinKind::Pass,
        params: &[
            pn("amount", 0.5),
            pn("hsync", 0.0),
            pn("scanLineMix", 0.5),
            pn("scanLineSize", 5.0),
            pn("vsync", 0.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-halftone",
        shader: "effect-halftone",
        kind: BuiltinKind::Pass,
        params: &[pn("dotSize", 5.0), pn("scale", 1.0)],
    },
    BuiltinEffect {
        effect_type: "effect-hatch-blur",
        shader: "effect-hatch-blur",
        kind: BuiltinKind::Pass,
        params: &[pn("angle", 0.125), pn("quality", 16.0), pn("width", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-hue-saturation",
        shader: "effect-hue-saturation",
        kind: BuiltinKind::Pass,
        params: &[pn("hue", 0.0), pn("saturation", 1.0)],
    },
    BuiltinEffect {
        effect_type: "effect-kaleidoscope",
        shader: "effect-kaleidoscope",
        kind: BuiltinKind::Pass,
        params: &[
            pn("angle", 0.0),
            pn("centerX", 0.0),
            pn("centerY", 0.0),
            pn("sides", 6.0),
            pn("slidex", 0.0),
            pn("slidey", 0.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-kuwahara",
        shader: "effect-kuwahara",
        kind: BuiltinKind::Pass,
        params: &[pn("radius", 3.0)],
    },
    BuiltinEffect {
        effect_type: "effect-levels",
        shader: "effect-levels",
        kind: BuiltinKind::Pass,
        params: &[
            pn("gamma", 1.0),
            pn("inputBlack", 0.0),
            pn("inputWhite", 1.0),
            pn("outputBlack", 0.0),
            pn("outputWhite", 1.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-line-screen",
        shader: "effect-line-screen",
        kind: BuiltinKind::Pass,
        params: &[
            pn("angle", 0.5),
            pn("colorize", 0.0),
            pn("fill", 0.0),
            pn("offset", 0.0),
            pn("scale", 1.0),
            pn("sharpness", 1.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-lut",
        shader: "effect-lut",
        kind: BuiltinKind::Lut,
        params: &[pn("intensity", 1.0)],
    },
    BuiltinEffect {
        effect_type: "effect-mirror",
        shader: "effect-mirror",
        kind: BuiltinKind::Pass,
        params: &[pn("horizontal", 1.0), pn("vertical", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-pinch",
        shader: "effect-pinch",
        kind: BuiltinKind::Pass,
        params: &[
            pn("amount", 0.5),
            pn("centerX", 0.5),
            pn("centerY", 0.5),
            pn("radius", 0.5),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-pixellate",
        shader: "effect-pixellate",
        kind: BuiltinKind::Pass,
        params: &[pn("cell_size", 0.125), pn("shape", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-posterize",
        shader: "effect-posterize",
        kind: BuiltinKind::Pass,
        params: &[pn("gamma", 1.25), pn("numColors", 6.0)],
    },
    BuiltinEffect {
        effect_type: "effect-rgb-halftone",
        shader: "effect-rgb-halftone",
        kind: BuiltinKind::Pass,
        params: &[pn("gridSize", 45.0), pn("smoothing", 0.15)],
    },
    BuiltinEffect {
        effect_type: "effect-rgb-shift",
        shader: "effect-rgb-shift",
        kind: BuiltinKind::Pass,
        params: &[pn("amount", 10.0), pn("angle", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-ripples",
        shader: "effect-ripples",
        kind: BuiltinKind::Pass,
        params: &[
            pn("centerX", 0.5),
            pn("centerY", 0.5),
            pn("level", 1.0),
            pn("mode", 0.0),
            pn("offset", 0.0),
            pn("x_smear", 0.0),
            pn("y_smear", 0.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-sepia",
        shader: "effect-sepia",
        kind: BuiltinKind::Pass,
        params: &[pn("contrast", 0.8)],
    },
    BuiltinEffect {
        effect_type: "effect-sharpen",
        shader: "effect-sharpen",
        kind: BuiltinKind::Pass,
        params: &[pn("intensity", 1.0)],
    },
    BuiltinEffect {
        effect_type: "effect-shockwave",
        shader: "effect-shockwave",
        kind: BuiltinKind::Pass,
        params: &[
            pn("background", 1.0),
            pn("centerX", 0.5),
            pn("centerY", 0.5),
            pn("distortion", 10.0),
            pn("magnitude", 0.08),
            pn("positionVal", 0.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-smart-denoise",
        shader: "effect-smart-denoise",
        kind: BuiltinKind::Pass,
        params: &[pn("kSigma", 2.0), pn("sigma", 3.0), pn("threshold", 0.1)],
    },
    BuiltinEffect {
        effect_type: "effect-solarize",
        shader: "effect-solarize",
        kind: BuiltinKind::Pass,
        params: &[
            pn("centerBrightness", 0.5),
            pn("colorize", 0.0),
            pn("inverse", 1.0),
            pn("powerCurve", 1.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-technicolor",
        shader: "effect-technicolor",
        kind: BuiltinKind::Pass,
        params: &[pn("amount", 0.5), pn("style", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-toon",
        shader: "effect-toon",
        kind: BuiltinKind::Pass,
        params: &[pn("normalEdgeThreshold", 0.03), pn("qLevel", 32.0)],
    },
    BuiltinEffect {
        effect_type: "effect-tonemap-aces",
        shader: "effect-tonemap-aces",
        kind: BuiltinKind::Pass,
        params: &[pn("exposure", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-tonemap-reinhard",
        shader: "effect-tonemap-reinhard",
        kind: BuiltinKind::Pass,
        params: &[pn("exposure", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-twirl",
        shader: "effect-twirl",
        kind: BuiltinKind::Pass,
        params: &[
            pn("amount", 0.0),
            pn("centerX", 0.5),
            pn("centerY", 0.5),
            pn("radius", 5.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-unsharp-mask",
        shader: "effect-unsharp-mask",
        kind: BuiltinKind::Pass,
        params: &[pn("amount", 1.0), pn("radius", 2.0)],
    },
    BuiltinEffect {
        effect_type: "effect-vhs-glitch",
        shader: "effect-vhs-glitch",
        kind: BuiltinKind::Pass,
        params: &[
            pn("analogDistort", 1.0),
            pn("autoScan", 1.0),
            pn("bleedAmount", 1.0),
            pn("bleedDistort", 0.5),
            pn("bleedRange", 1.0),
            pn("grainLevel", 0.0),
            pn("scanFollow", 1.0),
            pn("xScanline", 0.5),
            pn("xScanline2", 0.5),
            pn("xScanlineSize", 0.5),
            pn("xScanlineSize2", 0.25),
            pn("yScanline", 0.0),
            pn("yScanlineAmount", 0.25),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-vibrance",
        shader: "effect-vibrance",
        kind: BuiltinKind::Pass,
        params: &[pn("vibrance", 0.0)],
    },
    BuiltinEffect {
        effect_type: "effect-vignette",
        shader: "effect-vignette",
        kind: BuiltinKind::Pass,
        params: &[
            pn("vignette", 0.5),
            pn("vignetteEdge", 0.0),
            pn("vignetteMix", 0.0),
        ],
    },
    BuiltinEffect {
        effect_type: "effect-zoom-blur",
        shader: "effect-zoom-blur",
        kind: BuiltinKind::Pass,
        params: &[pn("amount", 0.3), pn("centerX", 0.5), pn("centerY", 0.5)],
    },
];

fn definition(effect_type: &str) -> Option<&'static BuiltinEffect> {
    BUILTIN_EFFECTS
        .iter()
        .find(|definition| definition.effect_type == effect_type)
}

/// Whether this repository's effects crate owns the effect's shader passes.
pub fn is_builtin_effect(effect_type: &str) -> bool {
    definition(effect_type).is_some()
}

fn param_number(params: &Map<String, Value>, key: &str, default: f64) -> f64 {
    match params.get(key) {
        Some(Value::Number(value)) => value
            .as_f64()
            .filter(|value| value.is_finite())
            .unwrap_or(default),
        Some(Value::String(value)) => value
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite())
            .unwrap_or(default),
        _ => default,
    }
}

fn param_string<'a>(params: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

/// `hexColorToUniform` from the Web definitions: `[r, g, b, a]` in 0..=1.
fn hex_color(params: &Map<String, Value>, key: &str, default: &str) -> Vec<f32> {
    let raw = param_string(params, key).unwrap_or(default);
    let hex = raw.strip_prefix('#').unwrap_or(raw);
    let byte = |index: usize| {
        hex.get(index..index + 2)
            .and_then(|value| u8::from_str_radix(value, 16).ok())
            .map(|value| f32::from(value) / 255.0)
            .unwrap_or(0.0)
    };
    let alpha = if hex.len() >= 8 { byte(6) } else { 1.0 };
    vec![byte(0), byte(2), byte(4), alpha]
}

fn packed_values(uniforms: &HashMap<String, UniformValue>) -> Vec<f32> {
    let mut keys: Vec<&String> = uniforms.keys().collect();
    keys.sort();
    let mut packed = Vec::new();
    for key in keys {
        match &uniforms[key] {
            UniformValue::Number(value) => packed.push(*value),
            UniformValue::Vector(values) => packed.extend_from_slice(values),
        }
    }
    packed
}

fn pass(shader: &str, uniforms: Vec<(&str, UniformValue)>) -> EffectPass {
    let uniforms: HashMap<String, UniformValue> = uniforms
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect();
    let packed_params = packed_values(&uniforms);
    EffectPass {
        shader: shader.to_owned(),
        uniforms,
        packed_params: Some(packed_params),
        aux_texture_id: None,
        bindings: HashMap::new(),
        capture_id: None,
        capture_only: false,
        lut3d_asset_id: None,
        ..Default::default()
    }
}

/// Shared Gaussian blur decomposition used by the built-in `blur` effect and
/// the scene background provider. Sigma values are already resolution-scaled.
pub fn gaussian_blur_passes(sigma_x: f64, sigma_y: f64) -> Vec<EffectPass> {
    let max_sigma = sigma_x.max(sigma_y);
    if max_sigma < 0.001 {
        return Vec::new();
    }
    let iterations = (max_sigma * max_sigma / (MAX_EFFECTIVE_SIGMA * MAX_EFFECTIVE_SIGMA))
        .ceil()
        .clamp(1.0, MAX_ITERATIONS as f64) as usize;
    let scale = (iterations as f64).sqrt();
    let sigma_x = sigma_x / scale;
    let sigma_y = sigma_y / scale;
    let mut passes = Vec::with_capacity(iterations * 2);
    for _ in 0..iterations {
        for (sigma, direction) in [(sigma_x, [1.0_f32, 0.0]), (sigma_y, [0.0, 1.0_f32])] {
            passes.push(pass(
                GAUSSIAN_BLUR_SHADER_ID,
                vec![
                    ("u_sigma", UniformValue::Number(sigma as f32)),
                    (
                        "u_step",
                        UniformValue::Number((sigma / MAX_SINGLE_PASS_SIGMA).max(1.0) as f32),
                    ),
                    ("u_direction", UniformValue::Vector(direction.to_vec())),
                ],
            ));
        }
    }
    passes
}

fn standard_passes(definition: &BuiltinEffect, params: &Map<String, Value>) -> Vec<EffectPass> {
    let mut uniforms = Vec::with_capacity(definition.params.len());
    for spec in definition.params {
        let value = match spec.default {
            BuiltinDefault::Number(default) => {
                UniformValue::Number(param_number(params, spec.key, default) as f32)
            }
            BuiltinDefault::HexColor(default) => {
                UniformValue::Vector(hex_color(params, spec.key, default))
            }
        };
        uniforms.push((spec.key, value));
    }
    vec![pass(definition.shader, uniforms)]
}

fn lut_passes(params: &Map<String, Value>) -> Vec<EffectPass> {
    let intensity = param_number(params, "intensity", 1.0) as f32;
    if param_string(params, "lutFormat") == Some("cube-3d") {
        // Preserve the Cube pass even for an absent/invalid asset ID. The
        // host/compositor must reject its unresolved resource, not silently
        // turn a malformed Cube effect into an empty chain or a PNG effect.
        let asset_id = param_string(params, "lutAssetId").unwrap_or("");
        let mut pass = pass(
            "effect-lut-3d",
            vec![("intensity", UniformValue::Number(intensity))],
        );
        pass.lut3d_asset_id = Some(format!("lut3d:{asset_id}"));
        return vec![pass];
    }
    let url = param_string(params, "lutFile").unwrap_or(DEFAULT_LUT_FILE);
    let mut pass = pass(
        "effect-lut",
        vec![("intensity", UniformValue::Number(intensity))],
    );
    pass.aux_texture_id = Some(format!("aux:{url}"));
    vec![pass]
}

fn gaussian_blur_effect(params: &Map<String, Value>, width: f64, height: f64) -> Vec<EffectPass> {
    let intensity = param_number(params, "intensity", 15.0);
    let sigma_x = intensity / INTENSITY_TO_SIGMA_DIVISOR * width / BLUR_REFERENCE_WIDTH;
    let sigma_y = intensity / INTENSITY_TO_SIGMA_DIVISOR * height / BLUR_REFERENCE_HEIGHT;
    gaussian_blur_passes(sigma_x, sigma_y)
}

/// Resolve the complete pass chain for one built-in effect.
///
/// Returns `None` only when the type is not a built-in effect (plugin or
/// unknown), so callers can keep provider diagnostics. A built-in that
/// intentionally produces no work (e.g. `blur` at intensity 0) returns an
/// empty vector rather than an error.
pub fn resolve_builtin_passes(
    effect_type: &str,
    params: &Map<String, Value>,
    width: f64,
    height: f64,
) -> Option<Vec<EffectPass>> {
    let definition = definition(effect_type)?;
    Some(match definition.kind {
        BuiltinKind::Pass => standard_passes(definition, params),
        BuiltinKind::GaussianBlur => gaussian_blur_effect(params, width, height),
        BuiltinKind::Lut => lut_passes(params),
    })
}

/// External assets referenced by a built-in effect's passes.
pub fn builtin_aux_textures(
    effect_type: &str,
    params: &Map<String, Value>,
) -> Vec<BuiltinAuxTexture> {
    match definition(effect_type).map(|definition| &definition.kind) {
        Some(BuiltinKind::Lut) => {
            if param_string(params, "lutFormat") == Some("cube-3d") {
                return Vec::new();
            }
            let url = param_string(params, "lutFile").unwrap_or(DEFAULT_LUT_FILE);
            vec![BuiltinAuxTexture {
                id: format!("aux:{url}"),
                url: url.to_owned(),
            }]
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn params(value: Value) -> Map<String, Value> {
        value.as_object().cloned().expect("object params")
    }

    #[test]
    fn every_public_definition_has_a_builtin_pass_or_is_known_special() {
        // Guards the ported registry against silent omissions.
        for effect_type in [
            "effect-ascii-art",
            "effect-bad-tv",
            "effect-bilateral-denoise",
            "effect-bleach-bypass",
            "blur",
            "effect-brightness",
            "effect-bulge",
            "effect-bump-distortion",
            "effect-channel-slide",
            "effect-chromatic-aberration",
            "effect-cmyk-halftone",
            "effect-color-adjust",
            "effect-color-controls",
            "effect-color-invert",
            "effect-color-monochrome",
            "effect-color-posterize",
            "effect-convergence",
            "effect-crosshatch",
            "effect-crt-mask",
            "effect-data-glitch",
            "effect-directional-blur",
            "effect-dither-bayer",
            "effect-dot-screen",
            "effect-double-vision",
            "effect-emboss",
            "effect-exposure-adjust",
            "effect-false-color",
            "effect-fibonacci-bokeh",
            "effect-film-grain",
            "effect-frosted-glass",
            "effect-gamma-correction",
            "effect-glitch-analog",
            "effect-halftone",
            "effect-hatch-blur",
            "effect-hue-saturation",
            "effect-kaleidoscope",
            "effect-kuwahara",
            "effect-levels",
            "effect-line-screen",
            "effect-lut",
            "effect-mirror",
            "effect-pinch",
            "effect-pixellate",
            "effect-posterize",
            "effect-rgb-halftone",
            "effect-rgb-shift",
            "effect-ripples",
            "effect-sepia",
            "effect-sharpen",
            "effect-shockwave",
            "effect-smart-denoise",
            "effect-solarize",
            "effect-technicolor",
            "effect-toon",
            "effect-tonemap-aces",
            "effect-tonemap-reinhard",
            "effect-twirl",
            "effect-unsharp-mask",
            "effect-vhs-glitch",
            "effect-vibrance",
            "effect-vignette",
            "effect-zoom-blur",
        ] {
            assert!(
                is_builtin_effect(effect_type),
                "missing builtin {effect_type}"
            );
            assert!(resolve_builtin_passes(effect_type, &Map::new(), 640.0, 360.0).is_some());
        }
        assert!(!is_builtin_effect("plugin-unknown"));
    }

    #[test]
    fn standard_passes_pack_alphabetical_slots_and_color_vectors() {
        let passes = resolve_builtin_passes(
            "effect-color-monochrome",
            &params(json!({"color": "#ff8000", "intensity": 0.25})),
            640.0,
            360.0,
        )
        .expect("builtin");
        assert_eq!(passes.len(), 1);
        assert_eq!(passes[0].shader, "effect-color-monochrome");
        let color = match &passes[0].uniforms["color"] {
            UniformValue::Vector(values) => values.clone(),
            other => panic!("color is a vector: {other:?}"),
        };
        assert_eq!(color, vec![1.0, 128.0 / 255.0, 0.0, 1.0]);
        // "color" < "intensity" alphabetically.
        assert_eq!(
            passes[0].packed_params,
            Some(vec![1.0, 128.0 / 255.0, 0.0, 1.0, 0.25])
        );
    }

    #[test]
    fn blur_scales_both_axes_and_zero_intensity_is_a_handled_empty_chain() {
        let passes =
            resolve_builtin_passes("blur", &params(json!({"intensity": 15})), 1920.0, 1080.0)
                .expect("builtin");
        assert_eq!(passes.len(), 2);
        let sigma = |index: usize| match &passes[index].uniforms["u_sigma"] {
            UniformValue::Number(value) => *value,
            other => panic!("sigma is a number: {other:?}"),
        };
        assert_eq!(sigma(0), 3.0);
        assert_eq!(sigma(1), 3.0);
        // 640x360 is one third of 1920x1080;
        let small = resolve_builtin_passes("blur", &params(json!({"intensity": 15})), 640.0, 360.0)
            .expect("builtin");
        let small_sigma = |index: usize| match &small[index].uniforms["u_sigma"] {
            UniformValue::Number(value) => *value,
            other => panic!("sigma is a number: {other:?}"),
        };
        assert!((small_sigma(0) - 1.0).abs() < 1e-6);
        assert!((small_sigma(1) - 1.0).abs() < 1e-6);
        assert!(
            resolve_builtin_passes("blur", &params(json!({"intensity": 0})), 640.0, 360.0)
                .expect("builtin")
                .is_empty()
        );
    }

    #[test]
    fn lut_reports_its_aux_asset_and_default_intensity() {
        let passes =
            resolve_builtin_passes("effect-lut", &Map::new(), 640.0, 360.0).expect("builtin");
        assert_eq!(
            passes[0].aux_texture_id.as_deref(),
            Some("aux:/effects/luts/Apple/Apple Intense.png")
        );
        assert_eq!(passes[0].packed_params, Some(vec![1.0]));
        let aux = builtin_aux_textures("effect-lut", &Map::new());
        assert_eq!(aux[0].id, "aux:/effects/luts/Apple/Apple Intense.png");
        assert!(builtin_aux_textures("effect-brightness", &Map::new()).is_empty());
    }

    #[test]
    fn cube_lut_uses_a_project_texture_reference_not_a_png_aux_url() {
        let params = params(json!({
            "lutFormat": "cube-3d",
            "lutAssetId": "lut-project-1",
            "intensity": 0.5,
        }));
        let passes = resolve_builtin_passes("effect-lut", &params, 640.0, 360.0).expect("builtin");
        assert_eq!(passes.len(), 1);
        assert_eq!(passes[0].shader, "effect-lut-3d");
        assert_eq!(
            passes[0].lut3d_asset_id.as_deref(),
            Some("lut3d:lut-project-1")
        );
        assert_eq!(passes[0].packed_params, Some(vec![0.5]));
        assert!(builtin_aux_textures("effect-lut", &params).is_empty());
    }

    #[test]
    fn cube_lut_without_a_project_asset_preserves_an_unresolved_cube_pass() {
        for value in [
            json!({ "lutFormat": "cube-3d" }),
            json!({ "lutFormat": "cube-3d", "lutAssetId": "legacy-cube-name" }),
        ] {
            let params = params(value);
            let passes =
                resolve_builtin_passes("effect-lut", &params, 640.0, 360.0).expect("builtin");
            assert_eq!(passes.len(), 1);
            assert_eq!(passes[0].shader, "effect-lut-3d");
            assert!(passes[0].lut3d_asset_id.is_some());
            assert!(passes[0].aux_texture_id.is_none());
            assert!(builtin_aux_textures("effect-lut", &params).is_empty());
        }
    }
}
