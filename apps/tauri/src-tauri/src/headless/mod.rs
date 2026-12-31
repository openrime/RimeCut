//! Tauri host binding for `rimecut-headless`
//! (docs/rimecut-refactor.md §14.3.4).
//!
//! This module hosts a single process-wide `HeadlessEngine` and
//! exposes it to the Web frontend through Tauri commands. The
//! Web-side `TauriHeadlessEngine` wraps `@tauri-apps/api::invoke`
//! against the seven command entry points here, so the same
//! `ProjectDocument` / `ProjectCommand` / `ProjectCommandResult`
//! shapes round-trip through IPC without re-authoring the state
//! machine.
//!
//! Slice 2 exposes the reference `InMemoryHeadlessEngine`; a later
//! slice will swap in a native provider registry once the Phase 2
//! provider host lands.
//!
//! IPC BOUNDARY CONSTRAINT — NEVER SHIP PIXEL BYTES.
//! `SessionRenderResult::frames` returns opaque handles into GPU
//! memory owned by this process. Pixel matrices, CPU readbacks and
//! encoded bitstreams MUST NOT cross Headless state/control responses.
//! Render/control metadata uses `enforce_ipc_quota`. Authored project state
//! (including patches) uses UTF-8 JSON in a binary `Response`: legitimate
//! documents can exceed the small control quota without containing pixels.

/// Hard cap for render/control JSON metadata, not authored project state.
const IPC_PAYLOAD_MAX_BYTES: usize = 256 * 1024;

fn enforce_ipc_quota<T>(payload: T) -> Result<T, rimecut_headless::EngineError>
where
    T: serde::Serialize,
{
    let encoded = serialize_headless_payload(&payload)?;
    if encoded.len() > IPC_PAYLOAD_MAX_BYTES {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::HostTransportError,
            format!(
                "headless payload {} bytes exceeds IPC quota {} bytes; pixel data must stay in GPU memory (docs §14.3.4)",
                encoded.len(),
                IPC_PAYLOAD_MAX_BYTES,
            ),
        )
        .with_detail("payloadBytes", encoded.len() as u64)
        .with_detail("quotaBytes", IPC_PAYLOAD_MAX_BYTES as u64));
    }
    Ok(payload)
}
/// Serialize exactly once; a committed mutation must not become a transport
/// failure merely because its complete result exceeds the control quota.
/// Serialization failures are still errors, never fabricated command results.
fn state_response<T: serde::Serialize>(
    payload: T,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    serialize_headless_payload(&payload).map(tauri::ipc::Response::new)
}

fn serialize_headless_payload<T: serde::Serialize>(
    payload: &T,
) -> Result<Vec<u8>, rimecut_headless::EngineError> {
    serde_json::to_vec(payload).map_err(|error| {
        rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::HostMessageInvalid,
            format!("failed to serialise headless payload: {error}"),
        )
    })
}

use parking_lot::Mutex;
use rimecut_headless::{
    create_in_process_readback_provider_catalog, create_timeline_engine, CapabilityDescriptor,
    ExportJob, ExportJobRequest, ExportJobStatus, ExportProgressUpdate, ExportResult,
    HeadlessEngine, HeadlessSession, InMemoryEngineOptions, InMemoryHeadlessEngine, MediaHandle,
    MediaSourceDescriptor, MediaSourceKind, ProjectCommand, ProjectCommandResult, ProjectDocument,
    RenderSurfaceDescriptor, SelectProviderRequest, SessionDescriptor, SessionOpenOptions,
    SessionRenderRequest, SessionRenderResult, SubscriptionHandle, TimelineEditCommand,
    TimelineEditResult, IN_PROCESS_READBACK_PROVIDER_ID, READBACK_CAPABILITY_ID,
};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tauri::{AppHandle, Runtime, State};

mod event_bridge;
pub mod export_audio;
mod export_driver;
pub mod export_frame;
pub mod export_output;
mod providers;
mod render_driver;
pub mod worker_provider;
use crate::native_plugins::NativePluginRegistry;
use rimecut_headless::ProviderDefinitionDescriptor;
use tauri::Emitter;

use event_bridge::EventBridge;
use providers::PlatformProviderResolver;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortablePreparedFrame {
    pub(super) frame: compositor::FrameDescriptor,
    textures: Vec<PortableTextureRecipe>,
}

/// Text recipe as authored by the portable frame adapter. The full supported
/// field set crosses IPC so the shared rasterizer can render backgrounds,
/// decoration, per-character animation and animation timing; narrowing this to
/// the legacy fixed-font fields silently drops authored text.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortableTextRecipe {
    id: String,
    width: u32,
    height: u32,
    content: String,
    font_family: String,
    font_size_px: f32,
    font_weight: String,
    font_style: String,
    text_align: String,
    letter_spacing: f32,
    line_height_px: f32,
    color: String,
    x: f32,
    y: f32,
    #[serde(default)]
    rotation_degrees: f32,
    #[serde(default = "unit_scale")]
    scale_x: f32,
    #[serde(default = "unit_scale")]
    scale_y: f32,
    #[serde(default)]
    font_bytes: Option<Vec<u8>>,
    #[serde(default)]
    background: Option<serde_json::Value>,
    #[serde(default)]
    font_size_ratio: Option<f64>,
    #[serde(default)]
    text_decoration: Option<String>,
    #[serde(default)]
    text_animation: Option<serde_json::Value>,
    #[serde(default)]
    local_time: Option<f64>,
    #[serde(default)]
    element_duration: Option<f64>,
}

fn unit_scale() -> f32 {
    1.0
}

#[derive(serde::Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum PortableTextureRecipe {
    NativeTexture {
        id: String,
        texture_id: String,
        width: u32,
        height: u32,
    },
    Lut3d {
        id: String,
        data: Vec<u8>,
        // Keep validating the wire field; this host does not use it as a cache key.
        #[serde(rename = "contentHash")]
        _content_hash: String,
    },
    AssetPath {
        id: String,
        path: String,
        width: u32,
        height: u32,
    },
    SolidColor {
        id: String,
        color: String,
        width: u32,
        height: u32,
    },
    LinearGradient {
        id: String,
        width: u32,
        height: u32,
        angle_degrees: f32,
        start_color: String,
        end_color: String,
    },
    Text(PortableTextRecipe),
    Graphic {
        id: String,
        width: u32,
        height: u32,
        definition_id: String,
        #[serde(default)]
        params: serde_json::Map<String, serde_json::Value>,
        /// Authored fields the shared `GraphicRasterRecipe` does not consume
        /// yet. They survive the boundary so a future registry parameter never
        /// needs a transport change.
        #[serde(flatten)]
        recipe: serde_json::Map<String, serde_json::Value>,
    },
    CssBackground {
        id: String,
        width: u32,
        height: u32,
        css: String,
        #[serde(flatten)]
        recipe: serde_json::Map<String, serde_json::Value>,
    },
    MaskShape {
        id: String,
        width: u32,
        height: u32,
        /// The complete authored `MaskRasterRecipe` minus the fields captured
        /// above. Keeping it flat means `transform`, `path`, `text`, stroke and
        /// every future shared-rasterizer field survive the portable boundary
        /// instead of the legacy fixed rectangle/ellipse subset.
        #[serde(flatten)]
        recipe: serde_json::Map<String, serde_json::Value>,
    },
}

#[cfg(test)]
mod portable_frame_tests {
    use super::*;

    #[test]
    fn native_texture_recipe_accepts_camel_case_wire_fields() {
        let recipe: PortableTextureRecipe = serde_json::from_value(serde_json::json!({
            "kind": "native-texture",
            "id": "layer",
            "textureId": "gpu-token",
            "width": 16,
            "height": 16
        }))
        .expect("recipe");
        assert!(matches!(
            recipe,
            PortableTextureRecipe::NativeTexture { texture_id, .. }
                if texture_id == "gpu-token"
        ));
    }

    #[test]
    fn portable_mask_recipe_preserves_the_full_shared_recipe() {
        // The authored wire object is the shared `MaskRasterRecipe` plus the
        // kind tag. Narrowing it to rectangle/ellipse fields quietly dropped
        // transforms, paths, stroke and text styling.
        let wire = serde_json::json!({
            "kind": "mask-shape",
            "id": "mask:main/a",
            "width": 120,
            "height": 80,
            "shape": "rectangle",
            "x": 10.0,
            "y": 6.0,
            "maskWidth": 40.0,
            "maskHeight": 30.0,
            "rotationDegrees": 15.0,
            "scale": 1.5,
            "transform": {
                "centerX": 60.0,
                "centerY": 40.0,
                "width": 40.0,
                "height": 30.0,
                "rotationDegrees": 15.0,
                "flipX": false,
                "flipY": true
            },
            "strokeWidth": 2.0,
            "strokeColor": "#ff0000",
            "strokeAlign": "inside",
            "strokeOnly": false
        });
        let recipe: PortableTextureRecipe = serde_json::from_value(wire).expect("recipe");
        let PortableTextureRecipe::MaskShape {
            id,
            width,
            height,
            recipe,
        } = recipe
        else {
            panic!("mask recipe")
        };
        assert_eq!(id, "mask:main/a");
        assert_eq!(
            recipe.get("transform").and_then(|value| value.get("flipY")),
            Some(&serde_json::json!(true))
        );
        assert_eq!(
            recipe.get("strokeColor"),
            Some(&serde_json::json!("#ff0000"))
        );
        assert_eq!(recipe.get("scale"), Some(&serde_json::json!(1.5)));
        let complete = portable_mask_recipe_json(width, height, recipe).expect("recipe json");
        assert_eq!(complete["width"], serde_json::json!(120));
        assert_eq!(complete["height"], serde_json::json!(80));
        assert_eq!(complete["transform"]["width"], serde_json::json!(40.0));
        let rgba = compositor::TextureRasterizer::rasterize_mask_json(&complete.to_string())
            .expect("shared rasterizer");
        assert_eq!(
            rgba.len(),
            120 * 80 * 4,
            "a transformed mask composites by canvas size, not the local quad"
        );
        assert!(opaque_pixels(&rgba) > 0, "the authored quad paints pixels");
    }

    #[test]
    fn portable_mask_recipe_keeps_legacy_flat_fields_and_freeform_paths() {
        let legacy: PortableTextureRecipe = serde_json::from_value(serde_json::json!({
            "kind": "mask-shape",
            "id": "mask:legacy",
            "width": 5,
            "height": 5,
            "shape": "ellipse",
            "x": 2.0,
            "y": 2.0,
            "maskWidth": 4.0,
            "maskHeight": 4.0
        }))
        .expect("legacy recipe");
        let PortableTextureRecipe::MaskShape { recipe, .. } = legacy else {
            panic!("mask recipe")
        };
        assert_eq!(recipe.get("maskWidth"), Some(&serde_json::json!(4.0)));
        assert_eq!(recipe.get("maskHeight"), Some(&serde_json::json!(4.0)));

        let freeform: PortableTextureRecipe = serde_json::from_value(serde_json::json!({
            "kind": "mask-shape",
            "id": "mask:freeform",
            "width": 32,
            "height": 32,
            "shape": "freeform",
            "path": [{"x": 0.0, "y": 0.0}, {"x": 16.0, "y": 0.0}, {"x": 16.0, "y": 16.0}],
            "closed": true
        }))
        .expect("freeform recipe");
        let PortableTextureRecipe::MaskShape {
            recipe,
            width,
            height,
            ..
        } = freeform
        else {
            panic!("mask recipe")
        };
        let complete = portable_mask_recipe_json(width, height, recipe).expect("recipe json");
        assert_eq!(complete["path"][2]["y"], serde_json::json!(16.0));
        assert_eq!(complete["closed"], serde_json::json!(true));
        let rgba = compositor::TextureRasterizer::rasterize_mask_json(&complete.to_string())
            .expect("freeform rasterizes");
        assert!(opaque_pixels(&rgba) > 0);
    }

    #[test]
    fn portable_mask_recipe_rejects_provider_matte_bytes() {
        for wire in [
            serde_json::json!({
                "kind": "mask-shape",
                "id": "mask:pixel",
                "width": 8,
                "height": 8,
                "shape": "pixelmask"
            }),
            serde_json::json!({
                "kind": "mask-shape",
                "id": "mask:matte",
                "width": 8,
                "height": 8,
                "shape": "rectangle",
                "matteTextureId": "provider-matte"
            }),
        ] {
            let PortableTextureRecipe::MaskShape {
                width,
                height,
                recipe,
                ..
            } = serde_json::from_value(wire).expect("recipe")
            else {
                panic!("mask recipe")
            };
            let error = portable_mask_recipe_json(width, height, recipe)
                .expect_err("matte bytes cannot cross IPC");
            assert_eq!(
                error.code,
                rimecut_headless::EngineErrorCode::HostUnsupported
            );
            assert_eq!(
                error
                    .detail
                    .get("capability")
                    .and_then(|value| value.as_str()),
                Some("mask-pixelmask")
            );
        }
    }

    #[test]
    fn portable_graphic_recipe_renders_through_the_shared_rasterizer() {
        let wire = serde_json::json!({
            "kind": "graphic",
            "id": "source:main/graphic:0:graphic",
            "width": 64,
            "height": 64,
            "definitionId": "star",
            "params": {
                "fill": "#ff0000",
                "points": 5,
                "depth": 60,
                "stroke": "#00ff00",
                "strokeWidth": 2,
                "futureParam": {"keep": [1, 2]}
            },
            "futureField": {"authored": true}
        });
        let PortableTextureRecipe::Graphic {
            id,
            width,
            height,
            definition_id,
            params,
            recipe,
        } = serde_json::from_value(wire.clone()).expect("graphic recipe")
        else {
            panic!("graphic recipe")
        };
        assert_eq!(id, "source:main/graphic:0:graphic");
        assert_eq!(definition_id, "star");
        let complete = portable_graphic_recipe_json(width, height, definition_id, params, recipe)
            .expect("recipe json");
        assert_eq!(complete["width"], serde_json::json!(64));
        assert_eq!(complete["height"], serde_json::json!(64));
        assert_eq!(complete["definitionId"], serde_json::json!("star"));
        // Extensible authored data is not narrowed by the transport.
        assert_eq!(
            complete["params"]["futureParam"]["keep"][1],
            serde_json::json!(2)
        );
        assert_eq!(complete["futureField"]["authored"], serde_json::json!(true));
        let rgba = compositor::TextureRasterizer::rasterize_recipe_json(&complete.to_string())
            .expect("shared rasterizer");
        assert_eq!(rgba.len(), 64 * 64 * 4);
        assert!(opaque_pixels(&rgba) > 0, "the graphic paints pixels");
        // Materializing through the portable helper loses no field: the
        // rasterizer output is identical to the authored wire recipe.
        assert_eq!(
            rgba,
            compositor::TextureRasterizer::rasterize_recipe_json(&wire.to_string())
                .expect("authored wire recipe")
        );
    }

    #[test]
    fn portable_graphic_unknown_shape_fails_in_the_shared_rasterizer() {
        let PortableTextureRecipe::Graphic {
            width,
            height,
            definition_id,
            params,
            recipe,
            ..
        } = serde_json::from_value(serde_json::json!({
            "kind": "graphic",
            "id": "source:clip:0:graphic",
            "width": 8,
            "height": 8,
            "definitionId": "future-shape",
            "params": {}
        }))
        .expect("graphic recipe")
        else {
            panic!("graphic recipe")
        };
        let complete = portable_graphic_recipe_json(width, height, definition_id, params, recipe)
            .expect("recipe json");
        let error = compositor::TextureRasterizer::rasterize_recipe_json(&complete.to_string())
            .expect_err("an unknown shape must fail, not paint an approximation");
        assert!(error.contains("unsupported native graphic definition"));
    }

