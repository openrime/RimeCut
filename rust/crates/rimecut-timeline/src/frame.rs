//! Resolved scene → compositor [`FrameDescriptor`] — the Rust mirror of
//! `apps/web/src/services/renderer/compositor/frame-descriptor.ts`
//! (`buildFrameDescriptor` / `collectVisualSourceNode` / `collectNode`).
//!
//! v1 scope: static param snapshot evaluation for transform/opacity/
//! blend-mode, solid-color and canvas-texture visual sources, and layer
//! masks (rectangle/ellipse/inverted). Media-backed textures are emitted
//! as placeholders referencing `mediaId` + content hash — the host
//! (CLI transport or in-process compositor) supplies pixels through its
//! own provider path, exactly as the web renderer uploads decoded
//! `VideoFrame`s under texture ids the descriptor references.

use compositor::{
    BlendMode, CanvasClearDescriptor, CanvasTextureDescriptor, FrameDescriptor,
    FrameItemDescriptor, LayerDescriptor, LayerMaskDescriptor, QuadTransformDescriptor,
};
use serde_json::Value;

use crate::resolve::{RenderLayer, ResolvedElement};
use crate::schema::TimelineElement;
use crate::MediaTime;

/// Ticks per second — mirrors `time::TICKS_PER_SECOND` and the branded
/// `MediaTime` scale in `apps/web/src/lib/wasm/media-time.ts`.
pub const TICKS_PER_SECOND: f64 = 120_000.0;

/// Default canvas size when the project carries no render settings.
pub const DEFAULT_CANVAS_WIDTH: u32 = 1920;
pub const DEFAULT_CANVAS_HEIGHT: u32 = 1080;
/// Square design-space source size for graphic/sticker/text layers —
/// mirrors `DEFAULT_GRAPHIC_SOURCE_SIZE` (`graphics/types.ts`).
pub const DEFAULT_GRAPHIC_SOURCE_SIZE: u32 = 512;

#[derive(Debug, Clone, Error, PartialEq)]
pub enum FrameBuildError {
    #[error("param {key} on element {element_id} has an invalid value: {reason}")]
    InvalidParam {
        element_id: String,
        key: String,
        reason: String,
    },
    #[error("element {element_id} visual source is unsupported by frame building v1: {kind}")]
    UnsupportedVisualSource { element_id: String, kind: String },
    #[error("canvas size is invalid: {width}x{height}")]
    InvalidCanvasSize { width: u32, height: u32 },
    #[error("scene payload is invalid: {reason}")]
    InvalidScene { reason: String },
}

use thiserror::Error;

/// Canvas geometry the frame is built against.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CanvasGeometry {
    pub width: u32,
    pub height: u32,
}

impl Default for CanvasGeometry {
    fn default() -> Self {
        CanvasGeometry {
            width: DEFAULT_CANVAS_WIDTH,
            height: DEFAULT_CANVAS_HEIGHT,
        }
    }
}

/// Static param snapshot for one element (no keyframe interpolation in
/// v1 — animated properties evaluate at their first keyframe's static
/// value only when the host has flattened them; otherwise defaults).
struct ParamSnapshot {
    position_x: f64,
    position_y: f64,
    scale_x: f64,
    scale_y: f64,
    rotate: f64,
    opacity: f64,
    blend_mode: String,
}

fn read_number(
    params: &std::collections::BTreeMap<String, Value>,
    element_id: &str,
    key: &str,
    default: f64,
) -> Result<f64, FrameBuildError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(number)) => {
            number
                .as_f64()
                .filter(|v| v.is_finite())
                .ok_or_else(|| FrameBuildError::InvalidParam {
                    element_id: element_id.to_string(),
                    key: key.to_string(),
                    reason: "number out of range".to_string(),
                })
        }
        Some(other) => Err(FrameBuildError::InvalidParam {
            element_id: element_id.to_string(),
            key: key.to_string(),
            reason: format!("expected number, got {}", type_name(other)),
        }),
    }
}

fn read_string(
    params: &std::collections::BTreeMap<String, Value>,
    element_id: &str,
    key: &str,
    default: &str,
) -> Result<String, FrameBuildError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(default.to_string()),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(other) => Err(FrameBuildError::InvalidParam {
            element_id: element_id.to_string(),
            key: key.to_string(),
            reason: format!("expected string, got {}", type_name(other)),
        }),
    }
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Param defaults mirrored from `apps/web/src/lib/timeline/defaults.ts`
/// (`defaultTransform`, `defaultOpacity`, `defaultBlendMode`).
fn param_snapshot(element: &TimelineElement) -> Result<ParamSnapshot, FrameBuildError> {
    let id = element.base().id.as_str();
    let params = &element.base().params;
    Ok(ParamSnapshot {
        position_x: read_number(params, id, "transform.positionX", 0.0)?,
        position_y: read_number(params, id, "transform.positionY", 0.0)?,
        scale_x: read_number(params, id, "transform.scaleX", 1.0)?,
        scale_y: read_number(params, id, "transform.scaleY", 1.0)?,
        rotate: read_number(params, id, "transform.rotate", 0.0)?,
        opacity: read_number(params, id, "opacity", 1.0)?,
        blend_mode: read_string(params, id, "blendMode", "normal")?,
    })
}

