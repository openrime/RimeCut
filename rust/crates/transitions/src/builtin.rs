//! Authoritative uniform evaluation for the public built-in transitions.
//!
//! Mirrors `apps/web/src/lib/transitions/definitions/*.ts` so pure-Rust
//! native export, `NativeSessionRenderDriver`, and `rimecut-cli` evaluate
//! identical shader IDs and numeric defaults without per-frame WebView IPC.

use std::collections::HashMap;

use effects::UniformValue;
use serde_json::{Map, Value};

struct BuiltinTransitionParam {
    key: &'static str,
    default: f64,
}

struct BuiltinTransition {
    transition_type: &'static str,
    shader: &'static str,
    params: &'static [BuiltinTransitionParam],
}

const fn p(key: &'static str, default: f64) -> BuiltinTransitionParam {
    BuiltinTransitionParam { key, default }
}

static BUILTIN_TRANSITIONS: &[BuiltinTransition] = &[
    BuiltinTransition {
        transition_type: "transition-advanced-mosaic",
        shader: "transition-advanced-mosaic",
        params: &[p("pixelSize", 50.0)],
    },
    BuiltinTransition {
        transition_type: "transition-angular",
        shader: "transition-angular",
        params: &[p("startingAngle", 90.0)],
    },
    BuiltinTransition {
        transition_type: "transition-block-dissolve",
        shader: "transition-block-dissolve",
        params: &[p("blocksize", 0.02)],
    },
    BuiltinTransition {
        transition_type: "transition-book-flip",
        shader: "transition-book-flip",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-bounce",
        shader: "transition-bounce",
        params: &[
            p("bounces", 3.0),
            p("shadow_colourX", 4.0),
            p("shadow_colourY", 0.0),
            p("shadow_colourZ", 0.0),
            p("shadow_colourW", 0.0),
            p("shadow_height", 0.075),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-bow-tie-horizontal",
        shader: "transition-bow-tie-horizontal",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-bow-tie-vertical",
        shader: "transition-bow-tie-vertical",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-bow-tie-with-parameter",
        shader: "transition-bow-tie-with-parameter",
        params: &[p("adjust", 0.5), p("reverse", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-box",
        shader: "transition-box",
        params: &[p("location", 0.0), p("rectIn", 1.0)],
    },
    BuiltinTransition {
        transition_type: "transition-burn",
        shader: "transition-burn",
        params: &[p("colorX", 3.0), p("colorY", 0.9), p("colorZ", 0.4)],
    },
    BuiltinTransition {
        transition_type: "transition-burn0",
        shader: "transition-burn0",
        params: &[
            p("burnColorX", 3.0),
            p("burnColorY", 1.0),
            p("burnColorZ", 0.5),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-butterfly-wave-scrawler",
        shader: "transition-butterfly-wave-scrawler",
        params: &[
            p("amplitude", 1.0),
            p("colorSeparation", 0.3),
            p("waves", 30.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-cannabisleaf",
        shader: "transition-cannabisleaf",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-chessboard",
        shader: "transition-chessboard",
        params: &[p("grid_num", 10.0)],
    },
    BuiltinTransition {
        transition_type: "transition-circle",
        shader: "transition-circle",
        params: &[
            p("backColorX", 3.0),
            p("backColorY", 0.1),
            p("backColorZ", 0.1),
            p("centerX", 2.0),
            p("centerY", 0.5),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-circle-crop",
        shader: "transition-circle-crop",
        params: &[
            p("bgcolorX", 4.0),
            p("bgcolorY", 0.0),
            p("bgcolorZ", 0.0),
            p("bgcolorW", 0.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-circle-open",
        shader: "transition-circle-open",
        params: &[p("smoothness", 0.3)],
    },
    BuiltinTransition {
        transition_type: "transition-colorphase",
        shader: "transition-colorphase",
        params: &[
            p("fromStepX", 4.0),
            p("fromStepY", 0.0),
            p("fromStepZ", 0.2),
            p("fromStepW", 0.4),
            p("toStepX", 4.0),
            p("toStepY", 0.6),
            p("toStepZ", 0.8),
            p("toStepW", 1.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-colour-distance",
        shader: "transition-colour-distance",
        params: &[p("power", 5.0)],
    },
    BuiltinTransition {
        transition_type: "transition-crazy-parametric-fun",
        shader: "transition-crazy-parametric-fun",
        params: &[
            p("a", 4.0),
            p("amplitude", 120.0),
            p("b", 1.0),
            p("smoothness", 0.1),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-crosshatch",
        shader: "transition-crosshatch",
        params: &[
            p("centerX", 2.0),
            p("centerY", 0.5),
            p("fadeEdge", 0.1),
            p("threshold", 3.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-crosswarp",
        shader: "transition-crosswarp",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-cross-zoom",
        shader: "transition-cross-zoom",
        params: &[p("strength", 0.4)],
    },
    BuiltinTransition {
        transition_type: "transition-cube",
        shader: "transition-cube",
        params: &[
            p("floating", 3.0),
            p("persp", 0.7),
            p("reflection", 0.4),
            p("unzoom", 0.3),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-defocus-blur",
        shader: "transition-defocus-blur",
        params: &[p("blurSize", 0.02)],
    },
    BuiltinTransition {
        transition_type: "transition-directional",
        shader: "transition-directional",
        params: &[p("directionX", 2.0), p("directionY", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-directional-easing",
        shader: "transition-directional-easing",
        params: &[p("directionX", 2.0), p("directionY", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-directional-scaled",
        shader: "transition-directional-scaled",
        params: &[p("directionX", 2.0), p("directionY", 0.0), p("scale", 0.7)],
    },
    BuiltinTransition {
        transition_type: "transition-directionalwarp",
        shader: "transition-directionalwarp",
        params: &[
            p("directionX", 2.0),
            p("directionY", -1.0),
            p("smoothness", 0.1),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-directional-wipe",
        shader: "transition-directional-wipe",
        params: &[
            p("directionX", 1.0),
            p("directionY", -1.0),
            p("smoothness", 0.5),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-dissolve",
        shader: "transition-dissolve",
        params: &[
            p("uHotClrX", 3.0),
            p("uHotClrY", 0.9),
            p("uHotClrZ", 0.9),
            p("uIntensity", 1.0),
            p("uLineWidth", 0.1),
            p("uPow", 5.0),
            p("uSpreadClrX", 3.0),
            p("uSpreadClrY", 1.0),
            p("uSpreadClrZ", 0.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-doom-screen-transition",
        shader: "transition-doom-screen-transition",
        params: &[
            p("amplitude", 2.0),
            p("bars", 30.0),
            p("dripScale", 0.5),
            p("frequency", 0.5),
            p("noise", 0.1),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-dreamy",
        shader: "transition-dreamy",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-dreamy-zoom",
        shader: "transition-dreamy-zoom",
        params: &[p("rotation", 6.0), p("scale", 1.2)],
    },
    BuiltinTransition {
        transition_type: "transition-edge-transition",
        shader: "transition-edge-transition",
        params: &[p("edge_brightness", 8.0), p("edge_thickness", 0.001)],
    },
    BuiltinTransition {
        transition_type: "transition-fade",
        shader: "transition-fade",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-fadecolor",
        shader: "transition-fadecolor",
        params: &[
            p("colorX", 3.0),
            p("colorY", 0.0),
            p("colorZ", 0.0),
            p("colorPhase", 0.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-fadegrayscale",
        shader: "transition-fadegrayscale",
        params: &[p("intensity", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-film-burn",
        shader: "transition-film-burn",
        params: &[p("Seed", 2.31)],
    },
    BuiltinTransition {
        transition_type: "transition-flyeye",
        shader: "transition-flyeye",
        params: &[p("colorSeparation", 0.3), p("size", 0.04), p("zoom", 50.0)],
    },
    BuiltinTransition {
        transition_type: "transition-fold",
        shader: "transition-fold",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-fragment",
        shader: "transition-fragment",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-glitch-displace",
        shader: "transition-glitch-displace",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-glitch-memories",
        shader: "transition-glitch-memories",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-grid-flip",
        shader: "transition-grid-flip",
        params: &[
            p("bgcolorX", 4.0),
            p("bgcolorY", 0.0),
            p("bgcolorZ", 0.0),
            p("bgcolorW", 0.0),
            p("dividerWidth", 0.05),
            p("pause", 0.1),
            p("randomness", 0.1),
            p("sizeX", 2.0),
            p("sizeY", 4.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-heart",
        shader: "transition-heart",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-hexagonalize",
        shader: "transition-hexagonalize",
        params: &[p("horizontalHexagons", 20.0), p("steps", 50.0)],
    },
    BuiltinTransition {
        transition_type: "transition-horizontal-close",
        shader: "transition-horizontal-close",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-horizontal-open",
        shader: "transition-horizontal-open",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-hs-vfade",
        shader: "transition-hs-vfade",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-kaleidoscope",
        shader: "transition-kaleidoscope",
        params: &[p("angle", 1.0), p("power", 1.5), p("speed", 1.0)],
    },
    BuiltinTransition {
        transition_type: "transition-left-right",
        shader: "transition-left-right",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-linear-blur",
        shader: "transition-linear-blur",
        params: &[p("intensity", 0.1)],
    },
    BuiltinTransition {
        transition_type: "transition-luminance-melt",
        shader: "transition-luminance-melt",
        params: &[p("above", 0.0), p("direction", 0.0), p("l_threshold", 0.8)],
    },
    BuiltinTransition {
        transition_type: "transition-morph",
        shader: "transition-morph",
        params: &[p("strength", 0.1)],
    },
    BuiltinTransition {
        transition_type: "transition-mosaic-transition",
        shader: "transition-mosaic-transition",
        params: &[p("mosaicNum", 10.0)],
    },
    BuiltinTransition {
        transition_type: "transition-multiply-blend",
        shader: "transition-multiply-blend",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-overexposure",
        shader: "transition-overexposure",
        params: &[p("strength", 0.6)],
    },
    BuiltinTransition {
        transition_type: "transition-parametric-glitch",
        shader: "transition-parametric-glitch",
        params: &[p("ampx", 1.0), p("ampy", 1.0)],
    },
    BuiltinTransition {
        transition_type: "transition-perlin",
        shader: "transition-perlin",
        params: &[p("scale", 4.0), p("seed", 12.9898), p("smoothness", 0.01)],
    },
    BuiltinTransition {
        transition_type: "transition-pinwheel",
        shader: "transition-pinwheel",
        params: &[p("speed", 2.0)],
    },
    BuiltinTransition {
        transition_type: "transition-pixelize",
        shader: "transition-pixelize",
        params: &[
            p("squaresMinX", 2.0),
            p("squaresMinY", 20.0),
            p("steps", 50.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-polar-function",
        shader: "transition-polar-function",
        params: &[p("segments", 5.0)],
    },
    BuiltinTransition {
        transition_type: "transition-polka-dots-curtain",
        shader: "transition-polka-dots-curtain",
        params: &[p("centerX", 2.0), p("centerY", 0.0), p("dots", 20.0)],
    },
    BuiltinTransition {
        transition_type: "transition-puzzle-right",
        shader: "transition-puzzle-right",
        params: &[
            p("dividerWidth", 0.005),
            p("pause", 0.1),
            p("sizeX", 2.0),
            p("sizeY", 4.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-radial",
        shader: "transition-radial",
        params: &[p("smoothness", 1.0)],
    },
    BuiltinTransition {
        transition_type: "transition-random-noisex",
        shader: "transition-random-noisex",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-randomsquares",
        shader: "transition-randomsquares",
        params: &[p("sizeX", 2.0), p("sizeY", 10.0), p("smoothness", 0.5)],
    },
    BuiltinTransition {
        transition_type: "transition-rectangle",
        shader: "transition-rectangle",
        params: &[
            p("bgcolorX", 4.0),
            p("bgcolorY", 0.0),
            p("bgcolorZ", 0.0),
            p("bgcolorW", 0.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-rectangle-crop",
        shader: "transition-rectangle-crop",
        params: &[
            p("bgcolorX", 4.0),
            p("bgcolorY", 0.0),
            p("bgcolorZ", 0.0),
            p("bgcolorW", 0.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-ripple",
        shader: "transition-ripple",
        params: &[p("amplitude", 100.0), p("speed", 50.0)],
    },
    BuiltinTransition {
        transition_type: "transition-rolls",
        shader: "transition-rolls",
        params: &[p("RotDown", 0.0), p("type", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-rotate-scale-fade",
        shader: "transition-rotate-scale-fade",
        params: &[
            p("backColorX", 4.0),
            p("backColorY", 0.15),
            p("backColorZ", 0.15),
            p("backColorW", 0.15),
            p("centerX", 2.0),
            p("centerY", 0.5),
            p("rotations", 1.0),
            p("scale", 8.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-rotate-scale-vanish",
        shader: "transition-rotate-scale-vanish",
        params: &[
            p("FadeInSecond", 1.0),
            p("ReverseEffect", 0.0),
            p("ReverseRotation", 0.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-rotate-transition",
        shader: "transition-rotate-transition",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-scale-in",
        shader: "transition-scale-in",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-simple-flip",
        shader: "transition-simple-flip",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-simple-zoom",
        shader: "transition-simple-zoom",
        params: &[p("zoom_quickness", 0.8)],
    },
    BuiltinTransition {
        transition_type: "transition-simple-zoom-out",
        shader: "transition-simple-zoom-out",
        params: &[p("fade", 1.0), p("zoom_quickness", 0.8)],
    },
    BuiltinTransition {
        transition_type: "transition-slides",
        shader: "transition-slides",
        params: &[p("In", 0.0), p("type", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-split-slide-in-horizontal",
        shader: "transition-split-slide-in-horizontal",
        params: &[p("reverse", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-split-slide-in-out-horizontal",
        shader: "transition-split-slide-in-out-horizontal",
        params: &[p("reverse", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-split-slide-in-out-vertical",
        shader: "transition-split-slide-in-out-vertical",
        params: &[p("reverse", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-split-slide-in-vertical",
        shader: "transition-split-slide-in-vertical",
        params: &[p("reverse", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-split-slide-out-horizontal",
        shader: "transition-split-slide-out-horizontal",
        params: &[p("reverse", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-split-slide-out-vertical",
        shader: "transition-split-slide-out-vertical",
        params: &[p("reverse", 0.0)],
    },
    BuiltinTransition {
        transition_type: "transition-squareswire",
        shader: "transition-squareswire",
        params: &[
            p("directionX", 2.0),
            p("directionY", 1.0),
            p("smoothness", 1.6),
            p("squaresX", 2.0),
            p("squaresY", 10.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-squeeze",
        shader: "transition-squeeze",
        params: &[p("colorSeparation", 0.04)],
    },
    BuiltinTransition {
        transition_type: "transition-star-wipe",
        shader: "transition-star-wipe",
        params: &[
            p("border_colorX", 4.0),
            p("border_colorY", 1.0),
            p("border_colorZ", 0.0),
            p("border_colorW", 0.0),
            p("border_thickness", 0.01),
            p("star_centerX", 2.0),
            p("star_centerY", 0.5),
            p("star_rotation", 0.75),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-static-fade",
        shader: "transition-static-fade",
        params: &[p("n_noise_pixels", 200.0), p("static_luminosity", 0.8)],
    },
    BuiltinTransition {
        transition_type: "transition-static-wipe",
        shader: "transition-static-wipe",
        params: &[p("u_max_static_span", 0.5), p("u_transitionUpToDown", 1.0)],
    },
    BuiltinTransition {
        transition_type: "transition-stereo-viewer",
        shader: "transition-stereo-viewer",
        params: &[p("corner_radius", 0.22), p("zoom", 0.88)],
    },
    BuiltinTransition {
        transition_type: "transition-swap",
        shader: "transition-swap",
        params: &[p("depth", 3.0), p("perspective", 0.2), p("reflection", 0.4)],
    },
    BuiltinTransition {
        transition_type: "transition-swirl",
        shader: "transition-swirl",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-tiles-wave",
        shader: "transition-tiles-wave",
        params: &[
            p("flipX", 1.0),
            p("flipY", 0.0),
            p("tileCountX", 2.0),
            p("tileCountY", 8.0),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-top-bottom",
        shader: "transition-top-bottom",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-tv-static",
        shader: "transition-tv-static",
        params: &[p("offset", 0.05)],
    },
    BuiltinTransition {
        transition_type: "transition-undulating-burn-out",
        shader: "transition-undulating-burn-out",
        params: &[
            p("centerX", 2.0),
            p("centerY", 0.5),
            p("colorX", 3.0),
            p("colorY", 0.0),
            p("colorZ", 0.0),
            p("smoothness", 0.03),
        ],
    },
    BuiltinTransition {
        transition_type: "transition-vertical-close",
        shader: "transition-vertical-close",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-vertical-open",
        shader: "transition-vertical-open",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-water-drop",
        shader: "transition-water-drop",
        params: &[p("amplitude", 30.0), p("speed", 30.0)],
    },
    BuiltinTransition {
        transition_type: "transition-wind",
        shader: "transition-wind",
        params: &[p("reversed", 0.0), p("size", 0.2)],
    },
    BuiltinTransition {
        transition_type: "transition-windowblinds",
        shader: "transition-windowblinds",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-windowslice",
        shader: "transition-windowslice",
        params: &[p("count", 10.0), p("smoothness", 0.5)],
    },
    BuiltinTransition {
        transition_type: "transition-wipe-down",
        shader: "transition-wipe-down",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-wipe-left",
        shader: "transition-wipe-left",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-wipe-right",
        shader: "transition-wipe-right",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-wipe-up",
        shader: "transition-wipe-up",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-x-axis-translation",
        shader: "transition-x-axis-translation",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-zoom-in-circles",
        shader: "transition-zoom-in-circles",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-zoom-in-out",
        shader: "transition-zoom-in-out",
        params: &[],
    },
    BuiltinTransition {
        transition_type: "transition-zoom-left-wipe",
        shader: "transition-zoom-left-wipe",
        params: &[p("zoom_quickness", 0.8)],
    },
    BuiltinTransition {
        transition_type: "transition-zoom-right-wipe",
        shader: "transition-zoom-right-wipe",
        params: &[p("zoom_quickness", 0.8)],
    },
];

/// Returns whether `transition_type` is one of the registered public built-in transitions.
pub fn is_builtin_transition(transition_type: &str) -> bool {
    BUILTIN_TRANSITIONS
        .iter()
        .any(|entry| entry.transition_type == transition_type)
}

/// Resolves a built-in transition's shader ID and numeric uniforms from authored params.
/// Non-finite or missing parameter values fall back to the definition's static default.
pub fn resolve_builtin_transition(
    transition_type: &str,
    params: &Map<String, Value>,
) -> Option<(&'static str, HashMap<String, UniformValue>)> {
    let entry = BUILTIN_TRANSITIONS
        .iter()
        .find(|entry| entry.transition_type == transition_type)?;
    let mut uniforms = HashMap::with_capacity(entry.params.len());
    for param in entry.params {
        let value = params
            .get(param.key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .unwrap_or(param.default);
        uniforms.insert(param.key.to_owned(), UniformValue::Number(value as f32));
    }
    Some((entry.shader, uniforms))
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::fs;
    use std::path::Path;

    use serde_json::json;

    use super::*;
    use crate::pipeline::builtin_transition_source;

    #[test]
    fn all_builtin_transitions_have_unique_ids_and_registered_shaders() {
        assert_eq!(BUILTIN_TRANSITIONS.len(), 113);
        let mut seen = HashSet::new();
        for entry in BUILTIN_TRANSITIONS {
            assert!(
                seen.insert(entry.transition_type),
                "duplicate transition type: {}",
                entry.transition_type
            );
            assert!(
                builtin_transition_source(entry.shader).is_some(),
                "missing WGSL shader for {}: {}",
                entry.transition_type,
                entry.shader
            );
            assert!(is_builtin_transition(entry.transition_type));
        }
        assert!(!is_builtin_transition("plugin-custom-transition"));
    }

    #[test]
    fn resolve_builtin_transition_applies_overrides_and_ignores_non_finite_values() {
        let empty = Map::new();
        let (shader, defaults) = resolve_builtin_transition("transition-directional-wipe", &empty)
            .expect("directional wipe exists");
        assert_eq!(shader, "transition-directional-wipe");
        assert!(!defaults.is_empty());

        let override_params = json!({
            "smoothness": 0.75,
            "directionX": "bad",
        })
        .as_object()
        .cloned()
        .expect("object");
        let (_, resolved) =
            resolve_builtin_transition("transition-directional-wipe", &override_params)
                .expect("directional wipe exists");
        let smoothness = match resolved.get("smoothness") {
            Some(UniformValue::Number(v)) => *v,
            other => panic!("expected numeric smoothness, got {other:?}"),
        };
        assert_eq!(smoothness, 0.75);
        let dir_x = match resolved.get("directionX") {
            Some(UniformValue::Number(v)) => *v,
            other => panic!("expected numeric directionX, got {other:?}"),
        };
        let default_dir_x = match defaults.get("directionX") {
            Some(UniformValue::Number(v)) => *v,
            other => panic!("expected numeric default directionX, got {other:?}"),
        };
        assert_eq!(dir_x, default_dir_x);
    }

    fn extract_quoted_field<'a>(source: &'a str, needle: &str) -> Option<&'a str> {
        let start = source.find(needle)? + needle.len();
        let rest = source[start..].trim_start();
        let rest = rest.strip_prefix('"')?;
        let end = rest.find('"')?;
        Some(&rest[..end])
    }

    fn extract_numeric_defaults(source: &str) -> Vec<(String, f64)> {
        let mut result = Vec::new();
        let mut rest = source;
        while let Some(pos) = rest.find("key: \"") {
            let after_key = &rest[pos + 6..];
            let Some(key_end) = after_key.find('"') else {
                break;
            };
            let key = &after_key[..key_end];
            let tail = &after_key[key_end + 1..];
            let Some(def_pos) = tail.find("default:") else {
                break;
            };
            let num_slice = tail[def_pos + 8..].trim_start();
            let num_end = num_slice
                .find(|c: char| {
                    !(c.is_ascii_digit()
                        || c == '-'
                        || c == '+'
                        || c == '.'
                        || c == 'e'
                        || c == 'E')
                })
                .unwrap_or(num_slice.len());
            if let Ok(value) = num_slice[..num_end].parse::<f64>() {
                result.push((key.to_owned(), value));
            }
            rest = &tail[def_pos + 8 + num_end..];
        }
        result
    }

    #[test]
    fn rust_builtin_transitions_match_typescript_definitions() {
        let defs_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../apps/web/src/lib/transitions/definitions");
        let mut count = 0usize;
        let empty = Map::new();
        for entry in fs::read_dir(&defs_dir).expect("read definitions dir") {
            let path = entry.expect("dir entry").path();
            if path.extension().and_then(|e| e.to_str()) != Some("ts") {
                continue;
            }
            if path.file_name().and_then(|n| n.to_str()) == Some("index.ts") {
                continue;
            }
            let source = fs::read_to_string(&path).expect("read ts definition");
            let transition_type = extract_quoted_field(&source, "type:")
                .unwrap_or_else(|| panic!("missing type in {}", path.display()));
            let renderer_idx = source.find("renderer:").expect("missing renderer block");
            let shader = extract_quoted_field(&source[renderer_idx..], "shader:")
                .unwrap_or_else(|| panic!("missing shader in {}", path.display()));
            let (rust_shader, rust_defaults) = resolve_builtin_transition(transition_type, &empty)
                .unwrap_or_else(|| panic!("missing Rust builtin for {transition_type}"));
            assert_eq!(rust_shader, shader, "shader mismatch for {transition_type}");
            let ts_defaults = extract_numeric_defaults(&source[..renderer_idx]);
            assert_eq!(
                rust_defaults.len(),
                ts_defaults.len(),
                "param count mismatch for {transition_type}"
            );
            for (key, expected) in ts_defaults {
                let actual = match rust_defaults.get(&key) {
                    Some(UniformValue::Number(v)) => f64::from(*v),
                    other => {
                        panic!("missing numeric uniform {key} for {transition_type}: {other:?}")
                    }
                };
                assert!(
                    (actual - expected).abs() < 1e-5,
                    "default mismatch for {transition_type}.{key}: rust={actual} ts={expected}"
                );
            }
            count += 1;
        }
        assert_eq!(count, 113);
    }
}