    #[test]
    fn portable_css_background_recipe_renders_through_the_shared_rasterizer() {
        let wire = serde_json::json!({
            "kind": "css-background",
            "id": "background:",
            "width": 16,
            "height": 8,
            "css": "linear-gradient(90deg, #ff0000 0%, #0000ff 100%)",
            "futureField": ["kept"]
        });
        let PortableTextureRecipe::CssBackground {
            width,
            height,
            css,
            recipe,
            ..
        } = serde_json::from_value(wire.clone()).expect("css recipe")
        else {
            panic!("css recipe")
        };
        let complete =
            portable_css_background_recipe_json(width, height, css, recipe).expect("recipe json");
        assert_eq!(complete["width"], serde_json::json!(16));
        assert_eq!(complete["height"], serde_json::json!(8));
        assert_eq!(
            complete["css"],
            serde_json::json!("linear-gradient(90deg, #ff0000 0%, #0000ff 100%)")
        );
        assert_eq!(complete["futureField"][0], serde_json::json!("kept"));
        let rgba = compositor::TextureRasterizer::rasterize_recipe_json(&complete.to_string())
            .expect("shared rasterizer");
        assert_eq!(rgba.len(), 16 * 8 * 4);
        // The gradient is evaluated by the shared parser: the left edge is the
        // red endpoint and the right edge the blue endpoint.
        assert!(rgba[0] > 200 && rgba[2] < 60);
        assert!(rgba[15 * 4] < 60 && rgba[15 * 4 + 2] > 200);
        assert_eq!(
            rgba,
            compositor::TextureRasterizer::rasterize_recipe_json(&wire.to_string())
                .expect("authored wire recipe")
        );
    }

    #[test]
    fn portable_texture_union_rejects_an_unknown_kind() {
        let error = serde_json::from_value::<PortableTextureRecipe>(serde_json::json!({
            "kind": "future-recipe",
            "id": "unknown",
            "width": 8,
            "height": 8
        }))
        .err()
        .expect("unknown recipe kinds must not deserialize silently");
        assert!(error.to_string().contains("future-recipe"));
    }

    const TEST_FONT: &[u8] =
        include_bytes!("../../../../../rust/crates/compositor/tests/fixtures/NotoSans-Regular.ttf");

    fn rasterize_portable_text(value: &serde_json::Value) -> Vec<u8> {
        let font = compositor::RasterizerFont::from_bytes(TEST_FONT).expect("test font");
        compositor::TextureRasterizer::rasterize_recipe_with_resources(
            &value.to_string(),
            None,
            Some(&font),
        )
        .expect("shared rasterizer")
    }

    fn opaque_pixels(rgba: &[u8]) -> usize {
        rgba.chunks_exact(4).filter(|pixel| pixel[3] > 0).count()
    }

    #[test]
    fn portable_text_recipe_renders_background_decoration_and_animation() {
        let recipe: PortableTextureRecipe = serde_json::from_value(serde_json::json!({
            "kind": "text",
            "id": "recipe:text",
            "width": 96,
            "height": 48,
            "content": "Hi",
            "fontFamily": "Arial",
            "fontSizePx": 20.0,
            "fontWeight": "normal",
            "fontStyle": "italic",
            "textAlign": "center",
            "letterSpacing": 0.0,
            "lineHeightPx": 24.0,
            "color": "#ffffff",
            "x": 48.0,
            "y": 24.0,
            "background": {
                "enabled": true,
                "color": "#102030",
                "paddingX": 12.0,
                "paddingY": 8.0,
                "offsetX": 0.0,
                "offsetY": 0.0,
                "cornerRadius": 4.0
            },
            "textDecoration": "underline",
            "textAnimation": {
                "entrance": {
                    "type": "fade-per-char",
                    "duration": 480.0,
                    "stagger": 0.0,
                    "unit": "character",
                    "easing": [0.0, 0.0, 1.0, 1.0]
                }
            },
            "localTime": 0.0,
            "elementDuration": 480.0
        }))
        .expect("recipe");
        let PortableTextureRecipe::Text(text) = recipe else {
            panic!("text recipe")
        };
        let complete = portable_text_recipe_json(&text);
        assert!(
            complete.get("id").is_none(),
            "the runtime upload id never enters the rasterizer recipe"
        );
        let with_extras = rasterize_portable_text(&complete);
        assert_eq!(with_extras.len(), 96 * 48 * 4);
        assert!(
            with_extras
                .chunks_exact(4)
                .any(|pixel| pixel == [0x10u8, 0x20, 0x30, 0xff].as_slice()),
            "the portable background paints its authored color"
        );

        let mut plain = complete.clone();
        let plain = plain.as_object_mut().expect("recipe object");
        plain.remove("background");
        plain.remove("textDecoration");
        plain.remove("textAnimation");
        plain.remove("localTime");
        plain.remove("elementDuration");
        let plain_pixels = rasterize_portable_text(&serde_json::Value::Object(plain.clone()));

        let mut underlined = plain.clone();
        underlined.insert("textDecoration".into(), serde_json::json!("underline"));
        assert_ne!(
            rasterize_portable_text(&serde_json::Value::Object(underlined)),
            plain_pixels,
            "the portable text decoration paints pixels"
        );

        let mut animated = plain.clone();
        animated.insert("textAnimation".into(), complete["textAnimation"].clone());
        animated.insert("elementDuration".into(), serde_json::json!(480.0));
        animated.insert("localTime".into(), serde_json::json!(0.0));
        let at_start = rasterize_portable_text(&serde_json::Value::Object(animated.clone()));
        animated.insert("localTime".into(), serde_json::json!(480.0));
        let at_end = rasterize_portable_text(&serde_json::Value::Object(animated));
        assert!(
            opaque_pixels(&at_start) < opaque_pixels(&at_end),
            "portable animation timing reaches the shared rasterizer"
        );
    }

    fn portable_text(rotation_degrees: f32, scale: f32, font_style: &str) -> PortableTextRecipe {
        PortableTextRecipe {
            id: "recipe:text".into(),
            width: 96,
            height: 48,
            content: "Hi".into(),
            font_family: "Arial".into(),
            font_size_px: 20.0,
            font_weight: "normal".into(),
            font_style: font_style.into(),
            text_align: "center".into(),
            letter_spacing: 0.0,
            line_height_px: 24.0,
            color: "#ffffff".into(),
            x: 48.0,
            y: 24.0,
            rotation_degrees,
            scale_x: scale,
            scale_y: scale,
            font_bytes: None,
            background: None,
            font_size_ratio: None,
            text_decoration: None,
            text_animation: None,
            local_time: None,
            element_duration: None,
        }
    }

    #[test]
    fn portable_text_accepts_face_styles_but_rejects_texture_transforms() {
        validate_portable_text(&portable_text(0.0, 1.0, "italic"))
            .expect("the shared font resolver supports italic/oblique faces");
        for (rotation, scale) in [(45.0, 1.0), (0.0, 2.0)] {
            let error = validate_portable_text(&portable_text(rotation, scale, "normal"))
                .expect_err("texture-level transform is not a rasterizer feature");
            assert_eq!(
                error.code,
                rimecut_headless::EngineErrorCode::HostUnsupported
            );
        }
    }
}

/// The shared rasterizer has no texture-level transform: the layer quad owns
/// rotation and scale for native frames. Authored transform values would be
/// silently ignored, so they are rejected explicitly instead. Font style is
/// not a transform: the shared font resolver selects or shears the actual
/// face, so italic/oblique render correctly.
fn validate_portable_text(
    recipe: &PortableTextRecipe,
) -> Result<(), rimecut_headless::EngineError> {
    if recipe.rotation_degrees != 0.0 || recipe.scale_x != 1.0 || recipe.scale_y != 1.0 {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::HostUnsupported,
            "native text recipe contains an uncertified texture-level transform",
        ));
    }
    Ok(())
}

/// Encode the portable text texture for the shared rasterizer. Base layout
/// fields plus every rich-text extension the rasterizer supports cross the
/// boundary; the runtime upload id does not, because it is not recipe data.
fn portable_text_recipe_json(recipe: &PortableTextRecipe) -> serde_json::Value {
    let mut value = serde_json::json!({
        "kind": "text",
        "width": recipe.width,
        "height": recipe.height,
        "content": recipe.content,
        "fontFamily": recipe.font_family,
        "fontSizePx": recipe.font_size_px,
        "fontWeight": recipe.font_weight,
        "fontStyle": recipe.font_style,
        "textAlign": recipe.text_align,
        "letterSpacing": recipe.letter_spacing,
        "lineHeightPx": recipe.line_height_px,
        "color": recipe.color,
        "x": recipe.x,
        "y": recipe.y,
    });
    let object = value.as_object_mut().expect("text recipe object");
    if let Some(background) = recipe.background.as_ref() {
        object.insert("background".into(), background.clone());
    }
    if let Some(ratio) = recipe.font_size_ratio {
        object.insert("fontSizeRatio".into(), serde_json::json!(ratio));
    }
    if let Some(decoration) = recipe.text_decoration.as_ref() {
        object.insert("textDecoration".into(), serde_json::json!(decoration));
    }
    if let Some(animation) = recipe.text_animation.as_ref() {
        object.insert("textAnimation".into(), animation.clone());
    }
    if let Some(local_time) = recipe.local_time {
        object.insert("localTime".into(), serde_json::json!(local_time));
    }
    if let Some(duration) = recipe.element_duration {
        object.insert("elementDuration".into(), serde_json::json!(duration));
    }
    value
}

/// Materialize the portable mask recipe exactly as authored for the shared
/// rasterizer. `width`/`height` are the canvas dimensions the finished mask is
/// uploaded at; every other field (`transform`, `path`, `text`, stroke,
/// matte size) passes through untouched.
///
/// Pixel-mask mattes are provider-owned bytes that never cross IPC, so the
/// portable boundary refuses them instead of rasterizing an approximation.
fn portable_mask_recipe_json(
    width: u32,
    height: u32,
    recipe: serde_json::Map<String, serde_json::Value>,
) -> Result<serde_json::Value, rimecut_headless::EngineError> {
    let shape = recipe
        .get("shape")
        .and_then(serde_json::Value::as_str)
        .filter(|shape| !shape.is_empty())
        .ok_or_else(|| {
            rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::HostMessageInvalid,
                "portable mask-shape recipe is missing its shape",
            )
        })?;
    if shape == "pixelmask"
        || recipe
            .get("matteTextureId")
            .is_some_and(|value| !value.is_null())
    {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::HostUnsupported,
            "portable mask-shape cannot carry pixel-mask matte bytes; the provider matte never crosses IPC",
        )
        .with_detail("capability", "mask-pixelmask")
        .with_detail("shape", shape.to_owned()));
    }
    if width == 0 || height == 0 {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::HostMessageInvalid,
            "portable mask-shape recipe has zero canvas dimensions",
        ));
    }
    let mut full = recipe;
    full.insert("width".into(), serde_json::Value::from(width));
    full.insert("height".into(), serde_json::Value::from(height));
    Ok(serde_json::Value::Object(full))
}

/// Materialize a portable public graphic at exactly the upload dimensions.
/// The shared rasterizer owns every shape, gradient and stroke computation;
/// authored fields it does not know yet pass through untouched.
fn portable_graphic_recipe_json(
    width: u32,
    height: u32,
    definition_id: String,
    params: serde_json::Map<String, serde_json::Value>,
    recipe: serde_json::Map<String, serde_json::Value>,
) -> Result<serde_json::Value, rimecut_headless::EngineError> {
    if width == 0 || height == 0 {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::HostMessageInvalid,
            "portable graphic recipe has zero canvas dimensions",
        ));
    }
    let mut full = recipe;
    full.insert("kind".into(), serde_json::Value::from("graphic"));
    full.insert("width".into(), serde_json::Value::from(width));
    full.insert("height".into(), serde_json::Value::from(height));
    full.insert(
        "definitionId".into(),
        serde_json::Value::from(definition_id),
    );
    full.insert("params".into(), serde_json::Value::Object(params));
    Ok(serde_json::Value::Object(full))
}

/// Materialize a portable CSS background at exactly the upload dimensions. The
/// shared background parser evaluates the CSS; no host-side color fallback is
/// attempted, so gradients, images and multi-layer backgrounds stay identical.
fn portable_css_background_recipe_json(
    width: u32,
    height: u32,
    css: String,
    recipe: serde_json::Map<String, serde_json::Value>,
) -> Result<serde_json::Value, rimecut_headless::EngineError> {
    if width == 0 || height == 0 {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::HostMessageInvalid,
            "portable css-background recipe has zero canvas dimensions",
        ));
    }
    let mut full = recipe;
    full.insert("kind".into(), serde_json::Value::from("css-background"));
    full.insert("width".into(), serde_json::Value::from(width));
    full.insert("height".into(), serde_json::Value::from(height));
    full.insert("css".into(), serde_json::Value::from(css));
    Ok(serde_json::Value::Object(full))
}

fn materialize_portable_frame(
    state: &crate::rendering::state::RenderState,
    payload: &serde_json::Value,
) -> Result<compositor::FrameDescriptor, rimecut_headless::EngineError> {
    let prepared: PortablePreparedFrame =
        serde::Deserialize::deserialize(payload).map_err(|error| {
            rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::HostMessageInvalid,
                format!("invalid portable frame payload: {error}"),
            )
        })?;
    materialize_portable_frame_from_prepared(state, prepared).map(|(frame, _)| frame)
}

pub(super) fn materialize_portable_frame_from_prepared(
    state: &crate::rendering::state::RenderState,
    prepared: PortablePreparedFrame,
) -> Result<(compositor::FrameDescriptor, Vec<String>), rimecut_headless::EngineError> {
    let mut uploaded_ids = Vec::new();
    for texture in prepared.textures {
        match texture {
            PortableTextureRecipe::NativeTexture {
                id,
                texture_id,
                width,
                height,
            } => {
                let _ = (id, texture_id, width, height);
            }
            PortableTextureRecipe::Lut3d { id, data, .. } => {
                crate::rendering::commands::upload_lut3d_asset(state, id.clone(), &data).map_err(
                    |error| {
                        rimecut_headless::EngineError::new(
                            rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                            error,
                        )
                    },
                )?;
                uploaded_ids.push(id);
            }
            PortableTextureRecipe::AssetPath {
                id,
                path,
                width,
                height,
            } => {
                let _ = (width, height);
                let resolved_path = if let Some(auth) = state.authorized_paths.lock().clone() {
                    let authorized = auth
                        .require_read_registered(std::path::Path::new(&path))
                        .map_err(|error| {
                            rimecut_headless::EngineError::new(
                                rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                                error,
                            )
                        })?;
                    crate::authorized_paths::plain_display_path(&authorized)
                } else {
                    path
                };
                crate::rendering::commands::load_image_texture(state, id.clone(), resolved_path)
                    .map_err(|error| {
                        rimecut_headless::EngineError::new(
                            rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                            error,
                        )
                    })?;
                uploaded_ids.push(id);
            }
            PortableTextureRecipe::SolidColor {
                id,
                color,
                width,
                height,
            } => {
                crate::rendering::commands::upload_solid_color_texture(
                    state,
                    id.clone(),
                    &color,
                    width,
                    height,
                )
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        error,
                    )
                })?;
                uploaded_ids.push(id);
            }
            PortableTextureRecipe::LinearGradient {
                id,
                width,
                height,
                angle_degrees,
                start_color,
                end_color,
            } => {
                crate::rendering::commands::upload_linear_gradient_texture(
                    state,
                    id.clone(),
                    width,
                    height,
                    angle_degrees,
                    &start_color,
                    &end_color,
                )
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        error,
                    )
                })?;
                uploaded_ids.push(id);
            }
            PortableTextureRecipe::Graphic {
                id,
                width,
                height,
                definition_id,
                params,
                recipe,
            } => {
                crate::rendering::commands::upload_recipe_texture(
                    state,
                    id.clone(),
                    &portable_graphic_recipe_json(width, height, definition_id, params, recipe)?
                        .to_string(),
                )
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        error,
                    )
                })?;
                uploaded_ids.push(id);
            }
            PortableTextureRecipe::CssBackground {
                id,
                width,
                height,
                css,
                recipe,
            } => {
                crate::rendering::commands::upload_recipe_texture(
                    state,
                    id.clone(),
                    &portable_css_background_recipe_json(width, height, css, recipe)?.to_string(),
                )
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        error,
                    )
                })?;
                uploaded_ids.push(id);
            }
            PortableTextureRecipe::MaskShape {
                id,
                width,
                height,
                recipe,
            } => {
                crate::rendering::commands::upload_mask_recipe_texture(
                    state,
                    id.clone(),
                    &portable_mask_recipe_json(width, height, recipe)?.to_string(),
                    None,
                )
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        error,
                    )
                })?;
                uploaded_ids.push(id);
            }
            PortableTextureRecipe::Text(recipe) => {
                validate_portable_text(&recipe)?;
                crate::rendering::commands::upload_recipe_texture_with_font(
                    state,
                    recipe.id.clone(),
                    &portable_text_recipe_json(&recipe).to_string(),
                    recipe.font_bytes.as_deref(),
                )
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        error,
                    )
                })?;
                uploaded_ids.push(recipe.id);
            }
        }
    }
    Ok((prepared.frame, uploaded_ids))
}
fn frame_belongs_to_session(owner: Option<&String>, session_id: &str) -> bool {
    owner.is_some_and(|owner| owner == session_id)
}