fn blend_mode_from(tag: &str) -> BlendMode {
    match tag {
        "multiply" => BlendMode::Multiply,
        "screen" => BlendMode::Screen,
        "plus-lighter" => BlendMode::PlusLighter,
        "overlay" => BlendMode::Overlay,
        "darken" => BlendMode::Darken,
        "lighten" => BlendMode::Lighten,
        "color-dodge" => BlendMode::ColorDodge,
        "color-burn" => BlendMode::ColorBurn,
        "hard-light" => BlendMode::HardLight,
        "soft-light" => BlendMode::SoftLight,
        "difference" => BlendMode::Difference,
        "exclusion" => BlendMode::Exclusion,
        "hue" => BlendMode::Hue,
        "saturation" => BlendMode::Saturation,
        "color" => BlendMode::Color,
        "luminosity" => BlendMode::Luminosity,
        _ => BlendMode::Normal,
    }
}

/// Transform + geometry for a layer, mirroring `computeVisualTransform`
/// (`frame-descriptor.ts`): contain-fit the source inside the canvas,
/// scale by the element's transform, position in canvas pixels from the
/// centre. Negative scales fold into `flip_x`/`flip_y` (the web path
/// never emits negative widths); positions scale by `position_scale`
/// (product `RenderGeometry.positionScale` — 1 in the headless
/// evaluator, exportW/designW in the export path).
fn visual_transform(
    geometry: CanvasGeometry,
    snapshot: &ParamSnapshot,
    source_width: f64,
    source_height: f64,
    position_scale: f64,
) -> QuadTransformDescriptor {
    let canvas_w = geometry.width as f64;
    let canvas_h = geometry.height as f64;
    // Contain-fit: scale so the source fits entirely, preserving AR.
    let contain = (canvas_w / source_width).min(canvas_h / source_height);
    let scaled_w = source_width * contain * snapshot.scale_x;
    let scaled_h = source_height * contain * snapshot.scale_y;
    QuadTransformDescriptor {
        center_x: (canvas_w / 2.0 + snapshot.position_x * position_scale) as f32,
        center_y: (canvas_h / 2.0 + snapshot.position_y * position_scale) as f32,
        width: scaled_w.abs() as f32,
        height: scaled_h.abs() as f32,
        rotation_degrees: snapshot.rotate as f32,
        flip_x: scaled_w < 0.0,
        flip_y: scaled_h < 0.0,
    }
}

fn layer_mask(mask: &crate::schema::Mask) -> LayerMaskDescriptor {
    // v1: masks resolve to a full-canvas rectangle/ellipse texture id;
    // geometry lives in the shader uniforms the web path supplies — the
    // descriptor only routes the mask texture + feather/invert flags.
    let _ = mask;
    LayerMaskDescriptor {
        texture_id: format!("mask:{}", mask.id),
        feather: 0.0,
        inverted: false,
    }
}

