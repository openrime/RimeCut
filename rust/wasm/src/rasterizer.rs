use compositor::{MaskMatte, RasterizerFont, TextureRasterizer};
use serde_json::Value;
use wasm_bindgen::prelude::*;

const BUNDLED_FONT_BYTES: &[u8] =
    include_bytes!("../../crates/compositor/tests/fixtures/NotoSans-Regular.ttf");

/// The editable DOM must shape the same fallback face as the texture rasterizer.
/// This one-time host boundary copies the embedded face, not a system substitute.
#[wasm_bindgen(js_name = bundledTextFontBytes)]
pub fn bundled_text_font_bytes() -> Vec<u8> {
    BUNDLED_FONT_BYTES.to_vec()
}

/// Retains a parsed, explicitly supplied font for the renderer lifetime. An
/// empty font selection uses the public bundled OFL fallback on first text.
#[wasm_bindgen(js_name = TextureRecipeRasterizer)]
pub struct WasmTextureRecipeRasterizer {
    font: Option<RasterizerFont>,
}

impl WasmTextureRecipeRasterizer {
    fn ensure_font(&mut self) -> Result<&RasterizerFont, JsValue> {
        if self.font.is_none() {
            self.font = Some(
                RasterizerFont::from_bytes(BUNDLED_FONT_BYTES)
                    .map_err(|error| JsValue::from_str(&error))?,
            );
        }
        self.font
            .as_ref()
            .ok_or_else(|| JsValue::from_str("text rasterizer has no font"))
    }

    fn requires_font(&self, value: &Value) -> bool {
        match value.get("kind").and_then(Value::as_str) {
            Some("text") => true,
            Some("mask-shape") => value.get("shape").and_then(Value::as_str) == Some("text"),
            _ => false,
        }
    }
}

#[wasm_bindgen(js_class = TextureRecipeRasterizer)]
impl WasmTextureRecipeRasterizer {
    #[wasm_bindgen(constructor)]
    pub fn new(font_bytes: &[u8]) -> Result<Self, JsValue> {
        let font = if font_bytes.is_empty() {
            None
        } else {
            Some(
                RasterizerFont::from_bytes(font_bytes)
                    .map_err(|error| JsValue::from_str(&error))?,
            )
        };
        Ok(Self { font })
    }

    /// Only this explicit WASM/host texture-upload boundary copies RGBA bytes.
    /// Layout, shaping, color, mask and graphic geometry are evaluated by
    /// public Rust.
    #[wasm_bindgen(js_name = rasterizeJson)]
    pub fn rasterize_json(&mut self, recipe_json: &str) -> Result<Vec<u8>, JsValue> {
        let value: Value = serde_json::from_str(recipe_json)
            .map_err(|error| JsValue::from_str(&format!("invalid texture recipe: {error}")))?;
        let font = if self.requires_font(&value) {
            Some(self.ensure_font()?)
        } else {
            None
        };
        TextureRasterizer::rasterize_recipe_with_resources(recipe_json, None, font)
            .map_err(|error| JsValue::from_str(&error))
    }

    /// Rasterize a mask whose provider contributed a real RGBA matte. The
    /// recipe's `matteTextureId` is resolved by the host before this call; an
    /// empty matte slice means the provider only contributed geometry.
    #[wasm_bindgen(js_name = rasterizeMaskJson)]
    pub fn rasterize_mask_json(
        &mut self,
        recipe_json: &str,
        matte_rgba: &[u8],
        matte_width: u32,
        matte_height: u32,
    ) -> Result<Vec<u8>, JsValue> {
        let value: Value = serde_json::from_str(recipe_json)
            .map_err(|error| JsValue::from_str(&format!("invalid mask recipe: {error}")))?;
        let matte = if matte_rgba.is_empty() {
            None
        } else {
            Some(MaskMatte::rgba(matte_rgba, matte_width, matte_height))
        };
        let font = if self.requires_font(&value) {
            Some(self.ensure_font()?)
        } else {
            None
        };
        TextureRasterizer::rasterize_recipe_with_resources(recipe_json, matte, font)
            .map_err(|error| JsValue::from_str(&error))
    }
}