/// One completed native `pool` export whose bytes are staged in the
/// app-owned export root. The transport reads exactly `path` (bounded ranges),
/// commits it to `OPFSAdapter(directory).set(key, ...)`, verifies
/// `byteLength`, and only then reports success. `headless_export_stage_release`
/// removes the staged file.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportStage {
    pub job_id: String,
    pub path: String,
    pub byte_length: u64,
    pub directory: String,
    pub key: String,
}

/// Claim on an export job id held while `session.export` builds the core job.
/// Dropping it without `commit` releases the id, so a rejected start (invalid
/// request, provider fallback, missing session) never leaves an orphan that
/// hides a later retry.
struct ExportJobReservation<'a> {
    runtime: &'a HeadlessRuntime,
    job_id: Option<String>,
}

impl ExportJobReservation<'_> {
    fn commit(
        mut self,
        job: Arc<dyn ExportJob>,
        session_id: &str,
    ) -> Result<(), rimecut_headless::EngineError> {
        let job_id = self
            .job_id
            .take()
            .expect("reservation is committed exactly once");
        let mut reservations = self.runtime.export_reservations.lock();
        let mut jobs = self.runtime.export_jobs.lock();
        if !reservations.remove(&job_id) {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::ExportFailed,
                format!("export job reservation was lost: {job_id}"),
            ));
        }
        jobs.insert(job_id.clone(), job);
        self.runtime
            .export_job_sessions
            .lock()
            .insert(job_id, session_id.to_owned());
        Ok(())
    }
}

impl Drop for ExportJobReservation<'_> {
    fn drop(&mut self) {
        if let Some(job_id) = self.job_id.take() {
            self.runtime.export_reservations.lock().remove(&job_id);
        }
    }
}

#[derive(Default)]
struct WebviewSessions {
    generation: u64,
    sessions: HashSet<String>,
}

#[derive(Clone)]
enum NativeMediaCloser {
    Registry(Arc<Mutex<Option<Arc<NativePluginRegistry>>>>),
    #[cfg(test)]
    Test(Arc<dyn Fn(&str, &str) -> Result<(), String> + Send + Sync>),
}