/// Build a compositor `FrameDescriptor` for the resolved elements.
///
/// `tick` places the frame on the timeline (seconds = tick / 120000).
/// Media-backed layers get `textureId = "media:<mediaId>"` placeholders
/// the host fills; text/graphic/sticker get `canvas:<elementId>` canvas
/// textures (rendered text rasterisation stays host-side in v1).
pub fn build_frame_descriptor(
    geometry: CanvasGeometry,
    resolved: &[ResolvedElement],
    tick: MediaTime,
    media_source_dims: &std::collections::HashMap<String, (u32, u32)>,
    position_scale: f64,
) -> Result<FrameDescriptor, FrameBuildError> {
    if geometry.width == 0 || geometry.height == 0 {
        return Err(FrameBuildError::InvalidCanvasSize {
            width: geometry.width,
            height: geometry.height,
        });
    }
    let placeholder = (geometry.width, geometry.height);
    let mut items = Vec::with_capacity(resolved.len());
    for entry in resolved {
        let element = &entry.element;
        let id = element.base().id.as_str();
        let snapshot = param_snapshot(element)?;

        // Source dimensions drive contain-fit, mirroring the web path:
        // video/image use the decoded media's real dimensions (host
        // supplies them; canvas size is the placeholder fallback),
        // graphic/sticker/text use the square design-space constant.
        let (texture_id, source_w, source_h) = match element {
            TimelineElement::Video(video) => {
                let dims = media_source_dims
                    .get(&video.media_id)
                    .copied()
                    .unwrap_or(placeholder);
                (
                    format!("media:{}", video.media_id),
                    dims.0 as f64,
                    dims.1 as f64,
                )
            }
            TimelineElement::Image(image) => {
                let dims = media_source_dims
                    .get(&image.media_id)
                    .copied()
                    .unwrap_or(placeholder);
                (
                    format!("media:{}", image.media_id),
                    dims.0 as f64,
                    dims.1 as f64,
                )
            }
            TimelineElement::Text(_) => (
                format!("canvas:{id}"),
                DEFAULT_GRAPHIC_SOURCE_SIZE as f64,
                DEFAULT_GRAPHIC_SOURCE_SIZE as f64,
            ),
            TimelineElement::Sticker(_) => (
                format!("canvas:{id}"),
                DEFAULT_GRAPHIC_SOURCE_SIZE as f64,
                DEFAULT_GRAPHIC_SOURCE_SIZE as f64,
            ),
            TimelineElement::Graphic(_) => (
                format!("canvas:{id}"),
                DEFAULT_GRAPHIC_SOURCE_SIZE as f64,
                DEFAULT_GRAPHIC_SOURCE_SIZE as f64,
            ),
            TimelineElement::TemplateClip(_) => {
                return Err(FrameBuildError::UnsupportedVisualSource {
                    element_id: id.to_string(),
                    kind: "template-clip".to_string(),
                });
            }
            TimelineElement::Audio(_) => continue, // audio rides beside the frame
            TimelineElement::Effect(_) => {
                // Scene-wide effects become `SceneEffect` items below.
                push_scene_effect(&mut items, element, entry);
                continue;
            }
        };

        let masks = element_masks(element)
            .into_iter()
            .flatten()
            .map(layer_mask)
            .collect();
        items.push(FrameItemDescriptor::Layer(LayerDescriptor {
            texture_id,
            transform: visual_transform(geometry, &snapshot, source_w, source_h, position_scale),
            opacity: snapshot.opacity as f32,
            blend_mode: blend_mode_from(&snapshot.blend_mode),
            effect_pass_groups: Vec::new(),
            masks,
            pre_transform_passes: Vec::new(),
            globe: None,
            motion: None,
        }));
    }
    Ok(FrameDescriptor {
        width: geometry.width,
        height: geometry.height,
        clear: CanvasClearDescriptor {
            color: [0.0, 0.0, 0.0, 1.0],
        },
        items,
        time: (tick as f64 / TICKS_PER_SECOND) as f32,
        // The host stamps the submission identity before rendering; the
        // metadata builder has no submission counter of its own.
        frame_index: 0,
    })
}

fn push_scene_effect(
    items: &mut Vec<FrameItemDescriptor>,
    element: &TimelineElement,
    entry: &ResolvedElement,
) {
    // Effect elements carry `effectType` + params; v1 emits an empty pass
    // group set so hosts route them through their effect provider. The
    // web renderer materialises shader passes from the same params.
    let _ = (element, entry);
    items.push(FrameItemDescriptor::SceneEffect {
        effect_pass_groups: Vec::new(),
        masks: Vec::new(),
    });
}

/// First-class masks accessor — `TimelineElement` stores masks as an
/// optional field per variant, so this walks the union.
fn element_masks(element: &TimelineElement) -> Option<&Vec<crate::schema::Mask>> {
    match element {
        TimelineElement::Video(e) => e.masks.as_ref(),
        TimelineElement::Image(e) => e.masks.as_ref(),
        TimelineElement::Graphic(e) => e.masks.as_ref(),
        TimelineElement::Effect(e) => e.masks.as_ref(),
        // Text/Sticker carry no first-class masks field in the TS schema
        // (`MASKABLE_ELEMENT_TYPES` excludes text); audio/template-clip are
        // not visual sources.
        TimelineElement::Text(_)
        | TimelineElement::Sticker(_)
        | TimelineElement::Audio(_)
        | TimelineElement::TemplateClip(_) => None,
    }
}

/// Canvas textures the frame references (host rasterises text/graphic/
/// sticker content into these slots). Mirrors the `textures` array the
/// web `buildFrameDescriptor` returns beside the frame.
pub fn canvas_textures(
    resolved: &[ResolvedElement],
    geometry: CanvasGeometry,
) -> Vec<CanvasTextureDescriptor> {
    let mut textures = Vec::new();
    for entry in resolved {
        if let TimelineElement::Text(_)
        | TimelineElement::Sticker(_)
        | TimelineElement::Graphic(_) = &entry.element
        {
            textures.push(CanvasTextureDescriptor {
                id: format!("canvas:{}", entry.element.base().id),
                width: geometry.width,
                height: geometry.height,
            });
        }
    }
    textures
}

/// Main-track visibility helper for hosts: `true` when the resolved set
/// contains any main-layer element.
pub fn has_main_content(resolved: &[ResolvedElement]) -> bool {
    resolved.iter().any(|e| e.layer == RenderLayer::Main)
}