async fn retire_session_native_media(
    media_owners: &Arc<Mutex<HashMap<String, (String, String)>>>,
    render_state: &Arc<Mutex<Option<crate::rendering::state::RenderState>>>,
    media_closer: &NativeMediaCloser,
    session_id: &str,
    filter_plugin_id: Option<&str>,
    allow_detached_registry_drop: bool,
) -> Result<(), rimecut_headless::EngineError> {
    let prefix = format!("{session_id}:");
    let native_media: Vec<(String, String, String)> = {
        let owners = media_owners.lock();
        owners
            .iter()
            .filter(|(key, (plugin_id, _))| {
                key.starts_with(&prefix)
                    && filter_plugin_id.is_none_or(|expected| plugin_id == expected)
            })
            .map(|(key, (plugin_id, media_id))| (key.clone(), plugin_id.clone(), media_id.clone()))
            .collect()
    };
    if native_media.is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    if let Some(state) = render_state.lock().as_ref() {
        for (_, _, native_media_id) in &native_media {
            let rear_alias = format!("{native_media_id}:rear");
            for alias in [native_media_id.as_str(), rear_alias.as_str()] {
                state
                    .windows_publications
                    .discard_texture(&format!("video:{alias}:frame"));
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = render_state;
    let remove_if_matching = |owner_key: &str, plugin_id: &str, media_id: &str| {
        let mut owners = media_owners.lock();
        if owners
            .get(owner_key)
            .is_some_and(|(cur_plugin, cur_media)| cur_plugin == plugin_id && cur_media == media_id)
        {
            owners.remove(owner_key);
        }
    };
    let mut first_error: Option<rimecut_headless::EngineError> = None;
    match media_closer {
        NativeMediaCloser::Registry(native_registry) => {
            let registry = native_registry.lock().clone();
            if let Some(registry) = registry {
                for (owner_key, plugin_id, media_id) in native_media {
                    match registry
                        .invoke(
                            &plugin_id,
                            "media_close",
                            serde_json::json!({ "mediaId": media_id }),
                        )
                        .await
                    {
                        Ok(_) => remove_if_matching(&owner_key, &plugin_id, &media_id),
                        Err(error) => {
                            let err = rimecut_headless::EngineError::new(
                                rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                                format!("native media close failed: {error}"),
                            )
                            .with_detail("pluginId", plugin_id)
                            .with_detail("mediaId", media_id);
                            first_error.get_or_insert(err);
                        }
                    }
                }
            } else if allow_detached_registry_drop {
                for (owner_key, plugin_id, media_id) in native_media {
                    remove_if_matching(&owner_key, &plugin_id, &media_id);
                }
            } else {
                return Err(rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ProviderUnavailable,
                    "native media close requires the loaded native-codec plugin registry",
                ));
            }
        }
        #[cfg(test)]
        NativeMediaCloser::Test(closer) => {
            for (owner_key, plugin_id, media_id) in native_media {
                match closer(&plugin_id, &media_id) {
                    Ok(()) => remove_if_matching(&owner_key, &plugin_id, &media_id),
                    Err(error) => {
                        let err = rimecut_headless::EngineError::new(
                            rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                            format!("native media close failed: {error}"),
                        )
                        .with_detail("pluginId", plugin_id)
                        .with_detail("mediaId", media_id);
                        first_error.get_or_insert(err);
                    }
                }
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

struct HeadlessNativeLeaseHooks {
    media_owners: Arc<Mutex<HashMap<String, (String, String)>>>,
    native_registry: Arc<Mutex<Option<Arc<NativePluginRegistry>>>>,
    media_closer: NativeMediaCloser,
    render_state: Arc<Mutex<Option<crate::rendering::state::RenderState>>>,
    render_driver: Arc<render_driver::NativeSessionRenderDriver>,
}

impl providers::NativeLeaseResourceHooks for HeadlessNativeLeaseHooks {
    fn drain_native_lease<'a>(
        &'a self,
        session_id: &'a str,
        capability: &'a str,
        provider_id: &'a str,
        _lease_generation: u64,
    ) -> rimecut_headless::BoxedFuture<'a, ()> {
        Box::pin(async move {
            if capability == providers::PUBLIC_CODEC_CAPABILITY_ID {
                let plugin_id =
                    self.native_registry.lock().as_ref().and_then(|registry| {
                        registry.resolve_codec_plugin_id(Some(provider_id)).ok()
                    });
                retire_session_native_media(
                    &self.media_owners,
                    &self.render_state,
                    &self.media_closer,
                    session_id,
                    plugin_id.as_deref(),
                    false,
                )
                .await?;
            }
            self.render_driver
                .drain_provider_resources(session_id, capability, provider_id)
                .await?;
            Ok(())
        })
    }
}

pub struct HeadlessRuntime {
    engine: InMemoryHeadlessEngine,
    provider_catalog: Arc<rimecut_headless::ProviderCatalog>,
    resolver: PlatformProviderResolver,
    export_host: Arc<export_driver::NativeExportHost>,
    native_registry: Arc<Mutex<Option<Arc<NativePluginRegistry>>>>,
    media_closer: NativeMediaCloser,
    render_state: Arc<Mutex<Option<crate::rendering::state::RenderState>>>,
    render_driver: Arc<render_driver::NativeSessionRenderDriver>,
    sessions: Mutex<HashMap<String, Arc<dyn HeadlessSession>>>,
    webview_sessions: Mutex<HashMap<String, WebviewSessions>>,
    subscriptions: Mutex<HashMap<String, SubscriptionHandle>>,
    media_owners: Arc<Mutex<HashMap<String, (String, String)>>>,
    export_jobs: Mutex<HashMap<String, Arc<dyn ExportJob>>>,
    /// Job ids claimed by an in-flight `export_start`. A reservation is taken
    /// before the session factory runs, so two concurrent starts of one id can
    /// never both reach the insert.
    export_reservations: Mutex<HashSet<String>>,
    /// Job id -> owning session. `dispose` needs it to drain that session's
    /// jobs before host media sources and decoders disappear.
    export_job_sessions: Mutex<HashMap<String, String>>,
    /// Completed native `pool` jobs whose staged bytes still have to be
    /// committed to browser OPFS by the transport.
    export_stages: Mutex<HashMap<String, ExportStage>>,
    export_progress: Mutex<HashMap<String, Arc<Mutex<Option<ExportProgressUpdate>>>>>,
    export_progress_subscriptions: Mutex<HashMap<String, SubscriptionHandle>>,
    frame_owners: Mutex<HashMap<String, String>>,
    events: Arc<EventBridge>,
    pub(crate) worker_bridge: Arc<worker_provider::WorkerProviderBridge>,
    pub(crate) export_audio_bridge: Arc<export_audio::ExportAudioBridge>,
    pub(crate) export_frame_bridge: Arc<export_frame::ExportFrameBridge>,
    pub(crate) byte_export_sinks: Arc<export_output::ByteExportSinkRegistry>,
    authorized_paths: Arc<Mutex<Option<crate::authorized_paths::AuthorizedPathRegistry>>>,
}
fn should_preopen_native_codec_media(source: &MediaSourceDescriptor) -> bool {
    if matches!(
        source.kind,
        MediaSourceKind::Pool | MediaSourceKind::RemoteUrl
    ) {
        return false;
    }
    if source
        .locator
        .starts_with(crate::recording::RECORDING_PREFIX)
    {
        return false;
    }
    if let Some(mime) = source.mime_type.as_deref() {
        let normalized = mime.trim().to_ascii_lowercase();
        if normalized.starts_with("image/") || normalized.starts_with("audio/") {
            return false;
        }
    }
    if let Some(media_type) = source
        .telemetry
        .as_ref()
        .and_then(|telemetry| telemetry.get("type"))
        .and_then(serde_json::Value::as_str)
    {
        if media_type != "video" {
            return false;
        }
    }
    true
}

impl HeadlessRuntime {
    pub fn new() -> Result<Self, rimecut_headless::EngineError> {
        let provider_catalog = Arc::new(create_in_process_readback_provider_catalog(
            IPC_PAYLOAD_MAX_BYTES as u64,
        )?);
        let worker_bridge = Arc::new(worker_provider::WorkerProviderBridge::default());
        providers::register_host_runtime_providers(
            &provider_catalog,
            worker_bridge.clone(),
            providers::WEB_CODEC_PROVIDER_ID,
            current_platform(),
            "web",
        )?;
        let capabilities = vec![CapabilityDescriptor {
            capability: READBACK_CAPABILITY_ID.into(),
            providers: vec![IN_PROCESS_READBACK_PROVIDER_ID.into()],
        }];
        let export_host = Arc::new(export_driver::NativeExportHost::new());
        let export_audio_bridge = export_host.audio_bridge();
        let export_frame_bridge = export_host.frame_bridge();
        let render_driver = Arc::new(render_driver::NativeSessionRenderDriver::new(
            export_host.clone(),
        ));
        let native_registry = export_host.registry_handle();
        let render_state = export_host.render_state_handle();
        let export_driver_factory = Some(export_driver::factory(
            export_host.clone(),
            native_provider_id(),
        ));
        Ok(Self {
            engine: create_timeline_engine(InMemoryEngineOptions {
                capabilities,
                platform: Some(current_platform().into()),
                provider_catalog: Some(provider_catalog.clone()),
                public_fallback: HashMap::from([
                    (
                        providers::PUBLIC_CODEC_CAPABILITY_ID.into(),
                        providers::WEB_CODEC_PROVIDER_ID.into(),
                    ),
                    (
                        providers::PUBLIC_GPU_CAPABILITY_ID.into(),
                        providers::WEB_GPU_PROVIDER_ID.into(),
                    ),
                ]),
                render_driver: Some(render_driver.clone()),
                export_driver_factory,
                ..Default::default()
            }),
            provider_catalog,
            resolver: PlatformProviderResolver,
            export_host,
            media_closer: NativeMediaCloser::Registry(native_registry.clone()),
            native_registry,
            render_state,
            render_driver,
            sessions: Mutex::new(HashMap::new()),
            webview_sessions: Mutex::new(HashMap::new()),
            subscriptions: Mutex::new(HashMap::new()),
            media_owners: Arc::new(Mutex::new(HashMap::new())),
            export_jobs: Mutex::new(HashMap::new()),
            export_reservations: Mutex::new(HashSet::new()),
            export_job_sessions: Mutex::new(HashMap::new()),
            export_stages: Mutex::new(HashMap::new()),
            export_progress: Mutex::new(HashMap::new()),
            export_progress_subscriptions: Mutex::new(HashMap::new()),
            frame_owners: Mutex::new(HashMap::new()),
            events: Arc::new(EventBridge::default()),
            worker_bridge,
            export_audio_bridge,
            export_frame_bridge,
            byte_export_sinks: Arc::new(export_output::ByteExportSinkRegistry::default()),
            authorized_paths: Arc::new(Mutex::new(None)),
        })
    }

    pub fn attach_authorized_paths(
        &self,
        registry: crate::authorized_paths::AuthorizedPathRegistry,
    ) {
        *self.authorized_paths.lock() = Some(registry);
    }

    pub fn attach_native_registry(
        &self,
        registry: Arc<NativePluginRegistry>,
    ) -> Result<(), rimecut_headless::EngineError> {
        let native_hooks: Arc<dyn providers::NativeLeaseResourceHooks> =
            Arc::new(HeadlessNativeLeaseHooks {
                media_owners: self.media_owners.clone(),
                native_registry: self.native_registry.clone(),
                media_closer: self.media_closer.clone(),
                render_state: self.render_state.clone(),
                render_driver: self.render_driver.clone(),
            });
        for (provider_id, _) in registry.codec_providers(native_provider_id()) {
            if provider_id != providers::WEB_CODEC_PROVIDER_ID {
                providers::register_host_runtime_providers_with_hooks(
                    &self.provider_catalog,
                    self.worker_bridge.clone(),
                    &provider_id,
                    current_platform(),
                    "native",
                    Some(native_hooks.clone()),
                )?;
            }
        }
        *self.native_registry.lock() = Some(registry.clone());
        self.export_host.attach_registry(registry);
        Ok(())
    }

    pub fn attach_render_state(&self, state: crate::rendering::state::RenderState) {
        *self.render_state.lock() = Some(state.clone());
        // The render driver reads the same handle through the export host, so
        // both providers observe one device and one attached context.
        self.export_host.attach_render_state(state);
    }

    /// Attach the app-owned, export-only staging root used by `pool`
    /// destinations. The transport commits those bytes to browser OPFS; this
    /// root is never a second media store.
    pub fn attach_export_stage_root(&self, root: std::path::PathBuf) {
        self.export_host.attach_stage_root(root);
    }

    pub fn api_version(&self) -> &'static str {
        self.engine.api_version()
    }

    pub fn attach_emitter<R: Runtime>(&self, app: AppHandle<R>) {
        self.events.attach(app);
    }

    pub async fn open_session(
        &self,
        options: SessionOpenOptions,
    ) -> Result<SessionDescriptor, rimecut_headless::EngineError> {
        // The engine canonicalizes authored identities and resolves provider
        // fallback against the catalog. Rewriting `options.document.providers`
        // here would overwrite explicit pins/configurations that snapshots
        // must preserve, so the host only wires session events.
        let session = self.engine.open_session(options).await?;
        Ok(self.publish_session(session))
    }

    fn publish_session(&self, session: Arc<dyn HeadlessSession>) -> SessionDescriptor {
        let descriptor = session.describe();
        self.events.create(&descriptor.session_id);
        let listener =
            event_bridge::listener_for(self.events.clone(), descriptor.session_id.clone());
        let subscription = session.subscribe(listener);
        self.subscriptions
            .lock()
            .insert(descriptor.session_id.clone(), subscription);
        self.sessions
            .lock()
            .insert(descriptor.session_id.clone(), session);
        descriptor
    }

    fn webview_generation(&self, label: &str) -> u64 {
        let mut owners = self.webview_sessions.lock();
        if let Some(owner) = owners.get(label) {
            owner.generation
        } else {
            owners.insert(label.to_owned(), WebviewSessions::default());
            0
        }
    }

    pub fn invalidate_webview(&self, label: &str) -> Vec<String> {
        let mut owners = self.webview_sessions.lock();
        if let Some(owner) = owners.get_mut(label) {
            owner.generation = owner.generation.wrapping_add(1);
            owner.sessions.drain().collect()
        } else {
            owners.insert(
                label.to_owned(),
                WebviewSessions {
                    generation: 1,
                    ..Default::default()
                },
            );
            Vec::new()
        }
    }

    async fn register_webview_session(
        &self,
        label: &str,
        generation: u64,
        descriptor: SessionDescriptor,
    ) -> Result<SessionDescriptor, rimecut_headless::EngineError> {
        let current = {
            let mut owners = self.webview_sessions.lock();
            if let Some(owner) = owners
                .get_mut(label)
                .filter(|owner| owner.generation == generation)
            {
                owner.sessions.insert(descriptor.session_id.clone());
                true
            } else {
                false
            }
        };
        if current {
            return Ok(descriptor);
        }
        self.dispose(&descriptor.session_id).await?;
        Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::SessionInvalid,
            "WebView navigated while opening the headless Session",
        ))
    }

    async fn open_webview_session(
        &self,
        label: &str,
        generation: u64,
        options: SessionOpenOptions,
    ) -> Result<SessionDescriptor, rimecut_headless::EngineError> {
        let descriptor = self.open_session(options).await?;
        self.register_webview_session(label, generation, descriptor)
            .await
    }

    fn native_registry(&self) -> Result<Arc<NativePluginRegistry>, rimecut_headless::EngineError> {
        self.native_registry.lock().clone().ok_or_else(|| {
            rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::ProviderUnavailable,
                "native plugin registry is not attached",
            )
        })
    }

    fn discovered_native_codec_providers(&self) -> Vec<String> {
        self.native_registry
            .lock()
            .as_ref()
            .map(|registry| {
                registry
                    .codec_providers(native_provider_id())
                    .into_iter()
                    .map(|(provider_id, _)| provider_id)
                    .filter(|id| id != providers::WEB_CODEC_PROVIDER_ID)
                    .collect()
            })
            .unwrap_or_default()
    }

    fn selected_codec_provider(session: &dyn HeadlessSession) -> Option<String> {
        session
            .describe()
            .providers
            .get("runtime.media.codec/v1")
            .map(|selection| selection.provider_id.clone())
    }

    fn media_key(session_id: &str, media_id: &str) -> String {
        format!("{session_id}:{media_id}")
    }
    pub fn list_capabilities(&self) -> Vec<CapabilityDescriptor> {
        let mut capabilities = self.engine.list_capabilities();
        let discovered = self.discovered_native_codec_providers();
        let mut codec_providers = discovered.clone();
        codec_providers.push(providers::WEB_CODEC_PROVIDER_ID.to_string());
        let mut gpu_providers = discovered.clone();
        gpu_providers.push(providers::WEB_GPU_PROVIDER_ID.to_string());
        capabilities.extend([
            CapabilityDescriptor {
                capability: providers::PUBLIC_CODEC_CAPABILITY_ID.into(),
                providers: codec_providers,
            },
            CapabilityDescriptor {
                capability: providers::PUBLIC_GPU_CAPABILITY_ID.into(),
                providers: gpu_providers,
            },
        ]);
        if !discovered.is_empty() && cfg!(target_os = "windows") {
            capabilities.push(CapabilityDescriptor {
                capability: "host.render.native-surface/v1".into(),
                providers: discovered.clone(),
            });
        }
        let primary_native_id = discovered
            .first()
            .map(String::as_str)
            .unwrap_or_else(|| native_provider_id());
        let native_encode = self.resolver.native_encode_availability(
            !discovered.is_empty(),
            cfg!(any(
                target_vendor = "apple",
                target_os = "windows",
                target_os = "android"
            )) || !discovered.is_empty(),
            primary_native_id,
        );
        if native_encode.available {
            capabilities.push(CapabilityDescriptor {
                capability: providers::NATIVE_ENCODE_CAPABILITY_ID.into(),
                providers: discovered,
            });
        }
        capabilities
    }

    pub async fn snapshot(
        &self,
        session_id: &str,
    ) -> Result<ProjectDocument, rimecut_headless::EngineError> {
        self.session(session_id)?.snapshot().await
    }

    pub async fn attach_surface(
        &self,
        session_id: &str,
        surface: RenderSurfaceDescriptor,
    ) -> Result<(), rimecut_headless::EngineError> {
        if !matches!(surface.kind.as_str(), "native-texture" | "offscreen-canvas") {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::RenderFailed,
                format!("unsupported render surface kind: {}", surface.kind),
            )
            .with_detail("surfaceId", surface.surface_id));
        }
        self.session(session_id)?.attach_surface(surface).await
    }

    pub async fn detach_surface(
        &self,
        session_id: &str,
        surface_id: &str,
    ) -> Result<(), rimecut_headless::EngineError> {
        self.session(session_id)?.detach_surface(surface_id).await
    }

    pub async fn select_provider(
        &self,
        session_id: &str,
        request: SelectProviderRequest,
    ) -> Result<ProjectCommandResult, rimecut_headless::EngineError> {
        self.session(session_id)?.select_provider(request).await
    }

    /// Claim a job id for one start attempt. The reservation is visible to a
    /// concurrent start before any session factory work happens, and it is
    /// released by drop when the attempt fails.
    fn reserve_export_job(
        &self,
        job_id: &str,
    ) -> Result<ExportJobReservation<'_>, rimecut_headless::EngineError> {
        let mut reservations = self.export_reservations.lock();
        let jobs = self.export_jobs.lock();
        if jobs.contains_key(job_id) || !reservations.insert(job_id.to_owned()) {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::ExportFailed,
                format!("export job already exists: {job_id}"),
            ));
        }
        Ok(ExportJobReservation {
            runtime: self,
            job_id: Some(job_id.to_owned()),
        })
    }

    /// Drop staged output a previous attempt of the same job id left behind,
    /// so a retry never observes stale bytes.
    fn discard_stale_export_stage(&self, job_id: &str) {
        if let Some(stage) = self.export_stages.lock().remove(job_id) {
            let _ = std::fs::remove_file(&stage.path);
        }
    }

    pub async fn export_start(
        &self,
        session_id: &str,
        request: ExportJobRequest,
    ) -> Result<ExportJobStatus, rimecut_headless::EngineError> {
        if request.session_id != session_id {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::ExportFailed,
                "export request sessionId does not match IPC sessionId",
            ));
        }
        let job_id = request.job_id.clone();
        let reservation = self.reserve_export_job(&job_id)?;
        self.discard_stale_export_stage(&job_id);
        let session = self.session(session_id)?;
        let job = session.export(request);
        let status = job.status();
        if status == ExportJobStatus::Failed {
            self.export_audio_bridge.unbind_job(&job_id);
            self.export_frame_bridge.unbind_job(&job_id);
            // A factory rejection is synchronous and has not touched the sink.
            // When the native runtime cannot complete the request, move the
            // session's codec/GPU pair to the public providers before returning
            // the structured diagnostic instead of silently degrading output,
            // unless the request opted into an independent encode backend.
            let result = job.result().await?;
            if let Some(error) = result.error {
                if export_driver::is_public_web_fallback(&error) {
                    if !export_driver::should_preserve_session_providers(&error) {
                        self.apply_public_web_provider_fallback(session.as_ref())
                            .await?;
                    }
                    // The reservation drops here: a corrected retry reuses the id.
                    return Err(error);
                }
            }
        }
        self.track_export_progress(&job_id, &job);
        reservation.commit(job, session_id)?;
        Ok(status)
    }

    /// Retain the last published job snapshot (including the terminal one)
    /// until the caller retrieves the export result.
    fn track_export_progress(&self, job_id: &str, job: &Arc<dyn ExportJob>) {
        let slot: Arc<Mutex<Option<ExportProgressUpdate>>> = Arc::new(Mutex::new(None));
        let listener_slot = slot.clone();
        let subscription = job.progress(Arc::new(move |update| {
            *listener_slot.lock() = Some(update);
        }));
        self.export_progress.lock().insert(job_id.to_owned(), slot);
        self.export_progress_subscriptions
            .lock()
            .insert(job_id.to_owned(), subscription);
    }

    fn clear_export_progress(&self, job_id: &str) {
        self.export_progress.lock().remove(job_id);
        if let Some(subscription) = self.export_progress_subscriptions.lock().remove(job_id) {
            subscription.unsubscribe();
        }
    }

    pub fn export_progress(
        &self,
        job_id: &str,
    ) -> Result<ExportProgressUpdate, rimecut_headless::EngineError> {
        let slot = self
            .export_progress
            .lock()
            .get(job_id)
            .cloned()
            .ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ExportFailed,
                    format!("unknown export job: {job_id}"),
                )
            })?;
        let snapshot = slot.lock().clone();
        snapshot.ok_or_else(|| {
            rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::ExportFailed,
                format!("export job has no progress snapshot: {job_id}"),
            )
        })
    }

    /// Switch the complete public codec/GPU pair through the Session transaction.
    async fn apply_public_web_provider_fallback(
        &self,
        session: &dyn HeadlessSession,
    ) -> Result<(), rimecut_headless::EngineError> {
        let descriptor = session.describe();
        let selections = serde_json::json!({
            "runtime.media.codec/v1": {"providerId":providers::WEB_CODEC_PROVIDER_ID,"capabilityVersion":"v1"},
            "runtime.gpu.device/v1": {"providerId":providers::WEB_GPU_PROVIDER_ID,"capabilityVersion":"v1"}
        });
        if descriptor
            .providers
            .get(providers::PUBLIC_CODEC_CAPABILITY_ID)
            .is_some_and(|p| p.provider_id == providers::WEB_CODEC_PROVIDER_ID)
            && descriptor
                .providers
                .get(providers::PUBLIC_GPU_CAPABILITY_ID)
                .is_some_and(|p| p.provider_id == providers::WEB_GPU_PROVIDER_ID)
        {
            return Ok(());
        }
        match session
            .apply(ProjectCommand {
                kind: rimecut_headless::ProjectCommandKind::ProjectSetProviders,
                command_id: format!("public-fallback-{}", descriptor.revision.counter),
                expected_revision: descriptor.revision.counter,
                payload: serde_json::json!({"providers":selections}),
            })
            .await?
        {
            ProjectCommandResult::Failed(failure) => Err(failure.error),
            _ => Ok(()),
        }
    }

    pub async fn export_result(
        &self,
        job_id: &str,
    ) -> Result<ExportResult, rimecut_headless::EngineError> {
        let job = self
            .export_jobs
            .lock()
            .get(job_id)
            .cloned()
            .ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ExportFailed,
                    format!("unknown export job: {job_id}"),
                )
            })?;
        let result = job.result().await?;
        self.export_audio_bridge.unbind_job(job_id);
        self.export_frame_bridge.unbind_job(job_id);
        self.export_jobs.lock().remove(job_id);
        self.clear_export_progress(job_id);
        // A retained pool stage keeps the job/session mapping so dispose can
        // still clean it up; every other terminal result is fully drained.
        if !self.retain_export_stage(job_id, &result) {
            self.export_job_sessions.lock().remove(job_id);
        }
        Ok(result)
    }

    /// Remember where a finished `pool` export staged its bytes so the
    /// transport can read that exact file, commit it to browser OPFS and only
    /// then release it. A non-pool destination has no stage at all.
    /// Returns whether a stage was retained.
    fn retain_export_stage(&self, job_id: &str, result: &ExportResult) -> bool {
        if result.status != rimecut_headless::ExportResultStatus::Succeeded {
            return false;
        }
        let Some(output) = result.output.as_ref() else {
            return false;
        };
        if output.destination.kind != MediaSourceKind::Pool {
            return false;
        }
        let Some(root) = self.export_host.stage_root() else {
            return false;
        };
        let Ok(path) = export_driver::resolve_pool_stage_path(&root, &output.destination.locator)
        else {
            return false;
        };
        let components: Vec<&str> = output.destination.locator.split('/').collect();
        self.export_stages.lock().insert(
            job_id.to_owned(),
            ExportStage {
                job_id: job_id.to_owned(),
                path: path.to_string_lossy().into_owned(),
                byte_length: output.byte_length,
                directory: components.first().copied().unwrap_or_default().to_owned(),
                key: components.get(1).copied().unwrap_or_default().to_owned(),
            },
        );
        true
    }

    /// Describe the staged bytes of a finished `pool` job. Callable after
    /// `export_result`; the caller reads bounded ranges of `path`, commits the
    /// file to `OPFSAdapter(directory).set(key, ...)` and verifies
    /// `byteLength` before reporting success.
    pub fn export_stage(&self, job_id: &str) -> Result<ExportStage, rimecut_headless::EngineError> {
        let stage = self
            .export_stages
            .lock()
            .get(job_id)
            .cloned()
            .ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ExportFailed,
                    format!("export job has no committed pool stage: {job_id}"),
                )
                .with_detail("jobId", job_id.to_owned())
            })?;
        if std::fs::metadata(&stage.path)
            .map(|metadata| metadata.len())
            .ok()
            != Some(stage.byte_length)
        {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::ExportFailed,
                "staged export output is missing or its length changed before the pool commit",
            )
            .with_detail("jobId", job_id.to_owned())
            .with_detail("stagePath", stage.path.clone()));
        }
        Ok(stage)
    }

    /// Drop the staged file after the transport committed it to browser OPFS
    /// (or aborted the commit). Idempotent: releasing twice is not an error.
    pub fn export_stage_release(&self, job_id: &str) -> Result<(), rimecut_headless::EngineError> {
        let stage = self.export_stages.lock().get(job_id).cloned();
        if let Some(stage) = stage {
            match std::fs::remove_file(&stage.path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    // Keep the record so dispose can retry the cleanup.
                    return Err(rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ExportFailed,
                        format!("cannot release the staged export output: {error}"),
                    )
                    .with_detail("jobId", job_id.to_owned())
                    .with_detail("stagePath", stage.path.clone()));
                }
            }
            self.export_stages.lock().remove(job_id);
        }
        self.export_job_sessions.lock().remove(job_id);
        Ok(())
    }

    pub async fn export_cancel(&self, job_id: &str) -> Result<(), rimecut_headless::EngineError> {
        self.export_audio_bridge.unbind_job(job_id);
        self.export_frame_bridge.unbind_job(job_id);
        let job = self
            .export_jobs
            .lock()
            .get(job_id)
            .cloned()
            .ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ExportFailed,
                    format!("unknown export job: {job_id}"),
                )
            })?;
        job.cancel().await?;
        Ok(())
    }

    fn session(
        &self,
        session_id: &str,
    ) -> Result<Arc<dyn HeadlessSession>, rimecut_headless::EngineError> {
        self.sessions
            .lock()
            .get(session_id)
            .cloned()
            .ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::SessionInvalid,
                    format!("no session for id \"{session_id}\""),
                )
                .with_detail("sessionId", session_id.to_string())
            })
    }
    pub async fn open_media(
        &self,
        session_id: &str,
        source: MediaSourceDescriptor,
    ) -> Result<MediaHandle, rimecut_headless::EngineError> {
        self.open_media_with_preopener(
            session_id,
            source,
            false,
            |provider_id, payload| async move {
                let registry = self.native_registry()?;
                let plugin_id = registry
                    .resolve_codec_plugin_id(provider_id.as_deref())
                    .map_err(|reason| {
                        rimecut_headless::EngineError::new(
                            rimecut_headless::EngineErrorCode::ProviderUnavailable,
                            reason,
                        )
                    })?;
                let result = registry.invoke(&plugin_id, "media_open", payload).await;
                Ok((plugin_id, result))
            },
        )
        .await
    }

    async fn open_media_with_preopener<F, Fut>(
        &self,
        session_id: &str,
        source: MediaSourceDescriptor,
        force_native_provider: bool,
        preopen: F,
    ) -> Result<MediaHandle, rimecut_headless::EngineError>
    where
        F: FnOnce(Option<String>, serde_json::Value) -> Fut,
        Fut: std::future::Future<
            Output = Result<
                (String, Result<serde_json::Value, String>),
                rimecut_headless::EngineError,
            >,
        >,
    {
        let session = self.session(session_id)?;
        let handle = session.open_media(source.clone()).await?;
        let media_key = Self::media_key(session_id, &source.media_id);
        self.export_host
            .remember_media(media_key.clone(), source.clone());
        let provider = Self::selected_codec_provider(session.as_ref());
        let uses_native_provider = force_native_provider
            || provider
                .as_deref()
                .is_some_and(|id| id != providers::WEB_CODEC_PROVIDER_ID);
        if uses_native_provider && should_preopen_native_codec_media(&source) {
            let native_media_id = Self::media_key(session_id, &source.media_id);
            let payload = serde_json::json!({
                "mediaId": native_media_id,
                "path": source.locator,
                "inputFd": null,
                "inputOffset": null,
                "inputLength": null,
            });
            match preopen(provider, payload).await {
                Ok((plugin_id, Ok(_))) => {
                    self.media_owners
                        .lock()
                        .insert(media_key, (plugin_id, native_media_id));
                }
                Ok((_, Err(error))) => {
                    eprintln!(
                        "[headless] native media pre-open skipped for {}: {error}",
                        source.media_id
                    );
                }
                Err(error) => {
                    let _ = session.close_media(&source.media_id).await;
                    self.export_host.forget_media(&media_key);
                    return Err(error);
                }
            }
        }
        Ok(handle)
    }

    pub async fn update_media_metadata(
        &self,
        session_id: &str,
        media_id: &str,
        metadata: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(), rimecut_headless::EngineError> {
        self.session(session_id)?
            .update_media_metadata(media_id, metadata.clone())
            .await?;
        self.export_host
            .update_media_metadata(&Self::media_key(session_id, media_id), metadata);
        Ok(())
    }

    pub async fn close_media(
        &self,
        session_id: &str,
        media_id: &str,
    ) -> Result<(), rimecut_headless::EngineError> {
        let key = Self::media_key(session_id, media_id);
        self.export_host.forget_media(&key);
        let native_media = { self.media_owners.lock().get(&key).cloned() };
        if let Some((plugin_id, native_media_id)) = native_media {
            // Retire this media's in-flight DXVA publications BEFORE the
            // decoder session is dropped.
            #[cfg(target_os = "windows")]
            if let Some(render_state) = self.export_host.render_state_handle().lock().as_ref() {
                for alias in [
                    native_media_id.as_str(),
                    format!("{native_media_id}:rear").as_str(),
                ] {
                    render_state
                        .windows_publications
                        .discard_texture(&format!("video:{alias}:frame"));
                }
            }
            let registry = self.native_registry()?;
            registry
                .invoke(
                    &plugin_id,
                    "media_close",
                    serde_json::json!({ "mediaId": native_media_id }),
                )
                .await
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        format!("native media close failed: {error}"),
                    )
                })?;
            self.media_owners.lock().remove(&key);
        }
        self.session(session_id)?.close_media(media_id).await
    }

    pub async fn release_frame(
        &self,
        session_id: &str,
        frame_id: &str,
    ) -> Result<(), rimecut_headless::EngineError> {
        let owner = self.frame_owners.lock().get(frame_id).cloned();
        if owner.is_some() && !frame_belongs_to_session(owner.as_ref(), session_id) {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::SessionInvalid,
                format!("frame {frame_id} is owned by another session"),
            )
            .with_detail("sessionId", session_id.to_owned()));
        }
        if owner.is_some() {
            self.native_registry()?
                .release_texture(frame_id)
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ProviderRuntimeError,
                        format!("native frame release failed: {error}"),
                    )
                })?;
            self.frame_owners.lock().remove(frame_id);
        }
        self.session(session_id)?.release_frame(frame_id).await
    }

    pub async fn apply(
        &self,
        session_id: &str,
        command: ProjectCommand,
    ) -> Result<ProjectCommandResult, rimecut_headless::EngineError> {
        let session = self.session(session_id)?;
        session.apply(command).await
    }
    pub async fn execute_edit(
        &self,
        session_id: &str,
        command: TimelineEditCommand,
    ) -> Result<TimelineEditResult, rimecut_headless::EngineError> {
        self.session(session_id)?.execute_edit(command).await
    }

    pub async fn undo_edit(
        &self,
        session_id: &str,
    ) -> Result<TimelineEditResult, rimecut_headless::EngineError> {
        self.session(session_id)?.undo_edit().await
    }

    pub async fn redo_edit(
        &self,
        session_id: &str,
    ) -> Result<TimelineEditResult, rimecut_headless::EngineError> {
        self.session(session_id)?.redo_edit().await
    }

    pub async fn begin_edit_group(
        &self,
        session_id: &str,
        label: String,
    ) -> Result<(), rimecut_headless::EngineError> {
        self.session(session_id)?.begin_edit_group(&label).await
    }

    pub async fn end_edit_group(
        &self,
        session_id: &str,
    ) -> Result<(), rimecut_headless::EngineError> {
        self.session(session_id)?.end_edit_group().await
    }
    pub async fn render(
        &self,
        request: SessionRenderRequest,
    ) -> Result<SessionRenderResult, rimecut_headless::EngineError> {
        self.session(&request.session_id)?.render(request).await
    }

    pub fn describe(
        &self,
        session_id: &str,
    ) -> Result<SessionDescriptor, rimecut_headless::EngineError> {
        Ok(self.session(session_id)?.describe())
    }
    pub async fn dispose(&self, session_id: &str) -> Result<(), rimecut_headless::EngineError> {
        let session = self.session(session_id)?;
        // Exports that still hold this session's decoders and staged files must
        // reach a terminal state before the host media sources disappear.
        // Otherwise an in-flight job drains against a map that no longer has
        // its inputs and keeps partially written staging output.
        let job_ids: Vec<String> = {
            let owners = self.export_job_sessions.lock();
            owners
                .iter()
                .filter(|(_, owner)| owner.as_str() == session_id)
                .map(|(job_id, _)| job_id.clone())
                .collect()
        };
        for job_id in job_ids {
            self.export_audio_bridge.unbind_job(&job_id);
            self.export_frame_bridge.unbind_job(&job_id);
            let job = { self.export_jobs.lock().get(&job_id).cloned() };
            if let Some(job) = job {
                let _ = job.cancel().await;
                let _ = job.result().await;
                self.export_jobs.lock().remove(&job_id);
            }
            self.clear_export_progress(&job_id);
            self.export_job_sessions.lock().remove(&job_id);
            if let Some(stage) = self.export_stages.lock().remove(&job_id) {
                let _ = std::fs::remove_file(&stage.path);
            }
        }
        // Drain active ProviderLeases while Worker/Main bridges and host media
        // descriptors remain live, then perform idempotent cleanup for any
        // remaining pre-opened decoders, publications, and frame owners.
        let mut dispose_result = session.dispose().await;
        self.export_host.forget_session_media(session_id);
        if let Err(close_error) = retire_session_native_media(
            &self.media_owners,
            &self.render_state,
            &self.media_closer,
            session_id,
            None,
            true,
        )
        .await
        {
            dispose_result = match dispose_result {
                Ok(()) => Err(close_error),
                Err(existing) => Err(existing.with_detail("mediaCloseError", close_error.message)),
            };
        }
        let native_frames: Vec<String> = {
            let mut owners = self.frame_owners.lock();
            let keys: Vec<String> = owners
                .iter()
                .filter(|(_, owner_session)| owner_session.as_str() == session_id)
                .map(|(frame_id, _)| frame_id.clone())
                .collect();
            for key in &keys {
                owners.remove(key);
            }
            keys
        };
        if let Ok(registry) = self.native_registry() {
            for frame_id in native_frames {
                let _ = registry.release_texture(&frame_id);
            }
        }
        self.worker_bridge.unbind(session_id);
        self.subscriptions.lock().remove(session_id);
        self.events.remove(session_id);
        self.sessions.lock().remove(session_id);
        for owner in self.webview_sessions.lock().values_mut() {
            owner.sessions.remove(session_id);
        }
        dispose_result
    }

    pub fn list_sessions(&self) -> Vec<SessionDescriptor> {
        self.sessions
            .lock()
            .values()
            .map(|session| session.describe())
            .collect()
    }
}

/// A document unload cannot await the JavaScript relay's asynchronous shutdown.
/// The native owner drains the departed document even when its Worker is gone.
pub fn dispose_webview_sessions<R: Runtime>(app: &AppHandle<R>, label: &str) {
    use tauri::Manager;
    let Some(runtime) = app.try_state::<HeadlessRuntime>() else {
        return;
    };
    let sessions = runtime.invalidate_webview(label);
    if sessions.is_empty() {
        return;
    }
    for session_id in &sessions {
        runtime.worker_bridge.unbind(session_id);
        runtime.export_audio_bridge.unbind_session(session_id);
        runtime.export_frame_bridge.unbind_session(session_id);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let runtime = app.state::<HeadlessRuntime>();
        for session_id in sessions {
            if let Err(error) = runtime.dispose(&session_id).await {
                eprintln!("[headless] WebView Session cleanup failed for {session_id}: {error}");
            }
        }
    });
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux"
    }
}

fn native_provider_id() -> &'static str {
    if cfg!(target_vendor = "apple") {
        "org.rimecut.native-apple"
    } else if cfg!(target_os = "windows") {
        "org.rimecut.native-windows"
    } else if cfg!(target_os = "android") {
        "org.rimecut.native-android"
    } else {
        "native-codec"
    }
}

#[tauri::command]
pub async fn headless_register_worker_providers<R: Runtime>(
    webview: tauri::Webview<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    descriptors: Vec<ProviderDefinitionDescriptor>,
) -> Result<(), rimecut_headless::EngineError> {
    let label = webview.label().to_owned();
    let owners = runtime.webview_sessions.lock();
    let owned = owners
        .get(&label)
        .is_some_and(|o| o.sessions.contains(&session_id));
    if !owned {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::SessionInvalid,
            "session is not owned by this WebView",
        ));
    }
    runtime.worker_bridge.register_factories(
        &runtime.provider_catalog,
        &session_id,
        descriptors,
    )?;
    let event = format!("rimecut:headless:worker-provider:{session_id}");
    let target = webview.clone();
    runtime.worker_bridge.bind(
        session_id.clone(),
        Arc::new(move |request| {
            let target = target.clone();
            let event = event.clone();
            Box::pin(async move {
                target
                    .emit_to(tauri::EventTarget::webview(target.label()), &event, request)
                    .map_err(|e| {
                        rimecut_headless::EngineError::new(
                            rimecut_headless::EngineErrorCode::HostTransportError,
                            e.to_string(),
                        )
                    })
            })
        }),
    );
    Ok(())
}

#[tauri::command]
pub async fn headless_complete_worker_provider<R: Runtime>(
    webview: tauri::Webview<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    request_id: String,
    error: Option<rimecut_headless::EngineError>,
) -> Result<(), rimecut_headless::EngineError> {
    let label = webview.label().to_owned();
    let owners = runtime.webview_sessions.lock();
    let owned = owners
        .get(&label)
        .is_some_and(|o| o.sessions.contains(&session_id));
    if !owned {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::SessionInvalid,
            "session is not owned by this WebView",
        ));
    }
    runtime
        .worker_bridge
        .complete(&session_id, &request_id, error)
}

#[tauri::command]
pub async fn headless_drain_events<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    state_response(runtime.events.drain(&session_id))
}

/// Tauri command bindings. Each command borrows the process-wide
/// `HeadlessRuntime` from Tauri state and forwards to the underlying
/// method. Errors are serialised as `EngineError` so the Web adapter
/// can pattern-match on `EngineErrorCode` directly.

#[tauri::command]
pub async fn headless_list_capabilities<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
) -> Result<Vec<CapabilityDescriptor>, rimecut_headless::EngineError> {
    enforce_ipc_quota(runtime.list_capabilities())
}

#[tauri::command]
pub async fn headless_snapshot<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    state_response(runtime.snapshot(&session_id).await?)
}

#[tauri::command]
pub async fn headless_attach_surface<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    surface: RenderSurfaceDescriptor,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.attach_surface(&session_id, surface).await
}

#[tauri::command]
pub async fn headless_detach_surface<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    surface_id: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.detach_surface(&session_id, &surface_id).await
}

#[tauri::command]
pub async fn headless_select_provider<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    request: SelectProviderRequest,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    state_response(runtime.select_provider(&session_id, request).await?)
}

#[tauri::command]
pub async fn headless_export_start<R: Runtime>(
    webview: tauri::Webview<R>,
    auth: State<'_, crate::authorized_paths::AuthorizedPathRegistry>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    request: ExportJobRequest,
    host_audio_channels: Option<u32>,
    host_frame_bridge: Option<bool>,
) -> Result<ExportJobStatus, rimecut_headless::EngineError> {
    match request.destination.kind {
        MediaSourceKind::NativePath => {
            auth.require_write(std::path::Path::new(request.destination.locator.trim()))
                .map_err(|error| {
                    rimecut_headless::EngineError::new(
                        rimecut_headless::EngineErrorCode::ExportFailed,
                        error,
                    )
                })?;
        }
        MediaSourceKind::AppContainerPath => {
            let stage_root = runtime.export_host.stage_root().ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ProviderUnavailable,
                    "native export staging root is not attached",
                )
            })?;
            let verified = export_output::verify_delivery_stage_file(
                &stage_root,
                std::path::Path::new(request.destination.locator.trim()),
            )?;
            auth.require_write(&verified).map_err(|error| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::ExportFailed,
                    error,
                )
            })?;
        }
        _ => {}
    }
    let job_id = request.job_id.clone();
    let wants_frame_bridge = host_frame_bridge == Some(true);
    if host_audio_channels.is_some() || wants_frame_bridge {
        let label = webview.label().to_owned();
        let owned = runtime
            .webview_sessions
            .lock()
            .get(&label)
            .is_some_and(|owner| owner.sessions.contains(&session_id));
        if !owned {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::SessionInvalid,
                "session is not owned by this WebView",
            ));
        }
    }
    if let Some(channels) = host_audio_channels {
        let event = format!("rimecut:headless:export-audio:{job_id}");
        let target = webview.clone();
        runtime.export_audio_bridge.bind(
            session_id.clone(),
            job_id.clone(),
            channels,
            Arc::new(move |window_request| {
                let target = target.clone();
                let event = event.clone();
                Box::pin(async move {
                    target
                        .emit_to(
                            tauri::EventTarget::webview(target.label()),
                            &event,
                            window_request,
                        )
                        .map_err(|error| {
                            rimecut_headless::EngineError::new(
                                rimecut_headless::EngineErrorCode::HostTransportError,
                                error.to_string(),
                            )
                        })
                })
            }),
        )?;
    }
    if wants_frame_bridge {
        let event = format!("rimecut:headless:export-frame:{job_id}");
        let target = webview.clone();
        if let Err(error) = runtime.export_frame_bridge.bind(
            session_id.clone(),
            job_id.clone(),
            Arc::new(move |frame_request| {
                let target = target.clone();
                let event = event.clone();
                Box::pin(async move {
                    target
                        .emit_to(
                            tauri::EventTarget::webview(target.label()),
                            &event,
                            frame_request,
                        )
                        .map_err(|error| {
                            rimecut_headless::EngineError::new(
                                rimecut_headless::EngineErrorCode::HostTransportError,
                                error.to_string(),
                            )
                        })
                })
            }),
        ) {
            runtime.export_audio_bridge.unbind_job(&job_id);
            return Err(error);
        }
    }
    let result = runtime.export_start(&session_id, request).await;
    if result.is_err() {
        runtime.export_audio_bridge.unbind_job(&job_id);
        runtime.export_frame_bridge.unbind_job(&job_id);
    }
    result
}

#[tauri::command]
pub fn headless_complete_export_frame<R: Runtime>(
    webview: tauri::Webview<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    job_id: String,
    request_id: String,
    frame: Option<PortablePreparedFrame>,
    error: Option<String>,
) -> Result<(), rimecut_headless::EngineError> {
    let label = webview.label().to_owned();
    let owned = runtime
        .webview_sessions
        .lock()
        .get(&label)
        .is_some_and(|owner| owner.sessions.contains(&session_id));
    if !owned {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::SessionInvalid,
            "session is not owned by this WebView",
        ));
    }
    let outcome = match (frame, error) {
        (_, Some(message)) => Err(message),
        (Some(payload), None) => Ok(payload),
        (None, None) => {
            return Err(rimecut_headless::EngineError::new(
                rimecut_headless::EngineErrorCode::HostMessageInvalid,
                "export frame completion requires either frame payload or error",
            ));
        }
    };
    runtime
        .export_frame_bridge
        .complete(&session_id, &job_id, &request_id, outcome)
}

#[tauri::command]
pub async fn headless_export_decode_frame(
    registry: State<'_, Arc<NativePluginRegistry>>,
    render: State<'_, crate::rendering::state::RenderState>,
    media_id: String,
    time_secs: f64,
    plugin_id: Option<String>,
    sequential: Option<bool>,
) -> Result<serde_json::Value, String> {
    export_driver::decode_native_export_frame(
        registry.inner(),
        render.inner(),
        &media_id,
        time_secs,
        plugin_id.as_deref(),
        sequential,
    )
    .await
}

#[tauri::command]
pub fn headless_complete_export_audio<R: Runtime>(
    request: tauri::ipc::Request<'_>,
    webview: tauri::Webview<R>,
    runtime: State<'_, HeadlessRuntime>,
) -> Result<(), rimecut_headless::EngineError> {
    let header_str = |name: &str| -> Result<String, rimecut_headless::EngineError> {
        request
            .headers()
            .get(name)
            .ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::HostMessageInvalid,
                    format!("missing {name} header"),
                )
            })?
            .to_str()
            .map(str::to_owned)
            .map_err(|error| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::HostMessageInvalid,
                    format!("invalid {name} header: {error}"),
                )
            })
    };
    let session_id = header_str("x-session-id")?;
    let job_id = header_str("x-job-id")?;
    let request_id = header_str("x-request-id")?;
    let label = webview.label().to_owned();
    let owned = runtime
        .webview_sessions
        .lock()
        .get(&label)
        .is_some_and(|owner| owner.sessions.contains(&session_id));
    if !owned {
        return Err(rimecut_headless::EngineError::new(
            rimecut_headless::EngineErrorCode::SessionInvalid,
            "session is not owned by this WebView",
        ));
    }
    if let Some(raw_error) = request.headers().get("x-audio-error") {
        let message = raw_error
            .to_str()
            .unwrap_or("unknown export audio error")
            .to_owned();
        return runtime.export_audio_bridge.complete(
            &session_id,
            &job_id,
            &request_id,
            Err(message),
        );
    }
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.clone(),
        tauri::ipc::InvokeBody::Json(value) => {
            let values = value.as_array().ok_or_else(|| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::HostMessageInvalid,
                    "expected raw RCA1 binary body or JSON byte array fallback",
                )
            })?;
            let mut decoded = Vec::with_capacity(values.len());
            for entry in values {
                let byte = entry
                    .as_u64()
                    .filter(|candidate| *candidate <= u8::MAX as u64)
                    .ok_or_else(|| {
                        rimecut_headless::EngineError::new(
                            rimecut_headless::EngineErrorCode::HostMessageInvalid,
                            "RCA1 JSON byte array contains a value outside 0..=255",
                        )
                    })?;
                decoded.push(byte as u8);
            }
            decoded
        }
    };
    runtime
        .export_audio_bridge
        .complete(&session_id, &job_id, &request_id, Ok(bytes))
}

#[tauri::command]
pub async fn headless_export_result<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    job_id: String,
) -> Result<ExportResult, rimecut_headless::EngineError> {
    enforce_ipc_quota(runtime.export_result(&job_id).await?)
}

#[tauri::command]
pub async fn headless_export_cancel<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    job_id: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.export_cancel(&job_id).await
}

/// Last published snapshot for an export job. The terminal snapshot remains
/// available until `headless_export_result` retrieves the job, so adapters can
/// replace their no-op progress subscription with bounded polling.
#[tauri::command]
pub fn headless_export_progress<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    job_id: String,
) -> Result<ExportProgressUpdate, rimecut_headless::EngineError> {
    enforce_ipc_quota(runtime.export_progress(&job_id)?)
}

/// Where a finished native `pool` export staged its exact bytes. The transport
/// streams `path` through the existing `media_read_range` command, commits the
/// file to `OPFSAdapter(directory).set(key, ...)`, verifies `byteLength`, and
/// only then releases the stage and reports success.
#[tauri::command]
pub fn headless_export_stage<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    job_id: String,
) -> Result<ExportStage, rimecut_headless::EngineError> {
    enforce_ipc_quota(runtime.export_stage(&job_id)?)
}

/// Remove a pool job's staged bytes after the durable OPFS commit (or after a
/// failed commit). Idempotent; cancellation/failure/dispose also clean up.
#[tauri::command]
pub fn headless_export_stage_release<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    job_id: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.export_stage_release(&job_id)
}
#[tauri::command]
pub async fn headless_api_version<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
) -> Result<String, rimecut_headless::EngineError> {
    Ok(runtime.api_version().to_string())
}

/// Capture document ownership before Tauri queues the asynchronous open. A
/// command-macro async body starts only when polled, after navigation may have
/// already invalidated the request's document.
pub fn headless_open_session<R: Runtime>(invoke: tauri::ipc::Invoke<R>) {
    use tauri::ipc::{CommandArg, CommandItem, InvokeError};
    use tauri::Manager;

    let webview = invoke.message.webview_ref();
    let app = webview.app_handle().clone();
    let label = webview.label().to_owned();
    let generation = app.state::<HeadlessRuntime>().webview_generation(&label);
    let options = match SessionOpenOptions::from_command(CommandItem {
        plugin: None,
        name: "headless_open_session",
        key: "options",
        message: &invoke.message,
        acl: &invoke.acl,
    }) {
        Ok(options) => options,
        Err(error) => {
            invoke.resolver.invoke_error(error);
            return;
        }
    };
    #[derive(serde::Deserialize)]
    struct WorkerOpen {
        channel: String,
        descriptors: Vec<ProviderDefinitionDescriptor>,
    }
    let worker = match Option::<WorkerOpen>::from_command(CommandItem {
        plugin: None,
        name: "headless_open_session",
        key: "workerProviders",
        message: &invoke.message,
        acl: &invoke.acl,
    }) {
        Ok(worker) => worker,
        Err(error) => {
            invoke.resolver.invoke_error(error);
            return;
        }
    };
    let target = webview.clone();
    invoke.resolver.respond_async(async move {
        let runtime = app.state::<HeadlessRuntime>();
        let descriptor = if let Some(worker) = worker {
            // Reserve the engine-generated identity under this document's ownership
            // before catalog acquisition; completions are authorized even before READY.
            let reserved = parking_lot::Mutex::new(None::<String>);
            let result = runtime
                .engine
                .open_session_with_prepare(options, |session_id| {
                    let mut owners = runtime.webview_sessions.lock();
                    let owner = owners
                        .get_mut(&label)
                        .filter(|o| o.generation == generation)
                        .ok_or_else(|| {
                            rimecut_headless::EngineError::new(
                                rimecut_headless::EngineErrorCode::SessionInvalid,
                                "WebView navigated while opening",
                            )
                        })?;
                    runtime.worker_bridge.register_factories(
                        &runtime.provider_catalog,
                        session_id,
                        worker.descriptors,
                    )?;
                    let event = worker.channel;
                    runtime.worker_bridge.bind(
                        session_id.to_owned(),
                        Arc::new(move |request| {
                            let target = target.clone();
                            let event = event.clone();
                            Box::pin(async move {
                                target
                                    .emit_to(
                                        tauri::EventTarget::webview(target.label()),
                                        &event,
                                        request,
                                    )
                                    .map_err(|e| {
                                        rimecut_headless::EngineError::new(
                                            rimecut_headless::EngineErrorCode::HostTransportError,
                                            e.to_string(),
                                        )
                                    })
                            })
                        }),
                    );
                    owner.sessions.insert(session_id.to_owned());
                    *reserved.lock() = Some(session_id.to_owned());
                    Ok(())
                })
                .await;
            match result {
                Ok(session) => {
                    let descriptor = runtime.publish_session(session);
                    runtime
                        .register_webview_session(&label, generation, descriptor)
                        .await
                }
                Err(error) => {
                    if let Some(session_id) = reserved.lock().take() {
                        runtime.worker_bridge.unbind(&session_id);
                        if let Some(owner) = runtime.webview_sessions.lock().get_mut(&label) {
                            owner.sessions.remove(&session_id);
                        }
                    }
                    Err(error)
                }
            }
        } else {
            runtime
                .open_webview_session(&label, generation, options)
                .await
        }
        .map_err(InvokeError::from)?;
        enforce_ipc_quota(descriptor).map_err(InvokeError::from)
    });
}

#[tauri::command]
pub async fn headless_open_media<R: Runtime>(
    app: AppHandle<R>,
    auth: State<'_, crate::authorized_paths::AuthorizedPathRegistry>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    source: MediaSourceDescriptor,
) -> Result<MediaHandle, rimecut_headless::EngineError> {
    if matches!(
        source.kind,
        MediaSourceKind::NativePath | MediaSourceKind::AppContainerPath
    ) && !source
        .locator
        .starts_with(crate::recording::RECORDING_PREFIX)
        && !source.locator.starts_with("content://")
    {
        auth.require_read(&app, std::path::Path::new(source.locator.trim()))
            .map_err(|error| {
                rimecut_headless::EngineError::new(
                    rimecut_headless::EngineErrorCode::MediaSourcePermissionDenied,
                    error,
                )
            })?;
    }
    enforce_ipc_quota(runtime.open_media(&session_id, source).await?)
}

#[tauri::command]
pub async fn headless_update_media_metadata<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    media_id: String,
    metadata: serde_json::Map<String, serde_json::Value>,
) -> Result<(), rimecut_headless::EngineError> {
    runtime
        .update_media_metadata(&session_id, &media_id, metadata)
        .await
}

#[tauri::command]
pub async fn headless_close_media<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    media_id: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.close_media(&session_id, &media_id).await
}

#[tauri::command]
pub async fn headless_release_frame<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    frame_id: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.release_frame(&session_id, &frame_id).await
}

#[tauri::command]
pub async fn headless_apply<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    command: ProjectCommand,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    state_response(runtime.apply(&session_id, command).await?)
}

#[tauri::command]
pub async fn headless_execute_edit<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    command: TimelineEditCommand,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    state_response(runtime.execute_edit(&session_id, command).await?)
}

#[tauri::command]
pub async fn headless_undo_edit<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    state_response(runtime.undo_edit(&session_id).await?)
}

#[tauri::command]
pub async fn headless_redo_edit<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
) -> Result<tauri::ipc::Response, rimecut_headless::EngineError> {
    state_response(runtime.redo_edit(&session_id).await?)
}

#[tauri::command]
pub async fn headless_begin_edit_group<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
    label: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.begin_edit_group(&session_id, label).await
}

#[tauri::command]
pub async fn headless_end_edit_group<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.end_edit_group(&session_id).await
}

#[tauri::command]
pub async fn headless_render<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    request: SessionRenderRequest,
) -> Result<SessionRenderResult, rimecut_headless::EngineError> {
    enforce_ipc_quota(runtime.render(request).await?)
}

#[tauri::command]
pub async fn headless_describe<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
) -> Result<SessionDescriptor, rimecut_headless::EngineError> {
    enforce_ipc_quota(runtime.describe(&session_id)?)
}

#[tauri::command]
pub async fn headless_dispose<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
    session_id: String,
) -> Result<(), rimecut_headless::EngineError> {
    runtime.dispose(&session_id).await
}

#[tauri::command]
pub async fn headless_list_sessions<R: Runtime>(
    _app: AppHandle<R>,
    runtime: State<'_, HeadlessRuntime>,
) -> Result<Vec<SessionDescriptor>, rimecut_headless::EngineError> {
    enforce_ipc_quota(runtime.list_sessions())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rimecut_headless::{
        ProjectHost, ProjectMetadata, ProjectRevision, ProjectTimeline, ProviderSelection,
    };

    fn decode_state_response<T: serde::Serialize>(payload: T) -> serde_json::Value {
        use tauri::ipc::{InvokeResponseBody, IpcResponse};
        let response = state_response(payload).expect("serialize state");
        let InvokeResponseBody::Raw(bytes) = response.body().expect("response body") else {
            panic!("state must use raw bytes, not Tauri JSON serialization");
        };
        assert!(bytes.len() > IPC_PAYLOAD_MAX_BYTES);
        serde_json::from_slice(&bytes).expect("UTF-8 JSON")
    }

    #[tokio::test]
    async fn large_committed_state_and_patch_responses_are_lossless_binary_json() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let mut document = bare_document("large-state");
        document.metadata.title = "旧项目 🎬".repeat(40_000);
        let descriptor = runtime
            .open_session(SessionOpenOptions {
                document,
                user_providers: Default::default(),
            })
            .await
            .expect("open");
        let session_id = &descriptor.session_id;
        let snapshot = runtime.snapshot(session_id).await.expect("snapshot");
        assert_eq!(
            decode_state_response(&snapshot),
            serde_json::to_value(&snapshot).unwrap()
        );
        let result = runtime
            .apply(
                session_id,
                ProjectCommand {
                    kind: rimecut_headless::ProjectCommandKind::ProjectUpsertScene,
                    command_id: "large-commit".into(),
                    expected_revision: 0,
                    payload: serde_json::json!({
                        "sceneId": "large-scene",
                        "ownerFeatureId": "org.rimecut.test",
                        "payloadSchemaVersion": 1,
                        "payloadHash": "0".repeat(64),
                        "scenePayload": { "legacyCanonicalBundle": "文档".repeat(160_000) },
                    }),
                },
            )
            .await
            .expect("commit");
        let ProjectCommandResult::Applied { document, .. } = &result else {
            panic!("expected committed result");
        };
        assert_eq!(
            decode_state_response(&result),
            serde_json::to_value(&result).unwrap()
        );
        let committed = runtime
            .snapshot(session_id)
            .await
            .expect("committed snapshot");
        assert_eq!(
            serde_json::to_value(document).unwrap(),
            serde_json::to_value(committed).unwrap()
        );
        let events = runtime.events.drain(session_id);
        assert!(events
            .iter()
            .any(|event| matches!(event, rimecut_headless::SessionEvent::ProjectPatched { .. })));
        assert_eq!(
            decode_state_response(&events),
            serde_json::to_value(events).unwrap()
        );
        runtime.dispose(session_id).await.expect("dispose");
    }

    #[test]
    fn state_serialization_errors_remain_honest_and_control_quota_is_unchanged() {
        struct Invalid;
        impl serde::Serialize for Invalid {
            fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
                Err(serde::ser::Error::custom(
                    "deliberate serialization failure",
                ))
            }
        }
        let Err(error) = state_response(Invalid) else {
            panic!("must reject invalid serialization")
        };
        assert_eq!(
            error.code,
            rimecut_headless::EngineErrorCode::HostMessageInvalid
        );
        assert!(error.message.contains("deliberate serialization failure"));
        let error = enforce_ipc_quota("x".repeat(IPC_PAYLOAD_MAX_BYTES)).unwrap_err();
        assert_eq!(
            error.code,
            rimecut_headless::EngineErrorCode::HostTransportError
        );
    }

    #[tokio::test]
    async fn zero_plugin_project_selects_complete_executable_public_baseline() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let descriptor = runtime
            .open_session(SessionOpenOptions {
                document: bare_document("zero-plugin-project"),
                user_providers: Default::default(),
            })
            .await
            .expect("open zero-plugin project");
        assert_eq!(
            descriptor.providers[providers::PUBLIC_CODEC_CAPABILITY_ID].provider_id,
            providers::WEB_CODEC_PROVIDER_ID
        );
        assert_eq!(
            descriptor.providers[providers::PUBLIC_GPU_CAPABILITY_ID].provider_id,
            providers::WEB_GPU_PROVIDER_ID
        );
        let handle = runtime
            .open_media(
                &descriptor.session_id,
                MediaSourceDescriptor {
                    media_id: "local-asset".into(),
                    kind: MediaSourceKind::AppContainerPath,
                    locator: "local-fixture.mp4".into(),
                    mime_type: Some("video/mp4".into()),
                    telemetry: None,
                },
            )
            .await
            .expect("public host registers the path without opening a missing native codec");
        assert_eq!(handle.media_id, "local-asset");
        let media_key = HeadlessRuntime::media_key(&descriptor.session_id, "local-asset");
        runtime
            .update_media_metadata(
                &descriptor.session_id,
                "local-asset",
                serde_json::from_value(
                    serde_json::json!({ "telemetryStatus": "ready", "gyro": { "hasImu": true } }),
                )
                .unwrap(),
            )
            .await
            .expect("update registered media metadata");
        let source = runtime
            .export_host
            .media_source(&media_key)
            .expect("source remains registered");
        assert_eq!(source.locator, "local-fixture.mp4");
        assert_eq!(source.telemetry.unwrap()["gyro"]["hasImu"], true);
        assert!(
            runtime.media_owners.lock().is_empty(),
            "metadata update must not open a native decoder"
        );
        assert!(runtime
            .update_media_metadata(&descriptor.session_id, "missing", Default::default())
            .await
            .is_err());
        runtime
            .dispose(&descriptor.session_id)
            .await
            .expect("dispose");
    }

    #[cfg(any(target_vendor = "apple", target_os = "windows", target_os = "android"))]
    #[tokio::test]
    async fn native_project_runtime_locks_fall_back_to_public_catalog() {
        let native_id = native_provider_id();
        let mut providers = rimecut_headless::ProviderSet::new();
        for capability in [
            providers::PUBLIC_CODEC_CAPABILITY_ID,
            providers::PUBLIC_GPU_CAPABILITY_ID,
        ] {
            providers.insert(
                capability.into(),
                ProviderSelection {
                    extra: Default::default(),
                    provider_id: native_id.into(),
                    capability_version: "v1".into(),
                    config: None,
                },
            );
        }
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let descriptor = runtime
            .open_session(SessionOpenOptions {
                document: ProjectDocument {
                    extra: Default::default(),
                    project_id: "tauri-public-fallback".into(),
                    schema_version: 2,
                    revision: ProjectRevision {
                        counter: 0,
                        hash: "0".repeat(64),
                    },
                    metadata: ProjectMetadata {
                        extra: Default::default(),
                        title: "Public fallback".into(),
                        created_at_ms: 0,
                        updated_at_ms: 0,
                        host: ProjectHost {
                            extra: Default::default(),
                            platform: current_platform().into(),
                            app_version: "0.4.0".into(),
                        },
                    },
                    providers,
                    timeline: ProjectTimeline {
                        extra: Default::default(),
                        duration_us: 0,
                        frame_rate_numerator: 30,
                        frame_rate_denominator: 1,
                        sample_rate: 48_000,
                        channels: 2,
                    },
                    current_scene_id: None,
                    media: Vec::new(),
                    render_settings: None,
                    scenes: Vec::new(),
                },
                user_providers: Default::default(),
            })
            .await
            .expect("open fallback session");
        assert_eq!(
            descriptor.providers[providers::PUBLIC_CODEC_CAPABILITY_ID].provider_id,
            providers::WEB_CODEC_PROVIDER_ID,
        );
        assert_eq!(
            descriptor.providers[providers::PUBLIC_GPU_CAPABILITY_ID].provider_id,
            providers::WEB_GPU_PROVIDER_ID,
        );
        runtime
            .dispose(&descriptor.session_id)
            .await
            .expect("dispose fallback session");
    }

    fn bare_document(project_id: &str) -> ProjectDocument {
        ProjectDocument {
            extra: Default::default(),
            project_id: project_id.into(),
            schema_version: 2,
            revision: ProjectRevision {
                counter: 0,
                hash: "0".repeat(64),
            },
            metadata: ProjectMetadata {
                extra: Default::default(),
                title: project_id.into(),
                created_at_ms: 0,
                updated_at_ms: 0,
                host: ProjectHost {
                    extra: Default::default(),
                    platform: current_platform().into(),
                    app_version: "0.5.0".into(),
                },
            },
            providers: Default::default(),
            timeline: ProjectTimeline {
                extra: Default::default(),
                duration_us: 0,
                frame_rate_numerator: 30,
                frame_rate_denominator: 1,
                sample_rate: 48_000,
                channels: 2,
            },
            current_scene_id: None,
            media: Vec::new(),
            render_settings: None,
            scenes: Vec::new(),
        }
    }

    async fn open_test_session(runtime: &HeadlessRuntime) -> String {
        runtime
            .open_session(SessionOpenOptions {
                document: bare_document("export-start-race"),
                user_providers: Default::default(),
            })
            .await
            .expect("open session")
            .session_id
    }

    #[tokio::test]
    async fn webview_navigation_disposes_only_departed_document_sessions() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let options = |project| SessionOpenOptions {
            document: bare_document(project),
            user_providers: Default::default(),
        };
        let main = runtime
            .open_webview_session("main", runtime.webview_generation("main"), options("main"))
            .await
            .expect("open main");
        let other = runtime
            .open_webview_session(
                "other",
                runtime.webview_generation("other"),
                options("other"),
            )
            .await
            .expect("open other");
        let unowned = runtime
            .open_session(options("external"))
            .await
            .expect("open external");
        let departed = runtime.invalidate_webview("main");
        assert_eq!(departed, vec![main.session_id.clone()]);
        for id in departed {
            runtime
                .dispose(&id)
                .await
                .expect("dispose departed document");
        }
        assert!(runtime.describe(&main.session_id).is_err());
        assert_eq!(
            runtime
                .describe(&other.session_id)
                .expect("other window lives")
                .project_id,
            "other"
        );
        assert_eq!(
            runtime
                .describe(&unowned.session_id)
                .expect("external session lives")
                .project_id,
            "external"
        );
        let reopened = runtime
            .open_webview_session(
                "main",
                runtime.webview_generation("main"),
                options("reopened"),
            )
            .await
            .expect("open new document");
        assert_eq!(
            runtime
                .describe(&reopened.session_id)
                .expect("reopened lives")
                .project_id,
            "reopened"
        );
        runtime
            .dispose(&other.session_id)
            .await
            .expect("dispose other");
        runtime
            .dispose(&unowned.session_id)
            .await
            .expect("dispose external");
        runtime
            .dispose(&reopened.session_id)
            .await
            .expect("dispose reopened");
        assert!(runtime.list_sessions().is_empty());
    }

    #[tokio::test]
    async fn webview_navigation_disposes_a_late_session_open() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let generation = runtime.webview_generation("main");
        let descriptor = runtime
            .open_session(SessionOpenOptions {
                document: bare_document("late"),
                user_providers: Default::default(),
            })
            .await
            .expect("create in-flight session");
        let id = descriptor.session_id.clone();
        assert!(runtime.invalidate_webview("main").is_empty());
        let result = runtime
            .register_webview_session("main", generation, descriptor)
            .await;
        assert_eq!(
            result
                .expect_err("old document cannot publish a session")
                .code,
            rimecut_headless::EngineErrorCode::SessionInvalid
        );
        assert!(runtime.describe(&id).is_err());
        assert!(runtime.list_sessions().is_empty());
    }

    #[tokio::test]
    async fn webview_navigation_rejects_an_open_before_its_first_poll() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let generation = runtime.webview_generation("main");
        let opening = runtime.open_webview_session(
            "main",
            generation,
            SessionOpenOptions {
                document: bare_document("queued-old-document"),
                user_providers: Default::default(),
            },
        );
        assert!(runtime.invalidate_webview("main").is_empty());
        assert_eq!(
            opening
                .await
                .expect_err("queued departed document cannot publish")
                .code,
            rimecut_headless::EngineErrorCode::SessionInvalid
        );
        assert!(runtime.list_sessions().is_empty());
    }

    struct ProbeJob {
        job_id: String,
        host: Arc<export_driver::NativeExportHost>,
        media_key: String,
        media_present_at_cancel: Arc<std::sync::atomic::AtomicBool>,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    }

    impl ExportJob for ProbeJob {
        fn job_id(&self) -> &str {
            &self.job_id
        }

        fn status(&self) -> ExportJobStatus {
            ExportJobStatus::Running
        }

        fn cancel<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ()> {
            Box::pin(async move {
                self.media_present_at_cancel.store(
                    self.host.media_source(&self.media_key).is_some(),
                    std::sync::atomic::Ordering::Release,
                );
                self.cancelled
                    .store(true, std::sync::atomic::Ordering::Release);
                Ok(())
            })
        }

        fn result<'a>(&'a self) -> rimecut_headless::BoxedFuture<'a, ExportResult> {
            Box::pin(async move {
                Ok(ExportResult {
                    job_id: self.job_id.clone(),
                    status: rimecut_headless::ExportResultStatus::Cancelled,
                    output: None,
                    error: None,
                })
            })
        }
    }

    #[test]
    fn export_job_reservation_rejects_a_concurrent_duplicate_and_releases_on_drop() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let first = runtime.reserve_export_job("job-race").expect("first claim");
        // The second start happens while the first is still inside the session
        // factory: it must be rejected, not accepted into the job map.
        let duplicate = runtime
            .reserve_export_job("job-race")
            .err()
            .expect("duplicate start");
        assert!(duplicate.message.contains("export job already exists"));
        assert!(
            !runtime.export_jobs.lock().contains_key("job-race"),
            "the rejected duplicate created no job"
        );
        drop(first);
        assert!(
            runtime.export_reservations.lock().is_empty(),
            "a dropped attempt releases the id"
        );

        let retry = runtime
            .reserve_export_job("job-race")
            .expect("retry claims");
        let job = Arc::new(ProbeJob {
            job_id: "job-race".into(),
            host: runtime.export_host.clone(),
            media_key: "session:media".into(),
            media_present_at_cancel: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        });
        retry.commit(job, "session-a").expect("commit");
        assert!(runtime.export_jobs.lock().contains_key("job-race"));
        assert_eq!(
            runtime
                .export_job_sessions
                .lock()
                .get("job-race")
                .map(String::as_str),
            Some("session-a")
        );
        assert!(
            runtime.reserve_export_job("job-race").is_err(),
            "a committed job keeps its id claimed"
        );
    }

    #[tokio::test]
    async fn failed_export_start_releases_the_job_id_for_a_retry() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let request = ExportJobRequest {
            session_id: "missing-session".into(),
            job_id: "job-retry".into(),
            scene_id: "scene".into(),
            destination: MediaSourceDescriptor {
                media_id: "out".into(),
                kind: MediaSourceKind::Pool,
                locator: "prj/out.mp4".into(),
                mime_type: Some("video/mp4".into()),
                telemetry: None,
            },
            start_us: 0,
            end_us: 0,
            document_revision: None,
            provider_set_id: None,
            encoder_config: None,
        };
        let first = runtime
            .export_start("missing-session", request.clone())
            .await
            .expect_err("unknown session");
        assert!(!first.message.contains("already exists"));
        // The failed attempt must not hide the id behind an orphaned claim.
        let second = runtime
            .export_start("missing-session", request)
            .await
            .expect_err("unknown session again");
        assert!(
            !second.message.contains("already exists"),
            "the failed start released its reservation: {}",
            second.message
        );
        assert!(runtime.export_reservations.lock().is_empty());
        assert!(runtime.export_jobs.lock().is_empty());
    }

    #[tokio::test]
    async fn dispose_drains_session_exports_before_media_sources_disappear() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let session_id = open_test_session(&runtime).await;
        let media_key = format!("{session_id}:media");
        runtime.export_host.remember_media(
            media_key.clone(),
            MediaSourceDescriptor {
                media_id: "media".into(),
                kind: MediaSourceKind::NativePath,
                locator: "/media/in.mp4".into(),
                mime_type: Some("video/mp4".into()),
                telemetry: None,
            },
        );
        let media_present_at_cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let job_id = "job-dispose";
        runtime
            .reserve_export_job(job_id)
            .expect("claim")
            .commit(
                Arc::new(ProbeJob {
                    job_id: job_id.into(),
                    host: runtime.export_host.clone(),
                    media_key: media_key.clone(),
                    media_present_at_cancel: media_present_at_cancel.clone(),
                    cancelled: cancelled.clone(),
                }),
                &session_id,
            )
            .expect("commit");
        // A staged pool file from this session must be removed with it.
        let root =
            std::env::temp_dir().join(format!("rimecut-dispose-stage-{}", std::process::id()));
        runtime.attach_export_stage_root(root.clone());
        let stage_path = root.join("prj-dispose").join("export-out.mp4");
        std::fs::create_dir_all(stage_path.parent().expect("parent")).expect("stage dir");
        std::fs::write(&stage_path, b"stage-bytes").expect("stage file");
        runtime.export_stages.lock().insert(
            job_id.to_owned(),
            ExportStage {
                job_id: job_id.to_owned(),
                path: stage_path.to_string_lossy().into_owned(),
                byte_length: 11,
                directory: "prj-dispose".into(),
                key: "export-out.mp4".into(),
            },
        );

        runtime.dispose(&session_id).await.expect("dispose");

        assert!(
            cancelled.load(std::sync::atomic::Ordering::Acquire),
            "dispose drains the session's export jobs"
        );
        assert!(
            media_present_at_cancel.load(std::sync::atomic::Ordering::Acquire),
            "the job drains before the host media source is forgotten"
        );
        assert!(runtime.export_host.media_source(&media_key).is_none());
        assert!(!runtime.export_jobs.lock().contains_key(job_id));
        assert!(!runtime.export_job_sessions.lock().contains_key(job_id));
        assert!(
            !stage_path.exists(),
            "session dispose removes its staged output"
        );
        assert!(runtime.export_stages.lock().is_empty());
        assert!(runtime.list_sessions().is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pool_stage_round_trips_the_exact_output_bytes_and_releases_once() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let root =
            std::env::temp_dir().join(format!("rimecut-stage-roundtrip-{}", std::process::id()));
        runtime.attach_export_stage_root(root.clone());
        let job_id = "job-stage";
        let stage_path = root.join("prj-stage").join("export-1.mp4");
        std::fs::create_dir_all(stage_path.parent().expect("parent")).expect("stage dir");
        std::fs::write(&stage_path, vec![7_u8; 32]).expect("stage file");
        let result = ExportResult {
            job_id: job_id.into(),
            status: rimecut_headless::ExportResultStatus::Succeeded,
            output: Some(rimecut_headless::ExportOutput {
                destination: MediaSourceDescriptor {
                    media_id: "export-1".into(),
                    kind: MediaSourceKind::Pool,
                    locator: "prj-stage/export-1.mp4".into(),
                    mime_type: Some("video/mp4".into()),
                    telemetry: None,
                },
                mime_type: "video/mp4".into(),
                byte_length: 32,
                provider_id: "org.rimecut.native-windows".into(),
            }),
            error: None,
        };
        runtime.retain_export_stage(job_id, &result);
        let stage = runtime.export_stage(job_id).expect("stage descriptor");
        assert_eq!(stage.path, stage_path.to_string_lossy().into_owned());
        assert_eq!(stage.byte_length, 32);
        assert_eq!(
            (stage.directory.as_str(), stage.key.as_str()),
            ("prj-stage", "export-1.mp4")
        );
        runtime.export_stage_release(job_id).expect("release");
        assert!(!stage_path.exists());
        runtime
            .export_stage_release(job_id)
            .expect("release is idempotent");
        assert!(runtime.export_stage(job_id).is_err());

        // A length change after the result is a failure, not stale success.
        std::fs::write(&stage_path, vec![7_u8; 8]).expect("truncated stage");
        runtime.retain_export_stage(job_id, &result);
        assert!(runtime.export_stage(job_id).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn should_preopen_native_codec_media_skips_non_video_pool_remote_and_recording_sources() {
        let make_source = |kind: MediaSourceKind,
                           locator: &str,
                           mime_type: Option<&str>,
                           telemetry: Option<serde_json::Value>| {
            MediaSourceDescriptor {
                media_id: "asset".into(),
                kind,
                locator: locator.into(),
                mime_type: mime_type.map(str::to_owned),
                telemetry,
            }
        };

        assert!(super::should_preopen_native_codec_media(&make_source(
            MediaSourceKind::AppContainerPath,
            "D:/media/clip.mp4",
            Some("video/mp4"),
            Some(serde_json::json!({ "type": "video" })),
        )));
        assert!(super::should_preopen_native_codec_media(&make_source(
            MediaSourceKind::NativePath,
            "D:/media/clip.osv",
            None,
            None,
        )));

        assert!(!super::should_preopen_native_codec_media(&make_source(
            MediaSourceKind::AppContainerPath,
            "D:/media/photo.png",
            None,
            Some(serde_json::json!({ "type": "image" })),
        )));
        assert!(!super::should_preopen_native_codec_media(&make_source(
            MediaSourceKind::NativePath,
            "D:/media/bgm.mp3",
            Some("audio/mpeg"),
            Some(serde_json::json!({ "type": "audio" })),
        )));
        assert!(!super::should_preopen_native_codec_media(&make_source(
            MediaSourceKind::AppContainerPath,
            "recording://session-1",
            None,
            Some(serde_json::json!({ "type": "video" })),
        )));
        assert!(!super::should_preopen_native_codec_media(&make_source(
            MediaSourceKind::Pool,
            "proj/asset",
            Some("video/mp4"),
            Some(serde_json::json!({ "type": "video" })),
        )));
        assert!(!super::should_preopen_native_codec_media(&make_source(
            MediaSourceKind::RemoteUrl,
            "https://example.com/clip.mp4",
            Some("video/mp4"),
            Some(serde_json::json!({ "type": "video" })),
        )));
    }

    #[tokio::test]
    async fn native_open_media_keeps_session_usable_when_preopen_misses_or_source_is_image() {
        let runtime = HeadlessRuntime::new().expect("initialize runtime");
        let session_id = open_test_session(&runtime).await;
        let preopen_calls = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));

        let calls = preopen_calls.clone();
        let image_handle = runtime
            .open_media_with_preopener(
                &session_id,
                MediaSourceDescriptor {
                    media_id: "cover-image".into(),
                    kind: MediaSourceKind::AppContainerPath,
                    locator: "D:/media/cover.png".into(),
                    mime_type: None,
                    telemetry: Some(serde_json::json!({ "type": "image", "name": "cover.png" })),
                },
                true,
                move |_provider, payload| {
                    calls.lock().push(payload);
                    async { Ok(("native-codec".to_owned(), Ok(serde_json::json!({})))) }
                },
            )
            .await
            .expect("image open skips native-codec preopen");
        assert_eq!(image_handle.media_id, "cover-image");
        assert!(
            preopen_calls.lock().is_empty(),
            "image sources must not invoke native-codec media_open"
        );

        let calls = preopen_calls.clone();
        let missing_handle = runtime
            .open_media_with_preopener(
                &session_id,
                MediaSourceDescriptor {
                    media_id: "missing-video".into(),
                    kind: MediaSourceKind::AppContainerPath,
                    locator: "D:/media/deleted.mp4".into(),
                    mime_type: Some("video/mp4".into()),
                    telemetry: Some(serde_json::json!({ "type": "video", "name": "deleted.mp4" })),
                },
                true,
                move |_provider, payload| {
                    calls.lock().push(payload);
                    async {
                        Ok((
                            "native-codec".to_owned(),
                            Err(
                                r#"{"code":"decoder-open-failed","recoverable":false,"platformDetail":"open: The system cannot find the file specified. (os error 2)"}"#
                                    .to_owned(),
                            ),
                        ))
                    }
                },
            )
            .await
            .expect("missing video preopen failure must not abort session media registration");
        assert_eq!(missing_handle.media_id, "missing-video");
        assert_eq!(preopen_calls.lock().len(), 1);
        assert!(
            runtime.media_owners.lock().is_empty(),
            "failed preopen must not record a live native decoder owner"
        );
        let missing_key = HeadlessRuntime::media_key(&session_id, "missing-video");
        assert!(runtime.export_host.media_source(&missing_key).is_some());

        runtime
            .close_media(&session_id, "missing-video")
            .await
            .expect("closing unpreopened media skips native media_close");

        let calls = preopen_calls.clone();
        let valid_handle = runtime
            .open_media_with_preopener(
                &session_id,
                MediaSourceDescriptor {
                    media_id: "online-video".into(),
                    kind: MediaSourceKind::AppContainerPath,
                    locator: "D:/media/online.mp4".into(),
                    mime_type: Some("video/mp4".into()),
                    telemetry: Some(serde_json::json!({ "type": "video", "name": "online.mp4" })),
                },
                true,
                move |_provider, payload| {
                    calls.lock().push(payload);
                    async {
                        Ok((
                            "com.acme.vaapi-codec".to_owned(),
                            Ok(serde_json::json!({ "width": 1920, "height": 1080 })),
                        ))
                    }
                },
            )
            .await
            .expect("online video records preopen owner");
        assert_eq!(valid_handle.media_id, "online-video");
        let online_key = HeadlessRuntime::media_key(&session_id, "online-video");
        assert_eq!(
            runtime
                .media_owners
                .lock()
                .get(&online_key)
                .map(|(plugin_id, media_id)| (plugin_id.as_str(), media_id.as_str())),
            Some(("com.acme.vaapi-codec", online_key.as_str()))
        );

        runtime.dispose(&session_id).await.expect("dispose session");
    }

    #[tokio::test]
    async fn provider_switch_from_native_to_web_drains_native_media_owners_and_render_driver() {
        let mut runtime = HeadlessRuntime::new().expect("initialize runtime");
        let closed_calls: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let log = closed_calls.clone();
        runtime.media_closer = NativeMediaCloser::Test(Arc::new(move |plugin_id, media_id| {
            log.lock().push((plugin_id.to_owned(), media_id.to_owned()));
            Ok(())
        }));
        let native_hooks: Arc<dyn providers::NativeLeaseResourceHooks> =
            Arc::new(HeadlessNativeLeaseHooks {
                media_owners: runtime.media_owners.clone(),
                native_registry: runtime.native_registry.clone(),
                media_closer: runtime.media_closer.clone(),
                render_state: runtime.render_state.clone(),
                render_driver: runtime.render_driver.clone(),
            });
        let native_id = "com.acme.test-native-codec";
        providers::register_host_runtime_providers_with_hooks(
            &runtime.provider_catalog,
            runtime.worker_bridge.clone(),
            native_id,
            current_platform(),
            "native",
            Some(native_hooks),
        )
        .expect("register test native provider");

        let mut doc = bare_document("native-to-web-switch");
        for capability in [
            providers::PUBLIC_CODEC_CAPABILITY_ID,
            providers::PUBLIC_GPU_CAPABILITY_ID,
        ] {
            doc.providers.insert(
                capability.into(),
                ProviderSelection {
                    extra: Default::default(),
                    provider_id: native_id.into(),
                    capability_version: "v1".into(),
                    config: None,
                },
            );
        }
        let descriptor = runtime
            .open_session(SessionOpenOptions {
                document: doc,
                user_providers: Default::default(),
            })
            .await
            .expect("open native session");
        let session_id = descriptor.session_id.clone();
        assert_eq!(
            descriptor.providers[providers::PUBLIC_CODEC_CAPABILITY_ID].provider_id,
            native_id
        );

        let media_key = HeadlessRuntime::media_key(&session_id, "clip-1");
        runtime.export_host.remember_media(
            media_key.clone(),
            MediaSourceDescriptor {
                media_id: "clip-1".into(),
                kind: MediaSourceKind::NativePath,
                locator: "/media/clip-1.mp4".into(),
                mime_type: Some("video/mp4".into()),
                telemetry: Some(serde_json::json!({ "type": "video" })),
            },
        );
        runtime
            .media_owners
            .lock()
            .insert(media_key.clone(), ("acme-plugin".into(), media_key.clone()));

        let switch = runtime
            .apply(
                &session_id,
                ProjectCommand {
                    kind: rimecut_headless::ProjectCommandKind::ProjectSetProviders,
                    command_id: "switch-to-web".into(),
                    expected_revision: descriptor.revision.counter,
                    payload: serde_json::json!({
                        "providers": {
                            "runtime.media.codec/v1": {
                                "providerId": providers::WEB_CODEC_PROVIDER_ID,
                                "capabilityVersion": "v1"
                            },
                            "runtime.gpu.device/v1": {
                                "providerId": providers::WEB_GPU_PROVIDER_ID,
                                "capabilityVersion": "v1"
                            }
                        }
                    }),
                },
            )
            .await
            .expect("apply provider switch");
        assert!(
            matches!(switch, ProjectCommandResult::Applied { .. }),
            "expected Applied switch result, got {switch:?}"
        );
        assert_eq!(
            closed_calls.lock().as_slice(),
            &[("acme-plugin".to_owned(), media_key.clone())]
        );
        assert!(
            runtime.media_owners.lock().is_empty(),
            "native-to-web provider switch must drain pre-opened media_owners during lease drain"
        );
        assert!(
            runtime.export_host.media_source(&media_key).is_some(),
            "export_host source descriptor must survive codec switch for Web fallback or re-switch"
        );
        assert!(
            !runtime.render_driver.has_session_resources(&session_id),
            "render driver must not retain native resources after provider switch"
        );

        runtime.dispose(&session_id).await.expect("dispose session");
    }

    #[tokio::test]
    async fn provider_switch_propagates_failing_media_close_and_retains_owner_for_subsequent_dispose(
    ) {
        use std::sync::atomic::{AtomicBool, Ordering};

        let mut runtime = HeadlessRuntime::new().expect("initialize runtime");
        let fail_close = Arc::new(AtomicBool::new(true));
        let attempts = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let fail_flag = fail_close.clone();
        let attempt_log = attempts.clone();
        runtime.media_closer = NativeMediaCloser::Test(Arc::new(move |plugin_id, media_id| {
            attempt_log
                .lock()
                .push((plugin_id.to_owned(), media_id.to_owned()));
            if fail_flag.load(Ordering::Acquire) {
                Err("decoder busy".to_owned())
            } else {
                Ok(())
            }
        }));
        let native_hooks: Arc<dyn providers::NativeLeaseResourceHooks> =
            Arc::new(HeadlessNativeLeaseHooks {
                media_owners: runtime.media_owners.clone(),
                native_registry: runtime.native_registry.clone(),
                media_closer: runtime.media_closer.clone(),
                render_state: runtime.render_state.clone(),
                render_driver: runtime.render_driver.clone(),
            });
        let native_id = "com.acme.test-native-codec";
        providers::register_host_runtime_providers_with_hooks(
            &runtime.provider_catalog,
            runtime.worker_bridge.clone(),
            native_id,
            current_platform(),
            "native",
            Some(native_hooks),
        )
        .expect("register test native provider");

        let mut doc = bare_document("native-close-failure");
        for capability in [
            providers::PUBLIC_CODEC_CAPABILITY_ID,
            providers::PUBLIC_GPU_CAPABILITY_ID,
        ] {
            doc.providers.insert(
                capability.into(),
                ProviderSelection {
                    extra: Default::default(),
                    provider_id: native_id.into(),
                    capability_version: "v1".into(),
                    config: None,
                },
            );
        }
        let descriptor = runtime
            .open_session(SessionOpenOptions {
                document: doc,
                user_providers: Default::default(),
            })
            .await
            .expect("open native session");
        let session_id = descriptor.session_id.clone();

        let media_key = HeadlessRuntime::media_key(&session_id, "clip-busy");
        runtime.export_host.remember_media(
            media_key.clone(),
            MediaSourceDescriptor {
                media_id: "clip-busy".into(),
                kind: MediaSourceKind::NativePath,
                locator: "/media/clip-busy.mp4".into(),
                mime_type: Some("video/mp4".into()),
                telemetry: Some(serde_json::json!({ "type": "video" })),
            },
        );
        runtime
            .media_owners
            .lock()
            .insert(media_key.clone(), ("acme-plugin".into(), media_key.clone()));

        let switch = runtime
            .apply(
                &session_id,
                ProjectCommand {
                    kind: rimecut_headless::ProjectCommandKind::ProjectSetProviders,
                    command_id: "switch-fail-close".into(),
                    expected_revision: descriptor.revision.counter,
                    payload: serde_json::json!({
                        "providers": {
                            "runtime.media.codec/v1": {
                                "providerId": providers::WEB_CODEC_PROVIDER_ID,
                                "capabilityVersion": "v1"
                            },
                            "runtime.gpu.device/v1": {
                                "providerId": providers::WEB_GPU_PROVIDER_ID,
                                "capabilityVersion": "v1"
                            }
                        }
                    }),
                },
            )
            .await
            .expect("apply returns command failure");
        let ProjectCommandResult::Failed(failure) = switch else {
            panic!("expected Failed switch result, got {switch:?}");
        };
        assert_eq!(
            failure.error.code,
            rimecut_headless::EngineErrorCode::ProviderRuntimeError
        );
        assert!(
            failure.error.message.contains("native media close failed"),
            "unexpected error message: {}",
            failure.error.message
        );
        assert_eq!(
            failure.error.detail.get("committed"),
            Some(&serde_json::json!(false))
        );
        let live = runtime.describe(&session_id).expect("session remains live");
        assert_eq!(
            live.providers[providers::PUBLIC_CODEC_CAPABILITY_ID].provider_id,
            native_id
        );
        assert_eq!(
            live.providers[providers::PUBLIC_GPU_CAPABILITY_ID].provider_id,
            native_id
        );
        assert!(
            runtime.media_owners.lock().contains_key(&media_key),
            "failed media_close must retain ownership record for retry/dispose"
        );
        assert_eq!(attempts.lock().len(), 1);

        // Once the decoder can close, session dispose retries the retained owner.
        fail_close.store(false, Ordering::Release);
        runtime
            .dispose(&session_id)
            .await
            .expect("dispose retries retained native media owner");
        assert_eq!(attempts.lock().len(), 2);
        assert!(runtime.media_owners.lock().is_empty());
    }
}

#[cfg(test)]
mod frame_owner_tests {
    use super::frame_belongs_to_session;

    #[test]
    fn rejects_frame_release_from_non_owner_session() {
        let owner = Some("session-a".to_owned());
        assert!(!frame_belongs_to_session(owner.as_ref(), "session-b"));
        assert!(frame_belongs_to_session(owner.as_ref(), "session-a"));
    }
}
