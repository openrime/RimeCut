use fontdue::{Font, FontSettings};
use serde::{Deserialize, Serialize};

/// Placement of an element-local mask canvas inside the frame canvas. The
/// local raster is rounded to whole pixels, then drawn with the same
/// translate/rotate/flip/`drawImage` placement as the TypeScript renderer.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskRasterTransform {
    pub center_x: f32,
    pub center_y: f32,
    pub width: f32,
    pub height: f32,
    #[serde(default)]
    pub rotation_degrees: f32,
    #[serde(default)]
    pub flip_x: bool,
    #[serde(default)]
    pub flip_y: bool,
}

/// One freeform mask anchor. `x`/`y` are offsets from the mask center, and
/// `in_*`/`out_*` are cubic handle offsets relative to the anchor; all are
/// normalized to the element-local mask canvas, matching the authoring
/// `freeformMaskLocalPointToCanvas` composition (so `0,0` is the center and a
/// point outside `[-0.5, 0.5]` falls outside the canvas).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskRasterPoint {
    pub x: f32,
    pub y: f32,
    #[serde(default)]
    pub in_x: f32,
    #[serde(default)]
    pub in_y: f32,
    #[serde(default)]
    pub out_x: f32,
    #[serde(default)]
    pub out_y: f32,
}

/// Text layout parameters for the builtin text mask. `line_height` is the
/// renderer's line-height ratio and `text_align` the mask's alignment.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskRasterText {
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub font_size: f32,
    #[serde(default)]
    pub font_family: String,
    #[serde(default)]
    pub font_weight: String,
    #[serde(default)]
    pub font_style: String,
    #[serde(default)]
    pub letter_spacing: f32,
    #[serde(default = "default_line_height")]
    pub line_height: f32,
    #[serde(default = "default_text_align")]
    pub text_align: String,
    #[serde(default)]
    pub text_decoration: String,
}

impl Default for MaskRasterText {
    fn default() -> Self {
        Self {
            content: String::new(),
            font_size: 0.0,
            font_family: String::new(),
            font_weight: "normal".into(),
            font_style: "normal".into(),
            letter_spacing: 0.0,
            line_height: default_line_height(),
            text_align: default_text_align(),
            text_decoration: "none".into(),
        }
    }
}

fn default_line_height() -> f32 {
    1.2
}

fn default_text_align() -> String {
    "center".into()
}

fn default_scale() -> f32 {
    1.0
}

fn default_stroke_color() -> String {
    "#ffffff".into()
}

fn default_stroke_align() -> String {
    "center".into()
}

fn default_closed() -> bool {
    true
}

fn deserialize_mask_path<'de, D>(deserializer: D) -> Result<Vec<MaskRasterPoint>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<MaskRasterPoint>>::deserialize(deserializer)?.unwrap_or_default())
}

/// Input geometry and style for a shared mask rasterization.
///
/// The older rectangle/ellipse-only form remains valid: without `transform`
/// the recipe is rasterized directly in canvas coordinates. With `transform`,
/// the recipe geometry is element-local and the finished local buffer is
/// placed into the canvas with the element quad transform.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskRasterRecipe {
    pub width: u32,
    pub height: u32,
    pub shape: String,
    #[serde(default)]
    pub x: f32,
    #[serde(default)]
    pub y: f32,
    #[serde(default)]
    pub mask_width: f32,
    #[serde(default)]
    pub mask_height: f32,
    #[serde(default)]
    pub rotation_degrees: f32,
    #[serde(default = "default_scale")]
    pub scale: f32,
    #[serde(default)]
    pub transform: Option<MaskRasterTransform>,
    #[serde(default, deserialize_with = "deserialize_mask_path")]
    pub path: Vec<MaskRasterPoint>,
    #[serde(default = "default_closed")]
    pub closed: bool,
    #[serde(default)]
    pub text: Option<MaskRasterText>,
    #[serde(default)]
    pub stroke_width: f32,
    #[serde(default = "default_stroke_color")]
    pub stroke_color: String,
    #[serde(default = "default_stroke_align")]
    pub stroke_align: String,
    #[serde(default)]
    pub stroke_only: bool,
    #[serde(default)]
    pub matte_texture_id: Option<String>,
    #[serde(default)]
    pub matte_width: u32,
    #[serde(default)]
    pub matte_height: u32,
}

impl Default for MaskRasterRecipe {
    fn default() -> Self {
        Self {
            width: 0,
            height: 0,
            shape: String::new(),
            x: 0.0,
            y: 0.0,
            mask_width: 0.0,
            mask_height: 0.0,
            rotation_degrees: 0.0,
            scale: default_scale(),
            transform: None,
            path: Vec::new(),
            closed: default_closed(),
            text: None,
            stroke_width: 0.0,
            stroke_color: default_stroke_color(),
            stroke_align: default_stroke_align(),
            stroke_only: false,
            matte_texture_id: None,
            matte_width: 0,
            matte_height: 0,
        }
    }
}

/// Neutral JSON recipe for a public graphic definition. `definition_id` and
/// `params` are the registry id and resolved parameter object; the source
/// canvas is the 512px graphic space and is stretched by the layer quad.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphicRasterRecipe {
    pub definition_id: String,
    #[serde(default)]
    pub params: serde_json::Map<String, serde_json::Value>,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
}

/// A provider-supplied pixel-mask matte. R8 mattes expose their alpha through
/// the single channel; RGBA mattes use the alpha channel.
#[derive(Clone, Copy, Debug)]
pub struct MaskMatte<'a> {
    data: &'a [u8],
    width: u32,
    height: u32,
    channels: u8,
}

impl<'a> MaskMatte<'a> {
    pub fn r8(data: &'a [u8], width: u32, height: u32) -> Self {
        Self {
            data,
            width,
            height,
            channels: 1,
        }
    }

    pub fn rgba(data: &'a [u8], width: u32, height: u32) -> Self {
        Self {
            data,
            width,
            height,
            channels: 4,
        }
    }

    fn validate(&self) -> Result<(), String> {
        let expected = (self.width as usize)
            .checked_mul(self.height as usize)
            .and_then(|pixels| pixels.checked_mul(self.channels as usize))
            .ok_or_else(|| "mask matte dimensions exceed addressable memory".to_string())?;
        if self.width == 0 || self.height == 0 || self.data.len() != expected {
            return Err("mask matte dimensions do not match its pixel data".into());
        }
        Ok(())
    }

    fn alpha_at(&self, x: f32, y: f32) -> f32 {
        let width = self.width as usize;
        let height = self.height as usize;
        let channels = self.channels as usize;
        let sample = |ix: usize, iy: usize| -> f32 {
            let offset = (iy.min(height - 1) * width + ix.min(width - 1)) * channels;
            if channels == 1 {
                self.data[offset] as f32 / 255.0
            } else {
                self.data[offset + 3] as f32 / 255.0
            }
        };
        let fx = x.clamp(0.0, self.width as f32 - 1.0);
        let fy = y.clamp(0.0, self.height as f32 - 1.0);
        let x0 = fx.floor() as usize;
        let y0 = fy.floor() as usize;
        let tx = fx - x0 as f32;
        let ty = fy - y0 as f32;
        let top = sample(x0, y0) * (1.0 - tx) + sample(x0 + 1, y0) * tx;
        let bottom = sample(x0, y0 + 1) * (1.0 - tx) + sample(x0 + 1, y0 + 1) * tx;
        top * (1.0 - ty) + bottom * ty
    }
}

/// Input parameters for shared text layout and rasterization.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRasterRecipe {
    pub width: u32,
    pub height: u32,
    pub content: String,
    pub font_size_px: f32,
    pub font_weight: String,
    pub font_style: String,
    pub text_align: String,
    pub letter_spacing: f32,
    pub line_height_px: f32,
    pub color: String,
    pub x: f32,
    pub y: f32,
}

fn default_background_padding_x() -> f32 {
    30.0
}

fn default_background_padding_y() -> f32 {
    42.0
}

/// Resolved text background. Padding is scaled by `font_size_ratio` exactly
/// like the TypeScript renderer; offsets are absolute.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TextRasterBackground {
    pub enabled: bool,
    pub color: String,
    #[serde(default = "default_background_padding_x")]
    pub padding_x: f32,
    #[serde(default = "default_background_padding_y")]
    pub padding_y: f32,
    pub offset_x: f32,
    pub offset_y: f32,
    pub corner_radius: f32,
}

impl Default for TextRasterBackground {
    fn default() -> Self {
        Self {
            enabled: false,
            color: "#000000".into(),
            padding_x: default_background_padding_x(),
            padding_y: default_background_padding_y(),
            offset_x: 0.0,
            offset_y: 0.0,
            corner_radius: 0.0,
        }
    }
}

/// One authored text-animation phase. Durations/staggers are element-local
/// ticks, matching `MediaTime` ticks over the public recipe boundary.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRasterAnimationPhase {
    #[serde(rename = "type")]
    pub kind: String,
    pub duration: f64,
    pub stagger: f64,
    pub unit: String,
    pub easing: Vec<f32>,
}

/// Authored entrance/exit phases. The same structure is used by the editor,
/// so an emitted recipe is the source of truth rather than a second dialect.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TextRasterAnimation {
    pub entrance: Option<TextRasterAnimationPhase>,
    pub exit: Option<TextRasterAnimationPhase>,
}

/// Optional rich-text payload emitted next to the legacy fixed-font fields.
/// Every field defaults to the legacy behavior, so old recipes stay stable.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TextRasterExtras {
    pub background: Option<TextRasterBackground>,
    /// Authored `fontSize / 15`; scales background padding only.
    pub font_size_ratio: Option<f32>,
    pub text_decoration: Option<String>,
    pub text_animation: Option<TextRasterAnimation>,
    pub local_time: Option<f64>,
    pub element_duration: Option<f64>,
}

/// Parsed font retained by a host cache between frames. The original bytes are
/// retained for the shaping engine and are never discovered from host globals.
pub struct RasterizerFont {
    font: Font,
    bytes: Vec<u8>,
}

impl RasterizerFont {
    pub fn from_bytes(font_bytes: &[u8]) -> Result<Self, String> {
        if font_bytes.is_empty() {
            return Err("font bytes are required for text rasterization".into());
        }
        let bytes = if font_bytes.starts_with(b"wOF2") {
            let mut compressed = font_bytes;
            woff2_patched::decode::convert_woff2_to_ttf(&mut compressed)
                .map_err(|error| format!("WOFF2 font decode failed: {error}"))?
        } else {
            font_bytes.to_vec()
        };
        let font = Font::from_bytes(bytes.as_slice(), FontSettings::default())
            .map_err(|error| format!("font parse failed: {error}"))?;
        Ok(Self { font, bytes })
    }
}

/// Platform-independent recipe rasterization. Hosts select and retain font bytes;
/// this type owns all color, geometry, shaping, layout, and pixel math.
pub struct TextureRasterizer;

impl TextureRasterizer {
    pub fn rasterize_solid_color(width: u32, height: u32, color: &str) -> Result<Vec<u8>, String> {
        let pixel = parse_hex_rgba(color)?;
        let mut rgba = vec![0_u8; pixel_count(width, height)?];
        for chunk in rgba.chunks_exact_mut(4) {
            chunk.copy_from_slice(&pixel);
        }
        Ok(rgba)
    }

    pub fn rasterize_linear_gradient(
        width: u32,
        height: u32,
        angle_degrees: f32,
        start_color: &str,
        end_color: &str,
    ) -> Result<Vec<u8>, String> {
        let start = parse_hex_rgba(start_color)?;
        let end = parse_hex_rgba(end_color)?;
        let angle = angle_degrees.to_radians();
        let direction = (angle.cos(), angle.sin());
        let mut rgba = vec![0_u8; pixel_count(width, height)?];
        let max_x = width.saturating_sub(1).max(1) as f32;
        let max_y = height.saturating_sub(1).max(1) as f32;
        for y in 0..height {
            for x in 0..width {
                let nx = x as f32 / max_x * 2.0 - 1.0;
                let ny = y as f32 / max_y * 2.0 - 1.0;
                let t = (((nx * direction.0 + ny * direction.1) + 1.0) * 0.5).clamp(0.0, 1.0);
                let offset = (y as usize * width as usize + x as usize) * 4;
                for channel in 0..4 {
                    rgba[offset + channel] = (start[channel] as f32
                        + (end[channel] as f32 - start[channel] as f32) * t)
                        .round() as u8;
                }
            }
        }
        Ok(rgba)
    }

    /// Rasterize a mask without provider resources. Text masks require a font
    /// and pixel masks require their contributed matte, so callers that have
    /// either resource must use [`Self::rasterize_mask_with_resources`].
    pub fn rasterize_mask(recipe: &MaskRasterRecipe) -> Result<Vec<u8>, String> {
        Self::rasterize_mask_with_resources(recipe, None, None)
    }

    /// Parse and rasterize a neutral mask-shape recipe JSON object. This is the
    /// shared host boundary for providers that do not deserialize the recipe.
    pub fn rasterize_mask_json(recipe_json: &str) -> Result<Vec<u8>, String> {
        let recipe: MaskRasterRecipe = serde_json::from_str(recipe_json)
            .map_err(|error| format!("invalid mask-shape recipe: {error}"))?;
        Self::rasterize_mask(&recipe)
    }

    /// Rasterize a mask with explicit provider resources. `matte` is the real
    /// pixel-mask coverage contributed by the provider; `font` is the font that
    /// text masks reuse from the host's explicit font selection.
    pub fn rasterize_mask_with_resources(
        recipe: &MaskRasterRecipe,
        matte: Option<MaskMatte<'_>>,
        font: Option<&RasterizerFont>,
    ) -> Result<Vec<u8>, String> {
        let (local_width, local_height) = match &recipe.transform {
            Some(transform) => (
                transform.width.round().max(1.0) as u32,
                transform.height.round().max(1.0) as u32,
            ),
            None => (recipe.width, recipe.height),
        };
        if local_width == 0 || local_height == 0 {
            return Err("mask raster dimensions must be non-zero".into());
        }
        let mut local = vec![0_u8; pixel_count(local_width, local_height)?];
        if recipe.stroke_only {
            rasterize_mask_stroke(&mut local, local_width, local_height, recipe, font)?;
        } else {
            rasterize_mask_fill(&mut local, local_width, local_height, recipe, matte, font)?;
        }
        match &recipe.transform {
            None => Ok(local),
            Some(_) if recipe.width == 0 || recipe.height == 0 => {
                Err("transformed mask recipe is missing canvas dimensions".into())
            }
            Some(transform) => composite_mask_transform(
                &local,
                local_width,
                local_height,
                recipe.width,
                recipe.height,
                transform,
            ),
        }
    }

    /// Rasterize a public graphic definition at its 512px source size. The
    /// returned RGBA uses the definition's fill and aligned stroke colors.
    pub fn rasterize_graphic(recipe: &GraphicRasterRecipe) -> Result<Vec<u8>, String> {
        rasterize_graphic_recipe(recipe)
    }

    /// Generic neutral recipe entry point used by hosts that receive a single
    /// JSON object. Text masks/text need a host font; pixel masks need their
    /// contributed matte; use [`Self::rasterize_recipe_with_resources`] then.
    pub fn rasterize_recipe_json(recipe_json: &str) -> Result<Vec<u8>, String> {
        Self::rasterize_recipe_with_resources(recipe_json, None, None)
    }

    /// Generic neutral recipe entry point with explicit provider resources.
    pub fn rasterize_recipe_with_resources(
        recipe_json: &str,
        matte: Option<MaskMatte<'_>>,
        font: Option<&RasterizerFont>,
    ) -> Result<Vec<u8>, String> {
        let value: serde_json::Value = serde_json::from_str(recipe_json)
            .map_err(|error| format!("invalid texture recipe: {error}"))?;
        let kind = value
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "texture recipe is missing kind".to_string())?
            .to_owned();
        match kind.as_str() {
            "solid-color" => {
                let width = recipe_u32(&value, "width")?;
                let height = recipe_u32(&value, "height")?;
                let color = recipe_str(&value, "color")?;
                Self::rasterize_solid_color(width, height, color)
            }
            "linear-gradient" => {
                let width = recipe_u32(&value, "width")?;
                let height = recipe_u32(&value, "height")?;
                let angle = value
                    .get("angleDegrees")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or(0.0) as f32;
                let start = recipe_str(&value, "startColor")?;
                let end = recipe_str(&value, "endColor")?;
                Self::rasterize_linear_gradient(width, height, angle, start, end)
            }
            "mask-shape" => {
                let recipe: MaskRasterRecipe = serde_json::from_value(value)
                    .map_err(|error| format!("invalid mask recipe: {error}"))?;
                Self::rasterize_mask_with_resources(&recipe, matte, font)
            }
            "graphic" => {
                let recipe: GraphicRasterRecipe = serde_json::from_value(value)
                    .map_err(|error| format!("invalid graphic recipe: {error}"))?;
                Self::rasterize_graphic(&recipe)
            }
            "text" => {
                let recipe: TextRasterRecipe = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid text recipe: {error}"))?;
                let extras: TextRasterExtras = serde_json::from_value(value)
                    .map_err(|error| format!("invalid text recipe extras: {error}"))?;
                let font =
                    font.ok_or_else(|| "text recipe requires an explicit font".to_string())?;
                Self::rasterize_text_with_font_extras(&recipe, &extras, font)
            }
            "css-background" => {
                let width = recipe_u32(&value, "width")?;
                let height = recipe_u32(&value, "height")?;
                let css = recipe_str(&value, "css")?;
                crate::rasterize_css_background(width, height, css)
            }
            other => Err(format!("unsupported texture recipe kind: {other}")),
        }
    }

    /// Rasterize text using a real Unicode shaping pass. `font_bytes` is an
    /// explicit host-selected font, so this code is deterministic on desktop,
    /// mobile, and Web materializers and never performs system font discovery.
    pub fn rasterize_text(recipe: &TextRasterRecipe, font_bytes: &[u8]) -> Result<Vec<u8>, String> {
        let font = RasterizerFont::from_bytes(font_bytes)?;
        Self::rasterize_text_with_font(recipe, &font)
    }

    /// Return glyph IDs after Unicode shaping for diagnostics and fixed-font
    /// baselines; this is the same shaping engine used by rasterize_text.
    pub fn shaped_glyph_ids(font_bytes: &[u8], text: &str) -> Result<Vec<u16>, String> {
        let font = RasterizerFont::from_bytes(font_bytes)?;
        let face = rustybuzz::Face::from_slice(&font.bytes, 0)
            .ok_or_else(|| "font face has no usable outline".to_string())?;
        let mut buffer = rustybuzz::UnicodeBuffer::new();
        buffer.push_str(text);
        buffer.guess_segment_properties();
        Ok(rustybuzz::shape(&face, &[], buffer)
            .glyph_infos()
            .iter()
            .map(|info| info.glyph_id as u16)
            .collect())
    }

    pub fn rasterize_text_with_font(
        recipe: &TextRasterRecipe,
        rasterizer_font: &RasterizerFont,
    ) -> Result<Vec<u8>, String> {
        Self::rasterize_text_with_font_extras(recipe, &TextRasterExtras::default(), rasterizer_font)
    }

    /// Rasterize text with the optional rich-text payload. Every extra defaults
    /// to the legacy fixed-font behavior, so hosts that only have the base
    /// fields keep byte-identical output. Style selection is validated here
    /// rather than dropped silently: italic/oblique faces are accepted and an
    /// upright supplied face is synthesized; bold is synthesized only when the
    /// supplied face is not bold.
    pub fn rasterize_text_with_font_extras(
        recipe: &TextRasterRecipe,
        extras: &TextRasterExtras,
        rasterizer_font: &RasterizerFont,
    ) -> Result<Vec<u8>, String> {
        let face = rustybuzz::Face::from_slice(&rasterizer_font.bytes, 0)
            .ok_or_else(|| "font face has no usable outline".to_string())?;
        let style = resolve_text_face_style(recipe, &face)?;
        let decoration = parse_text_decoration(extras.text_decoration.as_deref())?;
        let background = parse_text_background(extras.background.as_ref())?;
        let animation = parse_text_animation(extras.text_animation.as_ref())?;
        let color = parse_hex_rgba(&recipe.color)?;
        let font_size_ratio = extras.font_size_ratio.unwrap_or(1.0);
        if !font_size_ratio.is_finite() || font_size_ratio < 0.0 {
            return Err("text fontSizeRatio must be a finite non-negative number".into());
        }
        let mut rgba = vec![0_u8; pixel_count(recipe.width, recipe.height)?];
        let layout = text_layout(recipe, &face, animation.as_ref())?;
        if let Some(background) = background {
            draw_text_background(&mut rgba, recipe, font_size_ratio, &background, &layout)?;
        }
        if let (Some(animation), Some(local_time), Some(element_duration)) =
            (animation, extras.local_time, extras.element_duration)
        {
            draw_animated_text(
                &mut rgba,
                recipe,
                &layout,
                rasterizer_font,
                color,
                style,
                animation.config,
                local_time,
                element_duration,
            )?;
        } else {
            for line in &layout.lines {
                for glyph in &line.glyphs {
                    draw_text_glyph(
                        &mut rgba,
                        recipe.width,
                        recipe.height,
                        rasterizer_font,
                        line,
                        glyph,
                        recipe.font_size_px,
                        1.0,
                        1.0,
                        0.0,
                        0.0,
                        0.0,
                        color,
                        style,
                    );
                }
            }
            draw_text_run_decorations(&mut rgba, recipe, &layout, decoration, color)?;
        }
        Ok(rgba)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct TextFaceStyle {
    /// Horizontal shear applied to an upright supplied face for italic/oblique.
    shear: f32,
    /// Extra horizontal emboldening passes used when the supplied face is not bold.
    bold_steps: i32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum TextDecorationKind {
    None,
    Underline,
    LineThrough,
}

fn resolve_text_face_style(
    recipe: &TextRasterRecipe,
    face: &rustybuzz::Face,
) -> Result<TextFaceStyle, String> {
    let requested = recipe.font_style.trim().to_ascii_lowercase();
    let wants_slanted = match requested.as_str() {
        "normal" => false,
        "italic" | "oblique" => true,
        other => {
            return Err(format!(
                "unsupported text fontStyle \"{other}\"; expected normal, italic, or oblique"
            ));
        }
    };
    let face_slanted = face.is_italic() || face.is_oblique();
    let shear = if wants_slanted && !face_slanted {
        (14.0_f32).to_radians().tan()
    } else {
        0.0
    };
    let wants_bold = recipe.font_weight.eq_ignore_ascii_case("bold")
        || recipe
            .font_weight
            .trim()
            .parse::<u16>()
            .map(|weight| weight >= 600)
            .unwrap_or(false);
    let bold_steps = if wants_bold && !face.is_bold() {
        ((recipe.font_size_px * 0.03).round() as i32).clamp(1, 4)
    } else {
        0
    };
    Ok(TextFaceStyle { shear, bold_steps })
}

fn parse_text_decoration(value: Option<&str>) -> Result<TextDecorationKind, String> {
    match value.unwrap_or("none").trim().to_ascii_lowercase().as_str() {
        "" | "none" => Ok(TextDecorationKind::None),
        "underline" => Ok(TextDecorationKind::Underline),
        "line-through" => Ok(TextDecorationKind::LineThrough),
        other => Err(format!(
            "unsupported textDecoration \"{other}\"; expected none, underline, or line-through"
        )),
    }
}

fn parse_text_background(
    background: Option<&TextRasterBackground>,
) -> Result<Option<TextRasterBackground>, String> {
    let Some(background) = background else {
        return Ok(None);
    };
    if !background.enabled
        || background.color.is_empty()
        || background.color.eq_ignore_ascii_case("transparent")
    {
        return Ok(None);
    }
    parse_hex_rgba(&background.color)
        .map_err(|error| format!("invalid text background color: {error}"))?;
    for (name, value) in [
        ("paddingX", background.padding_x),
        ("paddingY", background.padding_y),
        ("offsetX", background.offset_x),
        ("offsetY", background.offset_y),
        ("cornerRadius", background.corner_radius),
    ] {
        if !value.is_finite() {
            return Err(format!("text background {name} must be finite"));
        }
    }
    Ok(Some(background.clone()))
}

#[derive(Clone, Debug)]
struct ParsedTextAnimation {
    config: TextRasterAnimation,
    unit: String,
}

fn parse_text_animation(
    animation: Option<&TextRasterAnimation>,
) -> Result<Option<ParsedTextAnimation>, String> {
    let Some(animation) = animation else {
        return Ok(None);
    };
    if animation.entrance.is_none() && animation.exit.is_none() {
        return Ok(None);
    }
    if let Some(phase) = &animation.entrance {
        validate_animation_phase(phase, true)?;
    }
    if let Some(phase) = &animation.exit {
        validate_animation_phase(phase, false)?;
    }
    // TS uses `entrance?.unit ?? exit?.unit ?? "character"`.
    let unit = animation
        .entrance
        .as_ref()
        .or(animation.exit.as_ref())
        .map(|phase| phase.unit.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "character".into());
    if !matches!(unit.as_str(), "character" | "word" | "line") {
        return Err(format!(
            "unsupported text animation unit \"{unit}\"; expected character, word, or line"
        ));
    }
    Ok(Some(ParsedTextAnimation {
        config: normalize_text_animation(animation),
        unit,
    }))
}

fn normalize_text_animation(animation: &TextRasterAnimation) -> TextRasterAnimation {
    let normalize = |phase: &TextRasterAnimationPhase| TextRasterAnimationPhase {
        kind: phase.kind.trim().to_ascii_lowercase(),
        duration: phase.duration,
        stagger: phase.stagger,
        unit: phase.unit.trim().to_ascii_lowercase(),
        easing: phase.easing.clone(),
    };
    TextRasterAnimation {
        entrance: animation.entrance.as_ref().map(normalize),
        exit: animation.exit.as_ref().map(normalize),
    }
}

fn validate_animation_phase(
    phase: &TextRasterAnimationPhase,
    entrance: bool,
) -> Result<(), String> {
    let kind = phase.kind.trim().to_ascii_lowercase();
    let supported = if entrance {
        matches!(
            kind.as_str(),
            "typewriter" | "fade-per-char" | "bounce-in" | "slide-up" | "wave"
        )
    } else {
        matches!(kind.as_str(), "fade-out" | "dissolve" | "slide-down")
    };
    if !supported {
        let phase_name = if entrance { "entrance" } else { "exit" };
        return Err(format!(
            "unsupported text animation {phase_name} type \"{kind}\""
        ));
    }
    if !phase.duration.is_finite() || !phase.stagger.is_finite() {
        return Err("text animation duration/stagger must be finite".into());
    }
    let unit = phase.unit.trim().to_ascii_lowercase();
    if !matches!(unit.as_str(), "character" | "word" | "line") {
        return Err(format!(
            "unsupported text animation unit \"{unit}\"; expected character, word, or line"
        ));
    }
    if phase.easing.len() != 4 || phase.easing.iter().any(|value| !value.is_finite()) {
        return Err("text animation easing must contain four finite numbers".into());
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq)]
struct TextLayoutGlyph {
    glyph_id: u16,
    cluster: usize,
    pen_x: f32,
    x_offset: f32,
    y_offset: f32,
}

#[derive(Clone, Debug, PartialEq)]
struct TextLayoutLine {
    content: String,
    start_pen: f32,
    width: f32,
    baseline: f32,
    /// Vertical pivot for text-unit scaling, before converting to a baseline.
    center_y: f32,
    /// Baseline relative to the recipe anchor; used by decorations.
    line_y: f32,
    /// Actual ink ascent/descent for the line (fallbacks when empty).
    ink_ascent: f32,
    ink_descent: f32,
    glyphs: Vec<TextLayoutGlyph>,
}

#[derive(Clone, Debug, PartialEq)]
struct TextLayout {
    lines: Vec<TextLayoutLine>,
    font_size: f32,
    line_height: f32,
    max_width: f32,
}

fn text_layout(
    recipe: &TextRasterRecipe,
    face: &rustybuzz::Face,
    animation: Option<&ParsedTextAnimation>,
) -> Result<TextLayout, String> {
    let scale = recipe.font_size_px / face.units_per_em() as f32;
    let line_height = if recipe.line_height_px > 0.0 {
        recipe.line_height_px
    } else {
        recipe.font_size_px
    };
    let line_count = recipe.content.split('\n').count();
    let block_height = line_height * line_count as f32;
    // `y` is the center of the line box, as in the editable DOM overlay.
    // Glyph rasterization takes an alphabetic baseline, not that center.
    let baseline_offset = (face.ascender() as f32 + face.descender() as f32) * scale / 2.0;
    let first_line_center = recipe.y - block_height / 2.0 + line_height / 2.0;
    let letter_spacing = recipe.letter_spacing;
    // Letter spacing separates grapheme clusters; optional ligatures must not
    // merge those clusters when the caller requests tracking. Character
    // animations draw one unit at a time in TS, so cross-character ligatures
    // are disabled there as well.
    let no_optional_ligatures = [
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"liga"), 0, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"clig"), 0, ..),
    ];
    let character_units = animation.is_some_and(|animation| animation.unit == "character");
    let features = if letter_spacing == 0.0 && !character_units {
        &[][..]
    } else {
        &no_optional_ligatures[..]
    };
    let mut lines = Vec::with_capacity(line_count);
    let mut max_width: f32 = 0.0;
    for (line_index, content) in recipe.content.split('\n').enumerate() {
        let mut buffer = rustybuzz::UnicodeBuffer::new();
        buffer.push_str(content);
        buffer.guess_segment_properties();
        let shaped = rustybuzz::shape(face, features, buffer);
        let glyph_infos = shaped.glyph_infos();
        let spacing_gaps = glyph_infos
            .windows(2)
            .filter(|pair| pair[0].cluster != pair[1].cluster)
            .count();
        let width = shaped
            .glyph_positions()
            .iter()
            .map(|position| position.x_advance as f32 * scale)
            .sum::<f32>()
            + letter_spacing * spacing_gaps as f32;
        let mut pen_x = match recipe.text_align.as_str() {
            "left" => recipe.x,
            "right" => recipe.x - width,
            _ => recipe.x - width / 2.0,
        };
        let start_pen = pen_x;
        let center_y = first_line_center + line_index as f32 * line_height;
        let baseline = center_y + baseline_offset;
        let mut glyphs = Vec::with_capacity(glyph_infos.len());
        let mut ink_ascent: f32 = 0.0;
        let mut ink_descent: f32 = 0.0;
        for (index, (info, position)) in glyph_infos
            .iter()
            .zip(shaped.glyph_positions().iter())
            .enumerate()
        {
            let glyph_id = u16::try_from(info.glyph_id)
                .map_err(|_| "shaped glyph index exceeds the font glyph range".to_string())?;
            if let Some(bounds) = face.glyph_bounding_box(rustybuzz::ttf_parser::GlyphId(glyph_id))
            {
                ink_ascent = ink_ascent.max(bounds.y_max as f32 * scale);
                ink_descent = ink_descent.max(-(bounds.y_min as f32) * scale);
            }
            glyphs.push(TextLayoutGlyph {
                glyph_id,
                cluster: info.cluster as usize,
                pen_x,
                x_offset: position.x_offset as f32 * scale,
                y_offset: position.y_offset as f32 * scale,
            });
            pen_x += position.x_advance as f32 * scale;
            if glyph_infos
                .get(index + 1)
                .is_some_and(|next| next.cluster != info.cluster)
            {
                pen_x += letter_spacing;
            }
        }
        max_width = max_width.max(width);
        lines.push(TextLayoutLine {
            content: content.to_owned(),
            start_pen,
            width,
            baseline,
            center_y,
            line_y: baseline - recipe.y,
            ink_ascent: if ink_ascent > 0.0 {
                ink_ascent
            } else {
                recipe.font_size_px * 0.8
            },
            ink_descent: ink_descent,
            glyphs,
        });
    }
    Ok(TextLayout {
        lines,
        font_size: recipe.font_size_px,
        line_height,
        max_width,
    })
}

fn draw_text_background(
    rgba: &mut [u8],
    recipe: &TextRasterRecipe,
    font_size_ratio: f32,
    background: &TextRasterBackground,
    layout: &TextLayout,
) -> Result<(), String> {
    if !font_size_ratio.is_finite() || font_size_ratio < 0.0 {
        return Err("text fontSizeRatio must be a finite non-negative number".into());
    }
    let color = parse_hex_rgba(&background.color)?;
    let text_left = match recipe.text_align.as_str() {
        "left" => 0.0,
        "right" => -layout.max_width,
        _ => -layout.max_width / 2.0,
    };
    let block_height = layout.line_height * layout.lines.len() as f32;
    let padding_x = background.padding_x * font_size_ratio;
    let padding_y = background.padding_y * font_size_ratio;
    let left = recipe.x + text_left - padding_x + background.offset_x;
    let top = recipe.y - block_height / 2.0 - padding_y + background.offset_y;
    let right = recipe.x + text_left + layout.max_width + padding_x + background.offset_x;
    let bottom = recipe.y + block_height / 2.0 + padding_y + background.offset_y;
    if right <= left || bottom <= top {
        return Ok(());
    }
    let corner = (background.corner_radius / 100.0).clamp(0.0, 1.0);
    let radius = (right - left).min(bottom - top) / 2.0 * corner;
    let contour = rounded_rect_contour(left, top, right, bottom, radius);
    fill_polygon_color(rgba, recipe.width, recipe.height, &contour, color);
    Ok(())
}

fn draw_text_run_decorations(
    rgba: &mut [u8],
    recipe: &TextRasterRecipe,
    layout: &TextLayout,
    decoration: TextDecorationKind,
    color: [u8; 4],
) -> Result<(), String> {
    if decoration == TextDecorationKind::None {
        return Ok(());
    }
    let thickness = (layout.font_size * 0.07).max(1.0);
    for line in &layout.lines {
        // Same metrics contract as `getMetricAscent/Descent`: real ink bounds
        // with the TS 0.8/0.2 font-size fallback when a line has no ink.
        let ascent = if line.ink_ascent > 0.0 {
            line.ink_ascent
        } else {
            layout.font_size * 0.8
        };
        let descent = if line.ink_descent > 0.0 {
            line.ink_descent
        } else {
            0.0
        };
        let start_x = match recipe.text_align.as_str() {
            "left" => recipe.x,
            "right" => recipe.x - line.width,
            _ => recipe.x - line.width / 2.0,
        };
        let y = match decoration {
            TextDecorationKind::Underline => recipe.y + line.line_y + descent + thickness,
            TextDecorationKind::LineThrough => recipe.y + line.line_y - (ascent - descent) * 0.35,
            TextDecorationKind::None => continue,
        };
        fill_blended_rect(
            rgba,
            recipe.width,
            recipe.height,
            start_x,
            y,
            start_x + line.width,
            y + thickness,
            color,
        );
    }
    Ok(())
}

fn fill_blended_rect(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
    color: [u8; 4],
) {
    let start_x = left.max(0.0).ceil() as u32;
    let end_x = (right.max(0.0).ceil() as u32).min(width);
    let start_y = top.max(0.0).ceil() as u32;
    let end_y = (bottom.max(0.0).ceil() as u32).min(height);
    for py in start_y..end_y {
        for px in start_x..end_x {
            blend_pixel(rgba, width, px, py, color);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct TextUnitTransform {
    opacity: f32,
    translate_x: f32,
    translate_y: f32,
    scale: f32,
}

impl TextUnitTransform {
    const IDENTITY: Self = Self {
        opacity: 1.0,
        translate_x: 0.0,
        translate_y: 0.0,
        scale: 1.0,
    };
}

struct TextAnimationUnit {
    line_index: usize,
    glyphs: Vec<usize>,
    start_pen: f32,
}

fn cubic_bezier_point(progress: f64, first: f64, second: f64) -> f64 {
    let inverse = 1.0 - progress;
    let p1 = 0.0;
    let p3 = 1.0;
    inverse * inverse * inverse * p1
        + 3.0 * inverse * inverse * progress * first
        + 3.0 * inverse * progress * progress * second
        + progress * progress * progress * p3
}

fn ease_text_progress(progress: f64, easing: &[f32]) -> f64 {
    if progress <= 0.0 {
        return 0.0;
    }
    if progress >= 1.0 {
        return 1.0;
    }
    let first = easing[0] as f64;
    let second = easing[1] as f64;
    let third = easing[2] as f64;
    let fourth = easing[3] as f64;
    let mut lower = 0.0;
    let mut upper = 1.0;
    for _ in 0..20 {
        let mid = (lower + upper) / 2.0;
        let x = cubic_bezier_point(mid, first, third);
        if x < progress {
            lower = mid;
        } else {
            upper = mid;
        }
    }
    cubic_bezier_point((lower + upper) / 2.0, second, fourth)
}

fn compute_entrance_transform(kind: &str, progress: f64, font_size: f32) -> TextUnitTransform {
    match kind {
        "typewriter" => TextUnitTransform {
            opacity: if progress > 0.0 { 1.0 } else { 0.0 },
            ..TextUnitTransform::IDENTITY
        },
        "fade-per-char" => TextUnitTransform {
            opacity: progress as f32,
            ..TextUnitTransform::IDENTITY
        },
        "bounce-in" => {
            let overshoot = if progress < 1.0 {
                1.0 + 0.3 * (progress * std::f64::consts::PI).sin()
            } else {
                1.0
            };
            let scale = (progress * overshoot) as f32;
            TextUnitTransform {
                opacity: (progress * 2.0).min(1.0) as f32,
                scale,
                ..TextUnitTransform::IDENTITY
            }
        }
        "slide-up" => TextUnitTransform {
            opacity: progress as f32,
            translate_y: ((1.0 - progress) * font_size as f64 * 0.5) as f32,
            ..TextUnitTransform::IDENTITY
        },
        "wave" => TextUnitTransform {
            opacity: (progress * 2.0).min(1.0) as f32,
            translate_y: ((1.0 - progress) * font_size as f64 * -0.3) as f32,
            ..TextUnitTransform::IDENTITY
        },
        _ => TextUnitTransform::IDENTITY,
    }
}

fn compute_exit_transform(kind: &str, progress: f64, font_size: f32) -> TextUnitTransform {
    let remaining = 1.0 - progress;
    match kind {
        "fade-out" => TextUnitTransform {
            opacity: remaining as f32,
            ..TextUnitTransform::IDENTITY
        },
        "dissolve" => TextUnitTransform {
            opacity: remaining as f32,
            scale: (1.0 + progress * 0.2) as f32,
            ..TextUnitTransform::IDENTITY
        },
        "slide-down" => TextUnitTransform {
            opacity: remaining as f32,
            translate_y: (progress * font_size as f64 * 0.5) as f32,
            ..TextUnitTransform::IDENTITY
        },
        _ => TextUnitTransform::IDENTITY,
    }
}

fn evaluate_text_unit_transform(
    config: &TextRasterAnimation,
    unit_index: usize,
    total_units: usize,
    local_time: f64,
    element_duration: f64,
    font_size: f32,
) -> TextUnitTransform {
    let mut result = TextUnitTransform::IDENTITY;
    if let Some(entrance) = &config.entrance {
        let unit_start = entrance.stagger * unit_index as f64;
        if entrance.duration > 0.0 {
            let raw = (local_time - unit_start) / entrance.duration;
            let progress = ease_text_progress(raw.clamp(0.0, 1.0), &entrance.easing);
            result = compute_entrance_transform(&entrance.kind, progress, font_size);
        }
    }
    if let Some(exit) = &config.exit {
        let total_exit_span = exit.duration + exit.stagger * (total_units.saturating_sub(1)) as f64;
        let exit_start = element_duration - total_exit_span;
        let unit_start = exit_start + exit.stagger * unit_index as f64;
        if exit.duration > 0.0 && local_time >= exit_start {
            let raw = (local_time - unit_start) / exit.duration;
            let progress = ease_text_progress(raw.clamp(0.0, 1.0), &exit.easing);
            let exit_transform = compute_exit_transform(&exit.kind, progress, font_size);
            result = TextUnitTransform {
                opacity: result.opacity * exit_transform.opacity,
                translate_x: result.translate_x + exit_transform.translate_x,
                translate_y: result.translate_y + exit_transform.translate_y,
                scale: result.scale * exit_transform.scale,
            };
        }
    }
    result
}

fn text_animation_units(layout: &TextLayout, unit: &str) -> Result<Vec<TextAnimationUnit>, String> {
    let mut units = Vec::new();
    for (line_index, line) in layout.lines.iter().enumerate() {
        let ranges: Vec<(usize, usize)> = match unit {
            "line" => vec![(0, line.content.len())],
            "character" => line
                .content
                .char_indices()
                .map(|(start, character)| (start, start + character.len_utf8()))
                .collect(),
            "word" => {
                let mut ranges = Vec::new();
                let mut current: Option<(usize, bool)> = None;
                for (index, character) in line.content.char_indices() {
                    let whitespace = character.is_whitespace();
                    match current {
                        Some((_, was_whitespace)) if was_whitespace == whitespace => {}
                        Some((start, _)) => {
                            ranges.push((start, index));
                            current = Some((index, whitespace));
                        }
                        None => current = Some((index, whitespace)),
                    }
                }
                if let Some((start, _)) = current {
                    ranges.push((start, line.content.len()));
                }
                ranges
            }
            other => {
                return Err(format!(
                    "unsupported text animation unit \"{other}\"; expected character, word, or line"
                ));
            }
        };
        if ranges.is_empty() {
            continue;
        }
        let mut glyph_units = vec![Vec::new(); ranges.len()];
        for (glyph_index, glyph) in line.glyphs.iter().enumerate() {
            let unit_index = ranges
                .partition_point(|(start, _)| *start <= glyph.cluster)
                .saturating_sub(1);
            if let Some(target) = glyph_units.get_mut(unit_index) {
                target.push(glyph_index);
            }
        }
        for (unit_index, (_, end)) in ranges.iter().enumerate() {
            let glyphs = std::mem::take(&mut glyph_units[unit_index]);
            let start_pen = glyphs
                .first()
                .map(|glyph_index| line.glyphs[*glyph_index].pen_x)
                .or_else(|| {
                    line.glyphs
                        .iter()
                        .find(|glyph| glyph.cluster >= *end)
                        .map(|glyph| glyph.pen_x)
                })
                .unwrap_or(line.start_pen + line.width);
            units.push(TextAnimationUnit {
                line_index,
                glyphs,
                start_pen,
            });
        }
    }
    Ok(units)
}

#[allow(clippy::too_many_arguments)]
fn draw_text_glyph(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    font: &RasterizerFont,
    line: &TextLayoutLine,
    glyph: &TextLayoutGlyph,
    font_size: f32,
    scale: f32,
    opacity: f32,
    origin_x: f32,
    translate_x: f32,
    translate_y: f32,
    color: [u8; 4],
    style: TextFaceStyle,
) {
    if !(opacity > 0.0) {
        return;
    }
    let identity = (scale - 1.0).abs() <= f32::EPSILON && translate_x == 0.0 && translate_y == 0.0;
    let raster_size = if identity {
        font_size
    } else {
        font_size * scale
    };
    if !(raster_size > 0.0) {
        return;
    }
    let (metrics, bitmap) = font.font.rasterize_indexed(glyph.glyph_id, raster_size);
    if metrics.width == 0 || metrics.height == 0 {
        return;
    }
    let (glyph_x, glyph_y) = if identity {
        (
            glyph.pen_x + glyph.x_offset + metrics.xmin as f32,
            line.baseline - glyph.y_offset - metrics.height as f32 - metrics.ymin as f32,
        )
    } else {
        let local_x = (glyph.pen_x + glyph.x_offset - origin_x) * scale + metrics.xmin as f32;
        let local_y = -glyph.y_offset * scale - metrics.height as f32 - metrics.ymin as f32;
        (
            origin_x + translate_x + local_x,
            line.center_y + (line.baseline - line.center_y) * scale + translate_y + local_y,
        )
    };
    blend_text_glyph(
        rgba,
        width,
        height,
        glyph_x.round() as i32,
        glyph_y.round() as i32,
        metrics.width,
        metrics.height,
        metrics.ymin,
        &bitmap,
        color,
        style,
        opacity,
    );
}

#[allow(clippy::too_many_arguments)]
fn blend_text_glyph(
    rgba: &mut [u8],
    canvas_width: u32,
    canvas_height: u32,
    x: i32,
    y: i32,
    glyph_width: usize,
    glyph_height: usize,
    glyph_ymin: i32,
    bitmap: &[u8],
    color: [u8; 4],
    style: TextFaceStyle,
    opacity: f32,
) {
    if style.shear == 0.0 && style.bold_steps == 0 && opacity >= 1.0 {
        blend_glyph(
            rgba,
            canvas_width,
            canvas_height,
            x,
            y,
            glyph_width,
            glyph_height,
            bitmap,
            color,
        );
        return;
    }
    let opacity = opacity.clamp(0.0, 1.0);
    let base_alpha = (color[3] as f32 * opacity).round() as u32;
    if base_alpha == 0 {
        return;
    }
    let baseline_row = glyph_height as f32 + glyph_ymin as f32;
    for pass in 0..=style.bold_steps {
        for row in 0..glyph_height {
            let shear_offset = if style.shear == 0.0 {
                0
            } else {
                (style.shear * (baseline_row - row as f32)).round() as i32
            };
            let py = y + row as i32;
            if py < 0 || py >= canvas_height as i32 {
                continue;
            }
            for column in 0..glyph_width {
                let px = x + pass + shear_offset + column as i32;
                if px < 0 || px >= canvas_width as i32 {
                    continue;
                }
                let coverage = bitmap[row * glyph_width + column] as u32;
                let source_alpha = coverage * base_alpha / 255;
                if source_alpha == 0 {
                    continue;
                }
                let offset = (py as usize * canvas_width as usize + px as usize) * 4;
                let destination_alpha = rgba[offset + 3] as u32;
                let inverse = 255 - source_alpha;
                let alpha_numerator = source_alpha * 255 + destination_alpha * inverse;
                for channel in 0..3 {
                    let color_numerator = color[channel] as u32 * source_alpha * 255
                        + rgba[offset + channel] as u32 * destination_alpha * inverse;
                    rgba[offset + channel] =
                        ((color_numerator + alpha_numerator / 2) / alpha_numerator) as u8;
                }
                rgba[offset + 3] = ((alpha_numerator + 127) / 255) as u8;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_animated_text(
    rgba: &mut [u8],
    recipe: &TextRasterRecipe,
    layout: &TextLayout,
    font: &RasterizerFont,
    color: [u8; 4],
    style: TextFaceStyle,
    animation: TextRasterAnimation,
    local_time: f64,
    element_duration: f64,
) -> Result<(), String> {
    if !local_time.is_finite() || !element_duration.is_finite() {
        return Err("text animation times must be finite".into());
    }
    let unit = animation
        .entrance
        .as_ref()
        .or(animation.exit.as_ref())
        .map(|phase| phase.unit.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "character".into());
    let units = text_animation_units(layout, &unit)?;
    let total_units = units.len();
    for (unit_index, animation_unit) in units.iter().enumerate() {
        let transform = evaluate_text_unit_transform(
            &animation,
            unit_index,
            total_units,
            local_time,
            element_duration,
            layout.font_size,
        );
        if !(transform.opacity > 0.0) || !(transform.scale > 0.0) {
            continue;
        }
        let line = &layout.lines[animation_unit.line_index];
        let origin_x = if unit == "line" {
            recipe.x
        } else {
            animation_unit.start_pen
        };
        for glyph_index in &animation_unit.glyphs {
            draw_text_glyph(
                rgba,
                recipe.width,
                recipe.height,
                font,
                line,
                &line.glyphs[*glyph_index],
                layout.font_size,
                transform.scale,
                transform.opacity,
                origin_x,
                transform.translate_x,
                transform.translate_y,
                color,
                style,
            );
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct LocalPoint {
    x: f32,
    y: f32,
}

impl LocalPoint {
    fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
}

fn radians(degrees: f32) -> f32 {
    degrees.to_radians()
}

fn rotate_offset(offset: LocalPoint, degrees: f32) -> LocalPoint {
    if degrees == 0.0 {
        return offset;
    }
    let angle = radians(degrees);
    let (sin, cos) = angle.sin_cos();
    LocalPoint::new(
        offset.x * cos - offset.y * sin,
        offset.x * sin + offset.y * cos,
    )
}

fn stroke_offset(recipe: &MaskRasterRecipe) -> f32 {
    if recipe.stroke_width <= 0.0 {
        return 0.0;
    }
    match recipe.stroke_align.as_str() {
        "inside" => -recipe.stroke_width / 2.0,
        "outside" => recipe.stroke_width / 2.0,
        _ => 0.0,
    }
}

fn set_solid(rgba: &mut [u8], width: u32, px: u32, py: u32, color: [u8; 4]) {
    let offset = (py as usize * width as usize + px as usize) * 4;
    rgba[offset..offset + 4].copy_from_slice(&color);
}

fn fill_rectangle(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    center: LocalPoint,
    mask_width: f32,
    mask_height: f32,
    rotation_degrees: f32,
) {
    let angle = radians(rotation_degrees);
    let (sin, cos) = angle.sin_cos();
    let half_width = (mask_width / 2.0).max(1.0);
    let half_height = (mask_height / 2.0).max(1.0);
    for py in 0..height {
        for px in 0..width {
            let dx = px as f32 - center.x;
            let dy = py as f32 - center.y;
            let local_x = dx * cos + dy * sin;
            let local_y = -dx * sin + dy * cos;
            if local_x.abs() <= half_width && local_y.abs() <= half_height {
                set_solid(rgba, width, px, py, [255, 255, 255, 255]);
            }
        }
    }
}

fn fill_ellipse(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    center: LocalPoint,
    mask_width: f32,
    mask_height: f32,
    rotation_degrees: f32,
) {
    let angle = radians(rotation_degrees);
    let (sin, cos) = angle.sin_cos();
    let radius_x = (mask_width / 2.0).max(1.0);
    let radius_y = (mask_height / 2.0).max(1.0);
    for py in 0..height {
        for px in 0..width {
            let dx = px as f32 - center.x;
            let dy = py as f32 - center.y;
            let local_x = (dx * cos + dy * sin) / radius_x;
            let local_y = (-dx * sin + dy * cos) / radius_y;
            if local_x * local_x + local_y * local_y <= 1.0 {
                set_solid(rgba, width, px, py, [255, 255, 255, 255]);
            }
        }
    }
}

fn fill_split(rgba: &mut [u8], width: u32, height: u32, center: LocalPoint, rotation_degrees: f32) {
    let angle = radians(rotation_degrees);
    let normal_x = if angle.cos().abs() < 1e-6 {
        0.0
    } else {
        angle.cos()
    };
    let normal_y = if angle.sin().abs() < 1e-6 {
        0.0
    } else {
        angle.sin()
    };
    for py in 0..height {
        for px in 0..width {
            let x = px as f32;
            let y = py as f32;
            if (x - center.x) * normal_x + (y - center.y) * normal_y >= 0.0 {
                set_solid(rgba, width, px, py, [255, 255, 255, 255]);
            }
        }
    }
}

fn push_quad(out: &mut Vec<LocalPoint>, start: LocalPoint, control: LocalPoint, end: LocalPoint) {
    let length = distance(start, control) + distance(control, end);
    let steps = ((length * 0.5).ceil() as usize).clamp(8, 256);
    for step in 1..=steps {
        let t = step as f32 / steps as f32;
        let inverse = 1.0 - t;
        out.push(LocalPoint::new(
            inverse * inverse * start.x + 2.0 * inverse * t * control.x + t * t * end.x,
            inverse * inverse * start.y + 2.0 * inverse * t * control.y + t * t * end.y,
        ));
    }
}

fn push_cubic(
    out: &mut Vec<LocalPoint>,
    start: LocalPoint,
    control1: LocalPoint,
    control2: LocalPoint,
    end: LocalPoint,
) {
    let length = distance(start, control1) + distance(control1, control2) + distance(control2, end);
    let steps = ((length * 0.5).ceil() as usize).clamp(8, 256);
    for step in 1..=steps {
        let t = step as f32 / steps as f32;
        let inverse = 1.0 - t;
        out.push(LocalPoint::new(
            inverse * inverse * inverse * start.x
                + 3.0 * inverse * inverse * t * control1.x
                + 3.0 * inverse * t * t * control2.x
                + t * t * t * end.x,
            inverse * inverse * inverse * start.y
                + 3.0 * inverse * inverse * t * control1.y
                + 3.0 * inverse * t * t * control2.y
                + t * t * t * end.y,
        ));
    }
}

fn distance(a: LocalPoint, b: LocalPoint) -> f32 {
    (b.x - a.x).hypot(b.y - a.y)
}

fn distance_to_segment(point: LocalPoint, a: LocalPoint, b: LocalPoint) -> f32 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let length_squared = dx * dx + dy * dy;
    if length_squared <= f32::EPSILON {
        return distance(point, a);
    }
    let t = (((point.x - a.x) * dx + (point.y - a.y) * dy) / length_squared).clamp(0.0, 1.0);
    distance(point, LocalPoint::new(a.x + dx * t, a.y + dy * t))
}

fn is_left(a: LocalPoint, b: LocalPoint, point: LocalPoint) -> f32 {
    (b.x - a.x) * (point.y - a.y) - (point.x - a.x) * (b.y - a.y)
}

fn point_inside_contours(contours: &[Vec<LocalPoint>], point: LocalPoint) -> bool {
    let mut winding = 0_i32;
    for contour in contours {
        if contour.len() < 3 {
            continue;
        }
        for index in 0..contour.len() {
            let a = contour[index];
            let b = contour[(index + 1) % contour.len()];
            if a.y <= point.y {
                if b.y > point.y && is_left(a, b, point) > 0.0 {
                    winding += 1;
                }
            } else if b.y <= point.y && is_left(a, b, point) < 0.0 {
                winding -= 1;
            }
        }
    }
    winding != 0
}

fn point_inside_contour(contour: &[LocalPoint], point: LocalPoint) -> bool {
    if contour.len() < 3 {
        return false;
    }
    let mut winding = 0_i32;
    for index in 0..contour.len() {
        let a = contour[index];
        let b = contour[(index + 1) % contour.len()];
        if a.y <= point.y {
            if b.y > point.y && is_left(a, b, point) > 0.0 {
                winding += 1;
            }
        } else if b.y <= point.y && is_left(a, b, point) < 0.0 {
            winding -= 1;
        }
    }
    winding != 0
}

fn fill_polygon(rgba: &mut [u8], width: u32, height: u32, polygon: &[LocalPoint]) {
    fill_polygon_color(rgba, width, height, polygon, [255, 255, 255, 255]);
}

/// Compose the freeform path in element-local canvas coordinates. Anchors and
/// handles are center-relative offsets normalized to the local canvas, the
/// same composition as the authoring `freeformMaskLocalPointToCanvas`.
fn freeform_contour(recipe: &MaskRasterRecipe, width: f32, height: f32) -> Vec<LocalPoint> {
    if recipe.path.is_empty() {
        return Vec::new();
    }
    let center = LocalPoint::new(recipe.x, recipe.y);
    let rotation = recipe.rotation_degrees;
    let scale = recipe.scale;
    let to_point = |x: f32, y: f32| {
        let offset = rotate_offset(
            LocalPoint::new(x * width * scale, y * height * scale),
            rotation,
        );
        LocalPoint::new(center.x + offset.x, center.y + offset.y)
    };
    let anchors: Vec<(LocalPoint, LocalPoint, LocalPoint)> = recipe
        .path
        .iter()
        .map(|point| {
            (
                to_point(point.x, point.y),
                to_point(point.x + point.in_x, point.y + point.in_y),
                to_point(point.x + point.out_x, point.y + point.out_y),
            )
        })
        .collect();
    let mut contour = Vec::with_capacity(anchors.len() * 16);
    contour.push(anchors[0].0);
    for index in 1..anchors.len() {
        push_cubic(
            &mut contour,
            anchors[index - 1].0,
            anchors[index - 1].2,
            anchors[index].1,
            anchors[index].0,
        );
    }
    if recipe.closed && anchors.len() > 1 {
        let last = anchors.len() - 1;
        push_cubic(
            &mut contour,
            anchors[last].0,
            anchors[last].2,
            anchors[0].1,
            anchors[0].0,
        );
        contour.push(anchors[0].0);
    }
    contour
}

fn shape_contour(
    recipe: &MaskRasterRecipe,
    width: f32,
    height: f32,
    offset: f32,
    stroking: bool,
) -> Option<Vec<LocalPoint>> {
    let center = LocalPoint::new(recipe.x, recipe.y);
    let rotation = recipe.rotation_degrees;
    let half_width = if stroking {
        (recipe.mask_width / 2.0 + offset).max(1.0)
    } else {
        (recipe.mask_width / 2.0).max(1.0)
    };
    let half_height = if stroking {
        (recipe.mask_height / 2.0 + offset).max(1.0)
    } else {
        (recipe.mask_height / 2.0).max(1.0)
    };
    let at = |offset: LocalPoint| {
        let rotated = rotate_offset(offset, rotation);
        LocalPoint::new(center.x + rotated.x, center.y + rotated.y)
    };
    let contour = match recipe.shape.as_str() {
        "rectangle" | "cinematic-bars" => {
            let mut contour = Vec::with_capacity(5);
            for (x, y) in [
                (-half_width, -half_height),
                (half_width, -half_height),
                (half_width, half_height),
                (-half_width, half_height),
            ] {
                contour.push(at(LocalPoint::new(x, y)));
            }
            contour.push(contour[0]);
            contour
        }
        "ellipse" => {
            let steps = 128;
            let mut contour = Vec::with_capacity(steps + 1);
            for step in 0..=steps {
                let angle = step as f32 / steps as f32 * std::f32::consts::TAU;
                contour.push(at(LocalPoint::new(
                    half_width * angle.cos(),
                    half_height * angle.sin(),
                )));
            }
            contour
        }
        "diamond" => {
            let mut contour = Vec::with_capacity(5);
            for (x, y) in [
                (0.0, -half_height),
                (half_width, 0.0),
                (0.0, half_height),
                (-half_width, 0.0),
            ] {
                contour.push(at(LocalPoint::new(x, y)));
            }
            contour.push(contour[0]);
            contour
        }
        "star" => {
            let mut contour = Vec::with_capacity(11);
            for index in 0..10 {
                let outer = index % 2 == 0;
                let radius_x = if outer { half_width } else { half_width * 0.45 };
                let radius_y = if outer {
                    half_height
                } else {
                    half_height * 0.45
                };
                let angle = index as f32 * std::f32::consts::PI / 5.0 - std::f32::consts::FRAC_PI_2;
                contour.push(at(LocalPoint::new(
                    radius_x * angle.cos(),
                    radius_y * angle.sin(),
                )));
            }
            contour.push(contour[0]);
            contour
        }
        "heart" => {
            let start = at(LocalPoint::new(0.0, -half_height * 0.475));
            let mut contour = vec![start];
            push_cubic(
                &mut contour,
                start,
                at(LocalPoint::new(half_width, -half_height * 1.225)),
                at(LocalPoint::new(half_width, -half_height * 0.125)),
                at(LocalPoint::new(0.0, half_height * 0.725)),
            );
            push_cubic(
                &mut contour,
                at(LocalPoint::new(0.0, half_height * 0.725)),
                at(LocalPoint::new(-half_width, -half_height * 0.125)),
                at(LocalPoint::new(-half_width, -half_height * 1.225)),
                start,
            );
            contour
        }
        "freeform" => {
            if !recipe.closed && stroking {
                return None;
            }
            freeform_contour(recipe, width, height)
        }
        _ => return None,
    };
    Some(contour)
}

fn draw_matte(rgba: &mut [u8], width: u32, height: u32, matte: &MaskMatte<'_>) {
    let source_width = matte.width as f32;
    let source_height = matte.height as f32;
    for py in 0..height {
        for px in 0..width {
            let x = (px as f32 + 0.5) / width as f32 * source_width - 0.5;
            let y = (py as f32 + 0.5) / height as f32 * source_height - 0.5;
            let alpha = (matte.alpha_at(x, y) * 255.0).round() as u8;
            if alpha != 0 {
                set_solid(rgba, width, px, py, [255, 255, 255, alpha]);
            }
        }
    }
}

fn stroke_polylines(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    polylines: &[Vec<LocalPoint>],
    half_width: f32,
    color: [u8; 4],
) {
    for py in 0..height {
        for px in 0..width {
            let point = LocalPoint::new(px as f32 + 0.5, py as f32 + 0.5);
            let mut covered = false;
            'polylines: for polyline in polylines {
                if polyline.len() < 2 {
                    continue;
                }
                for index in 0..polyline.len() - 1 {
                    if distance_to_segment(point, polyline[index], polyline[index + 1])
                        <= half_width
                    {
                        covered = true;
                        break 'polylines;
                    }
                }
            }
            if covered {
                blend_pixel(rgba, width, px, py, color);
            }
        }
    }
}

fn split_segment(
    recipe: &MaskRasterRecipe,
    width: f32,
    height: f32,
) -> Option<(LocalPoint, LocalPoint)> {
    let angle = radians(recipe.rotation_degrees);
    let normal_x = if angle.cos().abs() < 1e-6 {
        0.0
    } else {
        angle.cos()
    };
    let normal_y = if angle.sin().abs() < 1e-6 {
        0.0
    } else {
        angle.sin()
    };
    let line = LocalPoint::new(recipe.x, recipe.y);
    let edges = [
        ((0.0, 0.0), (width, 0.0)),
        ((width, 0.0), (width, height)),
        ((width, height), (0.0, height)),
        ((0.0, height), (0.0, 0.0)),
    ];
    let mut intersections: Vec<LocalPoint> = Vec::with_capacity(2);
    for ((x1, y1), (x2, y2)) in edges {
        let distance1 = (x1 - line.x) * normal_x + (y1 - line.y) * normal_y;
        let distance2 = (x2 - line.x) * normal_x + (y2 - line.y) * normal_y;
        let denominator = distance1 - distance2;
        if denominator.abs() < 1e-6 {
            continue;
        }
        let t = distance1 / denominator;
        if !(0.0..=1.0).contains(&t) {
            continue;
        }
        let hit = LocalPoint::new(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
        if !intersections
            .iter()
            .any(|point| (point.x - hit.x).abs() <= 1e-6 && (point.y - hit.y).abs() <= 1e-6)
        {
            intersections.push(hit);
        }
    }
    if intersections.len() == 2 {
        Some((intersections[0], intersections[1]))
    } else {
        None
    }
}

struct MaskGlyphPlacement {
    glyph_id: u16,
    x: f32,
    baseline: f32,
    font_size: f32,
}

struct MaskTextLine {
    width: f32,
    baseline: f32,
    font_size: f32,
}

struct MaskTextLayout {
    glyphs: Vec<MaskGlyphPlacement>,
    lines: Vec<MaskTextLine>,
}

fn mask_text_layout(
    rasterizer_font: &RasterizerFont,
    text: &MaskRasterText,
    height: u32,
    center: LocalPoint,
    scale: f32,
) -> Result<MaskTextLayout, String> {
    let face = rustybuzz::Face::from_slice(&rasterizer_font.bytes, 0)
        .ok_or_else(|| "font face has no usable outline".to_string())?;
    let base_size = text.font_size * height as f32 / 90.0;
    let font_size = base_size * scale;
    let line_height_ratio = if text.line_height > 0.0 {
        text.line_height
    } else {
        default_line_height()
    };
    let line_height = font_size * line_height_ratio;
    let letter_spacing = text.letter_spacing * scale;
    let scale_per_unit = font_size / face.units_per_em() as f32;
    let lines = text.content.split('\n').collect::<Vec<_>>();
    let visual_center = (lines.len() as f32 - 1.0) * line_height / 2.0;
    // Letter spacing separates grapheme clusters; optional ligatures must not
    // merge those clusters when the caller requests tracking.
    let no_optional_ligatures = [
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"liga"), 0, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"clig"), 0, ..),
    ];
    let features = if letter_spacing == 0.0 {
        &[][..]
    } else {
        &no_optional_ligatures[..]
    };
    let mut glyphs = Vec::new();
    let mut metrics = Vec::with_capacity(lines.len());
    for (line_index, line) in lines.iter().enumerate() {
        let mut buffer = rustybuzz::UnicodeBuffer::new();
        buffer.push_str(line);
        buffer.guess_segment_properties();
        let shaped = rustybuzz::shape(&face, features, buffer);
        let glyph_infos = shaped.glyph_infos();
        let spacing_gaps = glyph_infos
            .windows(2)
            .filter(|pair| pair[0].cluster != pair[1].cluster)
            .count();
        let total_advance = shaped
            .glyph_positions()
            .iter()
            .map(|position| position.x_advance as f32 * scale_per_unit)
            .sum::<f32>()
            + letter_spacing * spacing_gaps as f32;
        let mut pen_x = match text.text_align.as_str() {
            "left" => center.x,
            "right" => center.x - total_advance,
            _ => center.x - total_advance / 2.0,
        };
        let baseline = center.y + line_index as f32 * line_height - visual_center;
        metrics.push(MaskTextLine {
            width: total_advance,
            baseline,
            font_size,
        });
        for (index, (info, position)) in glyph_infos
            .iter()
            .zip(shaped.glyph_positions().iter())
            .enumerate()
        {
            let glyph_id = u16::try_from(info.glyph_id)
                .map_err(|_| "shaped glyph index exceeds the font glyph range".to_string())?;
            glyphs.push(MaskGlyphPlacement {
                glyph_id,
                x: pen_x + position.x_offset as f32 * scale_per_unit,
                baseline: baseline - position.y_offset as f32 * scale_per_unit,
                font_size,
            });
            pen_x += position.x_advance as f32 * scale_per_unit;
            if glyph_infos
                .get(index + 1)
                .is_some_and(|next| next.cluster != info.cluster)
            {
                pen_x += letter_spacing;
            }
        }
    }
    Ok(MaskTextLayout {
        glyphs,
        lines: metrics,
    })
}

fn sample_rgba(data: &[u8], width: u32, height: u32, x: f32, y: f32) -> [f32; 4] {
    let sample = |ix: i64, iy: i64| -> [f32; 4] {
        let ix = ix.clamp(0, width as i64 - 1) as usize;
        let iy = iy.clamp(0, height as i64 - 1) as usize;
        let offset = (iy * width as usize + ix) * 4;
        [
            data[offset] as f32,
            data[offset + 1] as f32,
            data[offset + 2] as f32,
            data[offset + 3] as f32,
        ]
    };
    let fx = x.clamp(0.0, width as f32 - 1.0);
    let fy = y.clamp(0.0, height as f32 - 1.0);
    let x0 = fx.floor() as i64;
    let y0 = fy.floor() as i64;
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;
    let top = sample(x0, y0);
    let top_right = sample(x0 + 1, y0);
    let bottom = sample(x0, y0 + 1);
    let bottom_right = sample(x0 + 1, y0 + 1);
    let mut out = [0.0; 4];
    for channel in 0..4 {
        let upper = top[channel] * (1.0 - tx) + top_right[channel] * tx;
        let lower = bottom[channel] * (1.0 - tx) + bottom_right[channel] * tx;
        out[channel] = upper * (1.0 - ty) + lower * ty;
    }
    out
}

fn rotate_mask_about(
    source: &[u8],
    width: u32,
    height: u32,
    center: LocalPoint,
    degrees: f32,
) -> Result<Vec<u8>, String> {
    if degrees == 0.0 {
        return Ok(source.to_vec());
    }
    let angle = radians(degrees);
    let (sin, cos) = angle.sin_cos();
    let mut output = vec![0_u8; pixel_count(width, height)?];
    for py in 0..height {
        for px in 0..width {
            let dx = px as f32 + 0.5 - center.x;
            let dy = py as f32 + 0.5 - center.y;
            let source_x = dx * cos + dy * sin + center.x - 0.5;
            let source_y = -dx * sin + dy * cos + center.y - 0.5;
            if source_x < -0.5
                || source_y < -0.5
                || source_x > width as f32 - 0.5
                || source_y > height as f32 - 0.5
            {
                continue;
            }
            let sample = sample_rgba(source, width, height, source_x, source_y);
            let offset = (py as usize * width as usize + px as usize) * 4;
            for channel in 0..4 {
                output[offset + channel] = sample[channel].round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(output)
}

fn fill_mask_rect(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
    color: [u8; 4],
) {
    let start_x = left.max(0.0) as u32;
    let end_x = (right.ceil().max(0.0) as u32).min(width);
    let start_y = top.max(0.0) as u32;
    let end_y = (bottom.ceil().max(0.0) as u32).min(height);
    for py in start_y..end_y {
        for px in start_x..end_x {
            set_solid(rgba, width, px, py, color);
        }
    }
}

fn draw_text_decorations(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    layout: &MaskTextLayout,
    text: &MaskRasterText,
    center: LocalPoint,
) {
    if text.text_decoration.is_empty() || text.text_decoration == "none" {
        return;
    }
    for line in &layout.lines {
        let thickness = (line.font_size * 0.07).max(1.0);
        let ascent = line.font_size * 0.8;
        let descent = line.font_size * 0.2;
        let start_x = match text.text_align.as_str() {
            "left" => center.x,
            "right" => center.x - line.width,
            _ => center.x - line.width / 2.0,
        };
        let end_x = match text.text_align.as_str() {
            "left" => center.x + line.width,
            "right" => center.x,
            _ => center.x + line.width / 2.0,
        };
        let y = if text.text_decoration == "underline" {
            line.baseline + descent + thickness
        } else if text.text_decoration == "line-through" {
            line.baseline - (ascent - descent) * 0.35
        } else {
            continue;
        };
        fill_mask_rect(
            rgba,
            width,
            height,
            start_x,
            y,
            end_x,
            y + thickness,
            [255, 255, 255, 255],
        );
    }
}

fn fill_text_mask(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    recipe: &MaskRasterRecipe,
    text: &MaskRasterText,
    font: Option<&RasterizerFont>,
) -> Result<(), String> {
    let font = font.ok_or_else(|| "text mask requires an explicit font".to_string())?;
    let center = LocalPoint::new(recipe.x, recipe.y);
    let layout = mask_text_layout(font, text, height, center, recipe.scale)?;
    let mut scratch = vec![0_u8; pixel_count(width, height)?];
    for placement in &layout.glyphs {
        let (glyph_metrics, bitmap) = font
            .font
            .rasterize_indexed(placement.glyph_id, placement.font_size);
        blend_glyph(
            &mut scratch,
            width,
            height,
            (placement.x + glyph_metrics.xmin as f32).round() as i32,
            (placement.baseline - glyph_metrics.height as f32 - glyph_metrics.ymin as f32).round()
                as i32,
            glyph_metrics.width,
            glyph_metrics.height,
            &bitmap,
            [255, 255, 255, 255],
        );
    }
    draw_text_decorations(&mut scratch, width, height, &layout, text, center);
    let rotated = rotate_mask_about(&scratch, width, height, center, recipe.rotation_degrees)?;
    rgba.copy_from_slice(&rotated);
    Ok(())
}

struct GlyphOutlineBuilder {
    origin_x: f32,
    baseline: f32,
    scale: f32,
    contours: Vec<Vec<LocalPoint>>,
    current: Vec<LocalPoint>,
}

impl GlyphOutlineBuilder {
    fn new(origin_x: f32, baseline: f32, scale: f32) -> Self {
        Self {
            origin_x,
            baseline,
            scale,
            contours: Vec::new(),
            current: Vec::new(),
        }
    }

    fn point(&self, x: f32, y: f32) -> LocalPoint {
        LocalPoint::new(
            self.origin_x + x * self.scale,
            self.baseline - y * self.scale,
        )
    }

    fn finish(&mut self) {
        if self.current.len() >= 2 {
            self.contours.push(std::mem::take(&mut self.current));
        } else {
            self.current.clear();
        }
    }
}

impl rustybuzz::ttf_parser::OutlineBuilder for GlyphOutlineBuilder {
    fn move_to(&mut self, x: f32, y: f32) {
        self.finish();
        let point = self.point(x, y);
        self.current.push(point);
    }

    fn line_to(&mut self, x: f32, y: f32) {
        let point = self.point(x, y);
        self.current.push(point);
    }

    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let start = self.current.last().copied();
        let control = self.point(x1, y1);
        let end = self.point(x, y);
        if let Some(start) = start {
            push_quad(&mut self.current, start, control, end);
        }
    }

    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let start = self.current.last().copied();
        let control1 = self.point(x1, y1);
        let control2 = self.point(x2, y2);
        let end = self.point(x, y);
        if let Some(start) = start {
            push_cubic(&mut self.current, start, control1, control2, end);
        }
    }

    fn close(&mut self) {
        if let Some(first) = self.current.first().copied() {
            self.current.push(first);
        }
        self.finish();
    }
}

fn text_outline_contours(
    rasterizer_font: &RasterizerFont,
    layout: &MaskTextLayout,
) -> Result<Vec<Vec<LocalPoint>>, String> {
    let face = rustybuzz::ttf_parser::Face::parse(&rasterizer_font.bytes, 0)
        .map_err(|error| format!("text mask font outline parse failed: {error}"))?;
    let units_per_em = face.units_per_em() as f32;
    let mut contours = Vec::new();
    for placement in &layout.glyphs {
        let scale = placement.font_size / units_per_em;
        let mut builder = GlyphOutlineBuilder::new(placement.x, placement.baseline, scale);
        if face
            .outline_glyph(
                rustybuzz::ttf_parser::GlyphId(placement.glyph_id),
                &mut builder,
            )
            .is_some()
        {
            builder.finish();
            contours.extend(builder.contours);
        }
    }
    Ok(contours)
}

fn clip_stroke(
    stroke: &mut [u8],
    width: u32,
    height: u32,
    contours: &[Vec<LocalPoint>],
    align: &str,
) {
    if align != "inside" && align != "outside" {
        return;
    }
    for py in 0..height {
        for px in 0..width {
            let point = LocalPoint::new(px as f32 + 0.5, py as f32 + 0.5);
            let inside = point_inside_contours(contours, point);
            let keep = if align == "inside" { inside } else { !inside };
            if !keep {
                let offset = (py as usize * width as usize + px as usize) * 4;
                stroke[offset..offset + 4].fill(0);
            }
        }
    }
}

fn stroke_text_mask(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    recipe: &MaskRasterRecipe,
    text: &MaskRasterText,
    font: Option<&RasterizerFont>,
) -> Result<(), String> {
    let font = font.ok_or_else(|| "text mask requires an explicit font".to_string())?;
    let center = LocalPoint::new(recipe.x, recipe.y);
    let layout = mask_text_layout(font, text, height, center, recipe.scale)?;
    let contours = text_outline_contours(font, &layout)?;
    let color = parse_hex_rgba(&recipe.stroke_color)?;
    let mut scratch = vec![0_u8; pixel_count(width, height)?];
    stroke_polylines(
        &mut scratch,
        width,
        height,
        &contours,
        recipe.stroke_width * recipe.scale / 2.0,
        color,
    );
    clip_stroke(&mut scratch, width, height, &contours, &recipe.stroke_align);
    let rotated = rotate_mask_about(&scratch, width, height, center, recipe.rotation_degrees)?;
    rgba.copy_from_slice(&rotated);
    Ok(())
}

fn rasterize_mask_fill(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    recipe: &MaskRasterRecipe,
    matte: Option<MaskMatte<'_>>,
    font: Option<&RasterizerFont>,
) -> Result<(), String> {
    let center = LocalPoint::new(recipe.x, recipe.y);
    match recipe.shape.as_str() {
        "rectangle" | "cinematic-bars" => fill_rectangle(
            rgba,
            width,
            height,
            center,
            recipe.mask_width,
            recipe.mask_height,
            recipe.rotation_degrees,
        ),
        "ellipse" => fill_ellipse(
            rgba,
            width,
            height,
            center,
            recipe.mask_width,
            recipe.mask_height,
            recipe.rotation_degrees,
        ),
        "heart" | "diamond" | "star" => {
            let contour = shape_contour(recipe, width as f32, height as f32, 0.0, false)
                .ok_or_else(|| format!("unsupported native mask shape: {}", recipe.shape))?;
            fill_polygon(rgba, width, height, &contour);
        }
        "freeform" => {
            if recipe.closed {
                let contour = freeform_contour(recipe, width as f32, height as f32);
                fill_polygon(rgba, width, height, &contour);
            }
        }
        "split" => fill_split(rgba, width, height, center, recipe.rotation_degrees),
        "text" => {
            let text = recipe
                .text
                .as_ref()
                .ok_or_else(|| "text mask recipe is missing text parameters".to_string())?;
            fill_text_mask(rgba, width, height, recipe, text, font)?;
        }
        "pixelmask" => {
            let matte = matte.ok_or_else(|| {
                "pixelmask mask requires its contributed matte texture".to_string()
            })?;
            matte.validate()?;
            draw_matte(rgba, width, height, &matte);
        }
        other => return Err(format!("unsupported native mask shape: {other}")),
    }
    Ok(())
}

fn rasterize_mask_stroke(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    recipe: &MaskRasterRecipe,
    font: Option<&RasterizerFont>,
) -> Result<(), String> {
    if recipe.stroke_width <= 0.0 {
        return Ok(());
    }
    let color = parse_hex_rgba(&recipe.stroke_color)?;
    let half_width = recipe.stroke_width / 2.0;
    let shape = recipe.shape.as_str();
    if shape == "pixelmask" {
        return Ok(());
    }
    if shape == "text" {
        let text = recipe
            .text
            .as_ref()
            .ok_or_else(|| "text mask recipe is missing text parameters".to_string())?;
        return stroke_text_mask(rgba, width, height, recipe, text, font);
    }
    if shape == "split" {
        if let Some((start, end)) = split_segment(recipe, width as f32, height as f32) {
            stroke_polylines(rgba, width, height, &[vec![start, end]], half_width, color);
        }
        return Ok(());
    }
    if shape == "freeform" && !recipe.closed {
        return Ok(());
    }
    let offset = stroke_offset(recipe);
    let contour = shape_contour(recipe, width as f32, height as f32, offset, true)
        .ok_or_else(|| format!("unsupported native mask shape: {shape}"))?;
    stroke_polylines(
        rgba,
        width,
        height,
        std::slice::from_ref(&contour),
        half_width,
        color,
    );
    if shape == "freeform" {
        clip_stroke(rgba, width, height, &[contour], &recipe.stroke_align);
    }
    Ok(())
}

fn composite_mask_transform(
    local: &[u8],
    local_width: u32,
    local_height: u32,
    canvas_width: u32,
    canvas_height: u32,
    transform: &MaskRasterTransform,
) -> Result<Vec<u8>, String> {
    let mut output = vec![0_u8; pixel_count(canvas_width, canvas_height)?];
    if transform.width <= 0.0 || transform.height <= 0.0 {
        return Ok(output);
    }
    let angle = radians(transform.rotation_degrees);
    let (sin, cos) = angle.sin_cos();
    for py in 0..canvas_height {
        for px in 0..canvas_width {
            let dx = px as f32 + 0.5 - transform.center_x;
            let dy = py as f32 + 0.5 - transform.center_y;
            let rotated_x = dx * cos + dy * sin;
            let rotated_y = -dx * sin + dy * cos;
            let local_x = (if transform.flip_x {
                -rotated_x
            } else {
                rotated_x
            } + transform.width / 2.0)
                / transform.width
                * local_width as f32
                - 0.5;
            let local_y = (if transform.flip_y {
                -rotated_y
            } else {
                rotated_y
            } + transform.height / 2.0)
                / transform.height
                * local_height as f32
                - 0.5;
            if local_x < -0.5
                || local_y < -0.5
                || local_x > local_width as f32 - 0.5
                || local_y > local_height as f32 - 0.5
            {
                continue;
            }
            let sample = sample_rgba(local, local_width, local_height, local_x, local_y);
            let offset = (py as usize * canvas_width as usize + px as usize) * 4;
            for channel in 0..4 {
                output[offset + channel] = sample[channel].round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(output)
}

fn recipe_u32(value: &serde_json::Value, key: &str) -> Result<u32, String> {
    value
        .get(key)
        .and_then(serde_json::Value::as_u64)
        .and_then(|number| u32::try_from(number).ok())
        .ok_or_else(|| format!("texture recipe is missing {key}"))
}

fn recipe_str<'a>(value: &'a serde_json::Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("texture recipe is missing {key}"))
}

fn graphic_number(
    params: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    fallback: f32,
) -> f32 {
    params
        .get(key)
        .and_then(serde_json::Value::as_f64)
        .map(|value| value as f32)
        .filter(|value| value.is_finite())
        .unwrap_or(fallback)
}

fn graphic_string(
    params: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    fallback: &str,
) -> String {
    params
        .get(key)
        .and_then(serde_json::Value::as_str)
        .unwrap_or(fallback)
        .to_owned()
}

fn graphic_color(
    params: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    fallback: &str,
) -> Result<[u8; 4], String> {
    let value = graphic_string(params, key, fallback);
    parse_hex_rgba(&value)
}

fn blend_pixel(rgba: &mut [u8], width: u32, px: u32, py: u32, color: [u8; 4]) {
    let source_alpha = color[3] as u32;
    if source_alpha == 0 {
        return;
    }
    let offset = (py as usize * width as usize + px as usize) * 4;
    let destination_alpha = rgba[offset + 3] as u32;
    let inverse = 255 - source_alpha;
    let alpha_numerator = source_alpha * 255 + destination_alpha * inverse;
    if alpha_numerator == 0 {
        return;
    }
    for channel in 0..3 {
        let color_numerator = color[channel] as u32 * source_alpha * 255
            + rgba[offset + channel] as u32 * destination_alpha * inverse;
        rgba[offset + channel] = ((color_numerator + alpha_numerator / 2) / alpha_numerator) as u8;
    }
    rgba[offset + 3] = ((alpha_numerator + 127) / 255) as u8;
}

fn composite_rgba_over(destination: &mut [u8], source: &[u8]) {
    for (dst, src) in destination.chunks_exact_mut(4).zip(source.chunks_exact(4)) {
        if src[3] == 0 {
            continue;
        }
        let source_alpha = src[3] as u32;
        let destination_alpha = dst[3] as u32;
        let inverse = 255 - source_alpha;
        let alpha_numerator = source_alpha * 255 + destination_alpha * inverse;
        if alpha_numerator == 0 {
            continue;
        }
        for channel in 0..3 {
            let color_numerator = src[channel] as u32 * source_alpha * 255
                + dst[channel] as u32 * destination_alpha * inverse;
            dst[channel] = ((color_numerator + alpha_numerator / 2) / alpha_numerator) as u8;
        }
        dst[3] = ((alpha_numerator + 127) / 255) as u8;
    }
}

fn normalize_point(point: LocalPoint) -> LocalPoint {
    let length = point.x.hypot(point.y);
    if length <= f32::EPSILON {
        LocalPoint::new(0.0, 0.0)
    } else {
        LocalPoint::new(point.x / length, point.y / length)
    }
}

fn push_arc(
    out: &mut Vec<LocalPoint>,
    center: LocalPoint,
    radius: f32,
    start: LocalPoint,
    end: LocalPoint,
) {
    if radius <= 0.0 {
        out.push(end);
        return;
    }
    let start_angle = (start.y - center.y).atan2(start.x - center.x);
    let end_angle = (end.y - center.y).atan2(end.x - center.x);
    let mut delta = end_angle - start_angle;
    while delta > std::f32::consts::PI {
        delta -= std::f32::consts::TAU;
    }
    while delta < -std::f32::consts::PI {
        delta += std::f32::consts::TAU;
    }
    for step in 1..=12 {
        let angle = start_angle + delta * step as f32 / 12.0;
        out.push(LocalPoint::new(
            center.x + radius * angle.cos(),
            center.y + radius * angle.sin(),
        ));
    }
}

fn rounded_rect_contour(
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
    radius: f32,
) -> Vec<LocalPoint> {
    let radius = radius
        .max(0.0)
        .min((right - left) / 2.0)
        .min((bottom - top) / 2.0);
    let mut contour = Vec::with_capacity(52);
    if radius <= 0.0 {
        contour.extend_from_slice(&[
            LocalPoint::new(left, top),
            LocalPoint::new(right, top),
            LocalPoint::new(right, bottom),
            LocalPoint::new(left, bottom),
        ]);
        contour.push(contour[0]);
        return contour;
    }
    let corners = [
        (
            LocalPoint::new(left + radius, top + radius),
            std::f32::consts::PI,
        ),
        (
            LocalPoint::new(right - radius, top + radius),
            std::f32::consts::PI * 1.5,
        ),
        (LocalPoint::new(right - radius, bottom - radius), 0.0),
        (
            LocalPoint::new(left + radius, bottom - radius),
            std::f32::consts::FRAC_PI_2,
        ),
    ];
    for (center, start_angle) in corners {
        for step in 0..=12 {
            let angle = start_angle + std::f32::consts::FRAC_PI_2 * step as f32 / 12.0;
            contour.push(LocalPoint::new(
                center.x + radius * angle.cos(),
                center.y + radius * angle.sin(),
            ));
        }
    }
    contour.push(contour[0]);
    contour
}

fn rounded_polygon_contour(vertices: &[LocalPoint], radius: f32) -> Vec<LocalPoint> {
    if vertices.len() < 3 {
        return Vec::new();
    }
    if radius <= 0.0 {
        let mut contour = vertices.to_vec();
        contour.push(vertices[0]);
        return contour;
    }
    let mut contour = Vec::with_capacity(vertices.len() * 14);
    for index in 0..vertices.len() {
        let previous = vertices[(index + vertices.len() - 1) % vertices.len()];
        let current = vertices[index];
        let next = vertices[(index + 1) % vertices.len()];
        let to_previous = normalize_point(LocalPoint::new(
            previous.x - current.x,
            previous.y - current.y,
        ));
        let to_next = normalize_point(LocalPoint::new(next.x - current.x, next.y - current.y));
        let dot = (to_previous.x * to_next.x + to_previous.y * to_next.y).clamp(-1.0, 1.0);
        let angle = dot.acos();
        if angle <= 1e-4 || angle >= std::f32::consts::PI - 1e-4 {
            contour.push(current);
            continue;
        }
        let max_offset = distance(previous, current).min(distance(current, next)) / 2.0;
        let tangent_offset = (radius / (angle / 2.0).tan()).min(max_offset);
        let start = LocalPoint::new(
            current.x + to_previous.x * tangent_offset,
            current.y + to_previous.y * tangent_offset,
        );
        let end = LocalPoint::new(
            current.x + to_next.x * tangent_offset,
            current.y + to_next.y * tangent_offset,
        );
        let actual_radius = tangent_offset * (angle / 2.0).tan();
        let bisector = normalize_point(LocalPoint::new(
            to_previous.x + to_next.x,
            to_previous.y + to_next.y,
        ));
        let center = LocalPoint::new(
            current.x + bisector.x * actual_radius / (angle / 2.0).sin(),
            current.y + bisector.y * actual_radius / (angle / 2.0).sin(),
        );
        contour.push(start);
        push_arc(&mut contour, center, actual_radius, start, end);
    }
    contour.push(contour[0]);
    contour
}

fn fill_polygon_linear_gradient(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    contour: &[LocalPoint],
    angle_degrees: f32,
    start_color: [u8; 4],
    end_color: [u8; 4],
) {
    let angle = radians(angle_degrees);
    let (sin, cos) = angle.sin_cos();
    let center = LocalPoint::new(width as f32 / 2.0, height as f32 / 2.0);
    let diagonal = (width as f32).hypot(height as f32) / 2.0;
    let direction = LocalPoint::new(cos * diagonal, sin * diagonal);
    let length_squared = direction.x * direction.x + direction.y * direction.y;
    for py in 0..height {
        for px in 0..width {
            let point = LocalPoint::new(px as f32 + 0.5, py as f32 + 0.5);
            if !point_inside_contour(contour, point) {
                continue;
            }
            let t = if length_squared <= f32::EPSILON {
                0.0
            } else {
                let dx = point.x - (center.x - direction.x);
                let dy = point.y - (center.y - direction.y);
                ((dx * direction.x + dy * direction.y) / length_squared * 0.5).clamp(0.0, 1.0)
            };
            let offset = (py as usize * width as usize + px as usize) * 4;
            for channel in 0..4 {
                rgba[offset + channel] = (start_color[channel] as f32
                    + (end_color[channel] as f32 - start_color[channel] as f32) * t)
                    .round()
                    .clamp(0.0, 255.0) as u8;
            }
        }
    }
}

fn fill_polygon_radial_gradient(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    contour: &[LocalPoint],
    start_color: [u8; 4],
    end_color: [u8; 4],
) {
    let center = LocalPoint::new(width as f32 / 2.0, height as f32 / 2.0);
    let radius = (width as f32).hypot(height as f32) / 2.0;
    for py in 0..height {
        for px in 0..width {
            let point = LocalPoint::new(px as f32 + 0.5, py as f32 + 0.5);
            if !point_inside_contour(contour, point) {
                continue;
            }
            let t = if radius <= f32::EPSILON {
                0.0
            } else {
                (distance(point, center) / radius).clamp(0.0, 1.0)
            };
            let offset = (py as usize * width as usize + px as usize) * 4;
            for channel in 0..4 {
                rgba[offset + channel] = (start_color[channel] as f32
                    + (end_color[channel] as f32 - start_color[channel] as f32) * t)
                    .round()
                    .clamp(0.0, 255.0) as u8;
            }
        }
    }
}

fn fill_polygon_color(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    polygon: &[LocalPoint],
    color: [u8; 4],
) {
    if polygon.len() < 3 {
        return;
    }
    let mut crossings: Vec<f32> = Vec::with_capacity(polygon.len());
    for py in 0..height {
        let scan_y = py as f32 + 0.5;
        crossings.clear();
        for index in 0..polygon.len() {
            let a = polygon[index];
            let b = polygon[(index + 1) % polygon.len()];
            if (a.y <= scan_y && b.y > scan_y) || (b.y <= scan_y && a.y > scan_y) {
                let t = (scan_y - a.y) / (b.y - a.y);
                crossings.push(a.x + (b.x - a.x) * t);
            }
        }
        crossings.sort_by(|a, b| a.total_cmp(b));
        let mut index = 0;
        while index + 1 < crossings.len() {
            let start = ((crossings[index] - 0.5).ceil() as i64).max(0);
            let end = ((crossings[index + 1] - 0.5).floor() as i64).min(width as i64 - 1);
            for px in start..=end {
                set_solid(rgba, width, px as u32, py, color);
            }
            index += 2;
        }
    }
}

fn rasterize_graphic_recipe(recipe: &GraphicRasterRecipe) -> Result<Vec<u8>, String> {
    if recipe.width == 0 || recipe.height == 0 {
        return Err("graphic recipe is missing non-zero dimensions".into());
    }
    let width = recipe.width;
    let height = recipe.height;
    let mut rgba = vec![0_u8; pixel_count(width, height)?];
    let params = &recipe.params;
    let definition = recipe.definition_id.as_str();
    let fill = graphic_color(params, "fill", "#ffffff")?;
    let stroke = graphic_color(params, "stroke", "#000000")?;
    let stroke_width = graphic_number(params, "strokeWidth", 0.0).max(0.0);
    let stroke_align = graphic_string(params, "strokeAlign", "center");
    let inset = if stroke_align == "center" {
        stroke_width / 2.0
    } else {
        0.0
    };
    let width_f = width as f32;
    let height_f = height as f32;
    let center = LocalPoint::new(width_f / 2.0, height_f / 2.0);
    let contour = match definition {
        "rectangle" => {
            let draw_width = (width_f - inset * 2.0).max(1.0);
            let draw_height = (height_f - inset * 2.0).max(1.0);
            let radius_percent = graphic_number(params, "cornerRadius", 0.0).max(0.0);
            let radius = (draw_width.min(draw_height) / 2.0) * radius_percent.min(50.0) / 50.0;
            let contour = rounded_rect_contour(
                inset,
                inset,
                inset + draw_width,
                inset + draw_height,
                radius,
            );
            fill_polygon_color(&mut rgba, width, height, &contour, fill);
            contour
        }
        "gradient-rectangle" => {
            let draw_width = (width_f - inset * 2.0).max(1.0);
            let draw_height = (height_f - inset * 2.0).max(1.0);
            let radius_percent = graphic_number(params, "cornerRadius", 0.0).max(0.0);
            let radius = (draw_width.min(draw_height) / 2.0) * radius_percent.min(50.0) / 50.0;
            let contour = rounded_rect_contour(
                inset,
                inset,
                inset + draw_width,
                inset + draw_height,
                radius,
            );
            let start = graphic_color(params, "colorStart", "#FF6B6B")?;
            let end = graphic_color(params, "colorEnd", "#4ECDC4")?;
            if graphic_string(params, "gradientType", "linear") == "radial" {
                fill_polygon_radial_gradient(&mut rgba, width, height, &contour, start, end);
            } else {
                let angle = graphic_number(params, "angle", 45.0);
                fill_polygon_linear_gradient(&mut rgba, width, height, &contour, angle, start, end);
            }
            contour
        }
        "ellipse" => {
            let radius_x = (width_f / 2.0 - inset).max(1.0);
            let radius_y = (height_f / 2.0 - inset).max(1.0);
            let mut contour = Vec::with_capacity(130);
            for step in 0..=128 {
                let angle = step as f32 / 128.0 * std::f32::consts::TAU;
                contour.push(LocalPoint::new(
                    center.x + radius_x * angle.cos(),
                    center.y + radius_y * angle.sin(),
                ));
            }
            fill_polygon_color(&mut rgba, width, height, &contour, fill);
            contour
        }
        "star" => {
            let points = (graphic_number(params, "points", 5.0).round() as i32).clamp(3, 12);
            let depth = (graphic_number(params, "depth", 45.0).clamp(1.0, 99.0)) / 100.0;
            let outer = (width_f.min(height_f) / 2.0 - inset).max(1.0);
            let inner = outer * depth;
            let mut contour = Vec::with_capacity(points as usize * 2 + 1);
            for index in 0..points * 2 {
                let radius = if index % 2 == 0 { outer } else { inner };
                let angle = -std::f32::consts::FRAC_PI_2
                    + index as f32 * std::f32::consts::PI / points as f32;
                contour.push(LocalPoint::new(
                    center.x + radius * angle.cos(),
                    center.y + radius * angle.sin(),
                ));
            }
            contour.push(contour[0]);
            fill_polygon_color(&mut rgba, width, height, &contour, fill);
            contour
        }
        "polygon" => {
            let sides = (graphic_number(params, "sides", 5.0).round() as i32).clamp(3, 12);
            let radius = (width_f.min(height_f) / 2.0 - inset).max(1.0);
            let max_corner_radius = radius * (std::f32::consts::PI / sides as f32).sin();
            let corner_percent = graphic_number(params, "cornerRadius", 0.0)
                .max(0.0)
                .min(50.0);
            let corner_radius = max_corner_radius * corner_percent / 50.0;
            let mut vertices = Vec::with_capacity(sides as usize);
            for index in 0..sides {
                let angle = -std::f32::consts::FRAC_PI_2
                    + index as f32 * std::f32::consts::TAU / sides as f32;
                vertices.push(LocalPoint::new(
                    center.x + radius * angle.cos(),
                    center.y + radius * angle.sin(),
                ));
            }
            let contour = rounded_polygon_contour(&vertices, corner_radius);
            fill_polygon_color(&mut rgba, width, height, &contour, fill);
            contour
        }
        other => return Err(format!("unsupported native graphic definition: {other}")),
    };
    if stroke_width > 0.0 {
        let half_width = if stroke_align == "center" {
            stroke_width / 2.0
        } else {
            stroke_width
        };
        let mut stroke_buffer = vec![0_u8; pixel_count(width, height)?];
        stroke_polylines(
            &mut stroke_buffer,
            width,
            height,
            std::slice::from_ref(&contour),
            half_width,
            stroke,
        );
        clip_stroke(&mut stroke_buffer, width, height, &[contour], &stroke_align);
        composite_rgba_over(&mut rgba, &stroke_buffer);
    }
    Ok(rgba)
}

fn pixel_count(width: u32, height: u32) -> Result<usize, String> {
    (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "raster dimensions exceed addressable memory".into())
}

fn parse_hex_rgba(color: &str) -> Result<[u8; 4], String> {
    let hex = color.strip_prefix('#').ok_or("color must be #RRGGBB")?;
    if hex.len() != 6 && hex.len() != 8 {
        return Err("color must be #RRGGBB or #RRGGBBAA".into());
    }
    let value = u32::from_str_radix(hex, 16).map_err(|error| error.to_string())?;
    if hex.len() == 6 {
        Ok([
            ((value >> 16) & 0xff) as u8,
            ((value >> 8) & 0xff) as u8,
            (value & 0xff) as u8,
            255,
        ])
    } else {
        Ok([
            ((value >> 24) & 0xff) as u8,
            ((value >> 16) & 0xff) as u8,
            ((value >> 8) & 0xff) as u8,
            (value & 0xff) as u8,
        ])
    }
}

#[allow(clippy::too_many_arguments)]
fn blend_glyph(
    rgba: &mut [u8],
    canvas_width: u32,
    canvas_height: u32,
    x: i32,
    y: i32,
    glyph_width: usize,
    glyph_height: usize,
    bitmap: &[u8],
    color: [u8; 4],
) {
    for row in 0..glyph_height {
        for column in 0..glyph_width {
            let px = x + column as i32;
            let py = y + row as i32;
            if px < 0 || py < 0 || px >= canvas_width as i32 || py >= canvas_height as i32 {
                continue;
            }
            let coverage = bitmap[row * glyph_width + column] as u32;
            let source_alpha = coverage * color[3] as u32 / 255;
            if source_alpha == 0 {
                continue;
            }
            let offset = (py as usize * canvas_width as usize + px as usize) * 4;
            let destination_alpha = rgba[offset + 3] as u32;
            let inverse = 255 - source_alpha;
            let alpha_numerator = source_alpha * 255 + destination_alpha * inverse;
            for channel in 0..3 {
                let color_numerator = color[channel] as u32 * source_alpha * 255
                    + rgba[offset + channel] as u32 * destination_alpha * inverse;
                rgba[offset + channel] =
                    ((color_numerator + alpha_numerator / 2) / alpha_numerator) as u8;
            }
            rgba[offset + 3] = ((alpha_numerator + 127) / 255) as u8;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        MaskMatte, MaskRasterPoint, MaskRasterRecipe, MaskRasterText, MaskRasterTransform,
        TextRasterRecipe, TextureRasterizer,
    };

    const NOTO_SANS_REGULAR: &[u8] = include_bytes!("../tests/fixtures/NotoSans-Regular.ttf");

    fn mask_recipe(shape: &str, width: u32, height: u32) -> MaskRasterRecipe {
        MaskRasterRecipe {
            width,
            height,
            shape: shape.into(),
            x: width as f32 / 2.0,
            y: height as f32 / 2.0,
            mask_width: width as f32 * 0.8,
            mask_height: height as f32 * 0.8,
            ..Default::default()
        }
    }

    fn alpha_at(pixels: &[u8], width: u32, x: u32, y: u32) -> u8 {
        pixels[(y as usize * width as usize + x as usize) * 4 + 3]
    }

    fn has_ink(pixels: &[u8]) -> bool {
        pixels.chunks_exact(4).any(|pixel| pixel[3] != 0)
    }

    #[test]
    fn glyph_coverage_retains_straight_alpha_color_and_blends_overlaps() {
        let mut pixel = [0_u8; 4];
        super::blend_glyph(&mut pixel, 1, 1, 0, 0, 1, 1, &[128], [255, 255, 255, 255]);
        assert_eq!(pixel, [255, 255, 255, 128]);
        super::blend_glyph(&mut pixel, 1, 1, 0, 0, 1, 1, &[255], [255, 0, 0, 128]);
        assert_eq!(pixel, [255, 85, 85, 192]);
    }
    #[test]
    fn fixed_font_shapes_ligature_and_non_ascii_multiline_text() {
        let recipe = TextRasterRecipe {
            width: 320,
            height: 96,
            content: "office\ncafé Ω".into(),
            font_size_px: 28.0,
            font_weight: "normal".into(),
            font_style: "normal".into(),
            text_align: "center".into(),
            letter_spacing: 1.25,
            line_height_px: 34.0,
            color: "#3366cccc".into(),
            x: 160.0,
            y: 48.0,
        };
        let shaped_office = TextureRasterizer::shaped_glyph_ids(NOTO_SANS_REGULAR, "office")
            .expect("shape fixture text");
        assert!(shaped_office.len() < "office".chars().count());
        let pixels = TextureRasterizer::rasterize_text(&recipe, NOTO_SANS_REGULAR)
            .expect("fixed fixture font");
        let baseline = include_bytes!("../tests/fixtures/text-office-cafe.rgba");
        assert_eq!(
            pixels.as_slice(),
            baseline.as_slice(),
            "fixed-font shaping, multiline layout, tracking or alpha pixels changed"
        );
    }

    #[test]
    fn text_glyphs_follow_the_centered_line_box_for_single_and_multiple_lines() {
        let font = super::RasterizerFont::from_bytes(NOTO_SANS_REGULAR).expect("fixture font");
        let face = rustybuzz::Face::from_slice(NOTO_SANS_REGULAR, 0).expect("fixture face");
        let mut recipe = TextRasterRecipe {
            width: 160,
            height: 200,
            content: "H".into(),
            font_size_px: 40.0,
            font_weight: "normal".into(),
            font_style: "normal".into(),
            text_align: "center".into(),
            letter_spacing: 0.0,
            line_height_px: 50.0,
            color: "#ffffff".into(),
            x: 80.0,
            y: 100.0,
        };
        let glyph_id = face.glyph_index('H').expect("fixture glyph").0;
        let (metrics, _) = font.font.rasterize_indexed(glyph_id, recipe.font_size_px);
        let baseline_offset = (face.ascender() as f32 + face.descender() as f32)
            * recipe.font_size_px
            / (2.0 * face.units_per_em() as f32);
        let expected_top = |line_center: f32| {
            (line_center + baseline_offset - metrics.height as f32 - metrics.ymin as f32).round()
                as usize
        };
        let ink_rows = |pixels: &[u8]| -> Vec<usize> {
            pixels
                .chunks_exact(recipe.width as usize * 4)
                .enumerate()
                .filter_map(|(y, row)| row.chunks_exact(4).any(|pixel| pixel[3] > 0).then_some(y))
                .collect()
        };
        let single =
            TextureRasterizer::rasterize_text_with_font(&recipe, &font).expect("single line");
        assert_eq!(
            ink_rows(&single).first().copied(),
            Some(expected_top(100.0)),
            "the recipe y anchor is the line-box center, not its alphabetic baseline"
        );

        recipe.content = "H\nH".into();
        let multi = TextureRasterizer::rasterize_text_with_font(&recipe, &font).expect("two lines");
        let rows = ink_rows(&multi);
        assert_eq!(rows.first().copied(), Some(expected_top(75.0)));
        assert!(
            rows.contains(&expected_top(125.0)),
            "second line lost its centered baseline"
        );
        assert_eq!(
            rows.last().copied(),
            Some(expected_top(125.0) + metrics.height - 1)
        );
    }

    #[test]
    fn scaled_text_animations_keep_the_line_box_center_as_their_pivot() {
        let font = super::RasterizerFont::from_bytes(NOTO_SANS_REGULAR).expect("fixture font");
        let face = rustybuzz::Face::from_slice(NOTO_SANS_REGULAR, 0).expect("fixture face");
        let glyph_id = face.glyph_index('H').expect("fixture glyph").0;
        let baseline_offset = (face.ascender() as f32 + face.descender() as f32) * 40.0
            / (2.0 * face.units_per_em() as f32);
        for (phase, kind, time, scale) in [
            ("entrance", "bounce-in", 50.0, 0.65),
            ("exit", "dissolve", 950.0, 1.1),
        ] {
            let mut animation = serde_json::json!({});
            animation[phase] = serde_json::json!({"type": kind, "duration": 100.0,
                "stagger": 0.0, "unit": "character", "easing": [0.0, 0.0, 1.0, 1.0]});
            let pixels = rendered_text(&text_recipe_json(serde_json::json!({
                "height": 200, "content": "H", "fontSizePx": 40.0,
                "lineHeightPx": 50.0, "y": 100.0, "textAnimation": animation,
                "localTime": time, "elementDuration": 1000.0,
            })));
            let (metrics, _) = font.font.rasterize_indexed(glyph_id, 40.0 * scale);
            let expected_top =
                (100.0 + baseline_offset * scale - metrics.height as f32 - metrics.ymin as f32)
                    .round() as usize;
            let top = pixels
                .chunks_exact(160 * 4)
                .position(|row| row.chunks_exact(4).any(|pixel| pixel[3] > 0));
            assert_eq!(
                top,
                Some(expected_top),
                "{kind} drifted away from its line-box pivot"
            );
        }
    }

    #[test]
    fn letter_spacing_preserves_the_right_alignment_anchor_after_shaping() {
        let mut recipe = TextRasterRecipe {
            width: 320,
            height: 96,
            content: "office".into(),
            font_size_px: 28.0,
            font_weight: "normal".into(),
            font_style: "normal".into(),
            text_align: "right".into(),
            letter_spacing: 0.0,
            line_height_px: 34.0,
            color: "#ffffff".into(),
            x: 280.0,
            y: 48.0,
        };
        let right_edge = |pixels: &[u8]| {
            pixels
                .chunks_exact(4)
                .enumerate()
                .filter(|(_, pixel)| pixel[3] != 0)
                .map(|(index, _)| (index % 320) as i32)
                .max()
                .expect("text has ink")
        };
        let unspaced =
            TextureRasterizer::rasterize_text(&recipe, NOTO_SANS_REGULAR).expect("unspaced");
        recipe.letter_spacing = 10.0;
        let spaced = TextureRasterizer::rasterize_text(&recipe, NOTO_SANS_REGULAR).expect("spaced");
        assert!(
            (right_edge(&spaced) - right_edge(&unspaced)).abs() <= 1,
            "letter spacing moved the final glyph away from the right-aligned anchor"
        );
    }
    #[test]
    fn linear_gradient_matches_recipe_endpoint_pixels() {
        let pixels = TextureRasterizer::rasterize_linear_gradient(3, 1, 0.0, "#000000", "#ffffff")
            .expect("gradient");
        assert_eq!(&pixels[0..4], &[0, 0, 0, 255]);
        assert_eq!(&pixels[4..8], &[128, 128, 128, 255]);
        assert_eq!(&pixels[8..12], &[255, 255, 255, 255]);
    }

    #[test]
    fn mask_recipe_rejects_unknown_shape_and_rasterizes_ellipse() {
        let error = TextureRasterizer::rasterize_mask(&mask_recipe("trapezoid", 5, 5))
            .expect_err("unsupported shape");
        assert!(error.contains("unsupported"));
        let mut recipe = mask_recipe("ellipse", 5, 5);
        recipe.x = 2.0;
        recipe.y = 2.0;
        recipe.mask_width = 4.0;
        recipe.mask_height = 4.0;
        let pixels = TextureRasterizer::rasterize_mask(&recipe).expect("ellipse");
        assert_eq!(
            &pixels[(2 * 5 + 2) * 4..(2 * 5 + 2) * 4 + 4],
            &[255, 255, 255, 255]
        );
        assert_eq!(&pixels[0..4], &[0, 0, 0, 0]);
    }

    #[test]
    fn every_builtin_shape_rasterizes_its_real_geometry() {
        for shape in [
            "heart",
            "diamond",
            "star",
            "cinematic-bars",
            "split",
            "rectangle",
            "ellipse",
        ] {
            let pixels = TextureRasterizer::rasterize_mask(&mask_recipe(shape, 32, 32))
                .unwrap_or_else(|error| panic!("{shape}: {error}"));
            assert!(has_ink(&pixels), "{shape} produced no coverage");
        }

        // Freeform anchors are offsets from the mask center normalized to the
        // local canvas (`freeformMaskLocalPointToCanvas`); 0,0 is the center,
        // so canvas-fraction values would push this triangle off the frame.
        let mut freeform = mask_recipe("freeform", 16, 16);
        freeform.path = vec![
            MaskRasterPoint {
                x: -0.25,
                y: -0.25,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.25,
                y: -0.25,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.0,
                y: 0.25,
                ..Default::default()
            },
        ];
        let pixels = TextureRasterizer::rasterize_mask(&freeform).expect("freeform");
        assert_eq!(alpha_at(&pixels, 16, 8, 8), 255);
        assert_eq!(alpha_at(&pixels, 16, 8, 9), 255);
        assert_eq!(alpha_at(&pixels, 16, 1, 1), 0);
        assert_eq!(alpha_at(&pixels, 16, 8, 2), 0);
        freeform.closed = false;
        let open = TextureRasterizer::rasterize_mask(&freeform).expect("open freeform");
        assert!(!has_ink(&open), "open freeform paths do not fill");

        let mut text = mask_recipe("text", 160, 90);
        text.x = 80.0;
        text.y = 45.0;
        text.text = Some(MaskRasterText {
            content: "mask".into(),
            font_size: 30.0,
            font_family: "Noto Sans".into(),
            ..Default::default()
        });
        let font = super::RasterizerFont::from_bytes(NOTO_SANS_REGULAR).expect("font");
        let pixels = TextureRasterizer::rasterize_mask_with_resources(&text, None, Some(&font))
            .expect("text mask");
        assert!(has_ink(&pixels));
    }

    #[test]
    fn freeform_centered_anchors_follow_rotation_scale_and_closure() {
        let mut recipe = mask_recipe("freeform", 64, 64);
        // A 0.4 x 0.1 rectangle authored around the mask center: x covers
        // 32 +- 12.8 and y covers 32 +- 3.2.
        recipe.path = vec![
            MaskRasterPoint {
                x: -0.2,
                y: -0.05,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.2,
                y: -0.05,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.2,
                y: 0.05,
                ..Default::default()
            },
            MaskRasterPoint {
                x: -0.2,
                y: 0.05,
                ..Default::default()
            },
        ];
        let pixels = TextureRasterizer::rasterize_mask(&recipe).expect("freeform rectangle");
        assert_eq!(alpha_at(&pixels, 64, 32, 32), 255);
        assert_eq!(alpha_at(&pixels, 64, 24, 32), 255);
        assert_eq!(alpha_at(&pixels, 64, 48, 32), 0);
        assert_eq!(alpha_at(&pixels, 64, 32, 36), 0);

        recipe.rotation_degrees = 90.0;
        let rotated = TextureRasterizer::rasterize_mask(&recipe).expect("rotated freeform");
        assert_eq!(alpha_at(&rotated, 64, 32, 42), 255);
        assert_eq!(alpha_at(&rotated, 64, 42, 32), 0);
        assert_eq!(alpha_at(&rotated, 64, 32, 18), 0);

        recipe.rotation_degrees = 0.0;
        recipe.scale = 2.0;
        let scaled = TextureRasterizer::rasterize_mask(&recipe).expect("scaled freeform");
        assert_eq!(alpha_at(&scaled, 64, 48, 32), 255);
        assert_eq!(alpha_at(&scaled, 64, 32, 36), 255);
        assert_eq!(alpha_at(&scaled, 64, 32, 40), 0);

        recipe.scale = 1.0;
        recipe.closed = false;
        let open = TextureRasterizer::rasterize_mask(&recipe).expect("open freeform");
        assert!(!has_ink(&open), "open freeform paths never fill");
    }

    #[test]
    fn freeform_handles_curve_both_outgoing_and_incoming_segments() {
        let mut recipe = mask_recipe("freeform", 64, 64);
        let arch = |out_y: f32, in_y: f32| {
            vec![
                MaskRasterPoint {
                    x: -0.3,
                    y: 0.0,
                    out_y,
                    ..Default::default()
                },
                MaskRasterPoint {
                    x: 0.3,
                    y: 0.0,
                    in_y,
                    ..Default::default()
                },
            ]
        };
        // Both handles pull the closing outline 24px above the chord; the
        // filled region then reaches row 15 while the endpoints stay at y=32.
        recipe.path = arch(-0.5, -0.5);
        let arched = TextureRasterizer::rasterize_mask(&recipe).expect("arched freeform");
        assert_eq!(alpha_at(&arched, 64, 32, 15), 255);
        assert_eq!(alpha_at(&arched, 64, 5, 15), 0);

        recipe.path = arch(-0.5, 0.0);
        let outgoing = TextureRasterizer::rasterize_mask(&recipe).expect("out handle");
        assert_eq!(alpha_at(&outgoing, 64, 32, 15), 0);
        assert_eq!(alpha_at(&outgoing, 64, 32, 24), 255);

        recipe.path = arch(0.0, -0.5);
        let incoming = TextureRasterizer::rasterize_mask(&recipe).expect("in handle");
        assert_eq!(alpha_at(&incoming, 64, 32, 15), 0);
        assert_eq!(alpha_at(&incoming, 64, 32, 24), 255);

        recipe.path = arch(0.0, 0.0);
        let flat = TextureRasterizer::rasterize_mask(&recipe).expect("flat freeform");
        assert!(
            !has_ink(&flat),
            "collinear anchors without handles enclose no area"
        );
    }

    #[test]
    fn freeform_local_geometry_uses_the_transform_raster_not_the_frame_canvas() {
        let mut recipe = mask_recipe("freeform", 32, 32);
        recipe.transform = Some(MaskRasterTransform {
            center_x: 16.0,
            center_y: 16.0,
            width: 16.0,
            height: 16.0,
            rotation_degrees: 0.0,
            flip_x: false,
            flip_y: false,
        });
        recipe.x = 8.0;
        recipe.y = 8.0;
        recipe.path = vec![
            MaskRasterPoint {
                x: -0.25,
                y: -0.25,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.25,
                y: -0.25,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.0,
                y: 0.25,
                ..Default::default()
            },
        ];
        let pixels = TextureRasterizer::rasterize_mask(&recipe).expect("transformed freeform");
        assert_eq!(alpha_at(&pixels, 32, 16, 16), 255);
        assert_eq!(alpha_at(&pixels, 32, 1, 1), 0);
        assert_eq!(
            alpha_at(&pixels, 32, 10, 10),
            0,
            "normalization must use the 16px local raster, not the 32px frame"
        );
    }

    #[test]
    fn mask_rotation_rotates_rectangle_and_ellipse_geometry() {
        let mut recipe = mask_recipe("rectangle", 9, 9);
        recipe.x = 4.0;
        recipe.y = 4.0;
        recipe.mask_width = 8.0;
        recipe.mask_height = 2.0;
        let unrotated = TextureRasterizer::rasterize_mask(&recipe).expect("rectangle");
        assert_eq!(alpha_at(&unrotated, 9, 0, 4), 255);
        recipe.rotation_degrees = 90.0;
        let rotated = TextureRasterizer::rasterize_mask(&recipe).expect("rotated rectangle");
        assert_eq!(alpha_at(&rotated, 9, 4, 0), 255);
        assert_eq!(alpha_at(&rotated, 9, 0, 4), 0);

        recipe.shape = "ellipse".into();
        let rotated = TextureRasterizer::rasterize_mask(&recipe).expect("rotated ellipse");
        assert_eq!(alpha_at(&rotated, 9, 4, 0), 255);
        assert_eq!(alpha_at(&rotated, 9, 0, 4), 0);
    }

    #[test]
    fn mask_transform_places_the_local_raster_like_the_ts_draw() {
        let mut recipe = mask_recipe("rectangle", 10, 10);
        recipe.transform = Some(MaskRasterTransform {
            center_x: 5.0,
            center_y: 5.0,
            width: 4.0,
            height: 4.0,
            rotation_degrees: 0.0,
            flip_x: false,
            flip_y: false,
        });
        recipe.x = 2.0;
        recipe.y = 2.0;
        recipe.mask_width = 4.0;
        recipe.mask_height = 4.0;
        let pixels = TextureRasterizer::rasterize_mask(&recipe).expect("transform");
        assert_eq!(alpha_at(&pixels, 10, 5, 5), 255);
        assert_eq!(alpha_at(&pixels, 10, 1, 1), 0);

        recipe.transform.as_mut().unwrap().flip_x = true;
        recipe.mask_width = 2.0;
        recipe.x = 1.0;
        let flipped = TextureRasterizer::rasterize_mask(&recipe).expect("flipped");
        assert_eq!(alpha_at(&flipped, 10, 3, 5), 0);
        assert_eq!(alpha_at(&flipped, 10, 6, 5), 255);
    }

    #[test]
    fn pixel_matte_is_consumed_and_missing_matte_is_an_explicit_failure() {
        let mut recipe = mask_recipe("pixelmask", 4, 4);
        recipe.matte_texture_id = Some("matte:track/element/mask".into());
        recipe.matte_width = 2;
        recipe.matte_height = 2;
        let error = TextureRasterizer::rasterize_mask(&recipe).expect_err("missing matte");
        assert!(error.contains("matte"));

        let matte = MaskMatte::r8(&[255, 0, 0, 255], 2, 2);
        let pixels = TextureRasterizer::rasterize_mask_with_resources(&recipe, Some(matte), None)
            .expect("pixel matte");
        assert_eq!(&pixels[0..4], &[255, 255, 255, 255]);
        assert_eq!(&pixels[12..16], &[0, 0, 0, 0]);
        assert_eq!(
            &pixels[(3 * 4 + 3) * 4..(3 * 4 + 3) * 4 + 4],
            &[255, 255, 255, 255]
        );
    }

    #[test]
    fn stroke_only_rasterizes_the_stroke_path_without_the_fill() {
        let mut recipe = mask_recipe("rectangle", 12, 12);
        recipe.x = 6.0;
        recipe.y = 6.0;
        recipe.mask_width = 8.0;
        recipe.mask_height = 8.0;
        recipe.stroke_width = 2.0;
        recipe.stroke_color = "#ff0000".into();
        recipe.stroke_only = true;
        let pixels = TextureRasterizer::rasterize_mask(&recipe).expect("stroke");
        assert_eq!(alpha_at(&pixels, 12, 6, 6), 0);
        assert_eq!(
            &pixels[(2 * 12 + 2) * 4..(2 * 12 + 2) * 4 + 4],
            &[255, 0, 0, 255]
        );

        recipe.stroke_align = "inside".into();
        let inside = TextureRasterizer::rasterize_mask(&recipe).expect("inside stroke");
        assert_eq!(alpha_at(&inside, 12, 6, 6), 0);
        assert_eq!(alpha_at(&inside, 12, 2, 2), 255);

        let mut freeform = mask_recipe("freeform", 16, 16);
        freeform.path = vec![
            MaskRasterPoint {
                x: -0.4,
                y: -0.4,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.4,
                y: -0.4,
                ..Default::default()
            },
            MaskRasterPoint {
                x: 0.0,
                y: 0.4,
                ..Default::default()
            },
        ];
        freeform.stroke_width = 3.0;
        freeform.stroke_only = true;
        let pixels = TextureRasterizer::rasterize_mask(&freeform).expect("freeform stroke");
        assert!(has_ink(&pixels));
        assert_eq!(alpha_at(&pixels, 16, 8, 8), 0);
        assert_eq!(
            alpha_at(&pixels, 16, 8, 1),
            255,
            "the top edge lies on the authored stroke"
        );

        freeform.closed = false;
        let open = TextureRasterizer::rasterize_mask(&freeform).expect("open freeform stroke");
        assert!(!has_ink(&open), "open freeform paths do not stroke");
    }

    #[test]
    fn raw_mask_recipe_json_keeps_legacy_and_extended_fields() {
        let legacy: MaskRasterRecipe = serde_json::from_value(serde_json::json!({
            "kind": "mask-shape",
            "width": 5,
            "height": 5,
            "shape": "ellipse",
            "x": 2.0,
            "y": 2.0,
            "maskWidth": 4.0,
            "maskHeight": 4.0,
        }))
        .expect("legacy recipe");
        assert_eq!(legacy.scale, 1.0);
        assert!(legacy.closed);
        assert_eq!(legacy.stroke_color, "#ffffff");
        let pixels = TextureRasterizer::rasterize_mask(&legacy).expect("legacy raster");
        assert_eq!(alpha_at(&pixels, 5, 2, 2), 255);

        // The scene-frame builder always writes `"path"` and `"text"` slots;
        // absent values arrive as JSON null rather than omitted fields.
        let emitted: MaskRasterRecipe = serde_json::from_value(serde_json::json!({
            "kind": "mask-shape",
            "shape": "rectangle",
            "width": 32,
            "height": 32,
            "transform": {
                "centerX": 16.0, "centerY": 16.0, "width": 16.0, "height": 12.0,
                "rotationDegrees": 0.0, "flipX": false, "flipY": false
            },
            "x": 8.0, "y": 6.0,
            "maskWidth": 8.0, "maskHeight": 6.0,
            "rotationDegrees": 0.0, "scale": 1.0,
            "strokeWidth": 0.0, "strokeColor": "#ffffff", "strokeAlign": "center",
            "path": null, "closed": true, "text": null
        }))
        .expect("scene-frame mask recipe");
        assert!(emitted.path.is_empty());
        assert!(emitted.text.is_none());
        let pixels = TextureRasterizer::rasterize_mask(&emitted).expect("emitted raster");
        assert_eq!(alpha_at(&pixels, 32, 16, 16), 255);
        assert_eq!(alpha_at(&pixels, 32, 1, 1), 0);
    }

    #[test]
    fn solid_recipe_preserves_explicit_alpha_channel() {
        let pixels = TextureRasterizer::rasterize_solid_color(1, 1, "#12345680").expect("solid");
        assert_eq!(pixels, vec![0x12, 0x34, 0x56, 0x80]);
    }

    #[test]
    fn text_requires_explicit_font_bytes() {
        let recipe = TextRasterRecipe {
            width: 16,
            height: 16,
            content: "text".into(),
            font_size_px: 12.0,
            font_weight: "normal".into(),
            font_style: "normal".into(),
            text_align: "center".into(),
            letter_spacing: 0.0,
            line_height_px: 14.0,
            color: "#ffffff".into(),
            x: 8.0,
            y: 8.0,
        };
        let error = TextureRasterizer::rasterize_text(&recipe, &[]).expect_err("missing font");
        assert!(error.contains("font bytes"));
    }

    #[test]
    fn graphic_recipes_preserve_their_registry_shapes_and_colors() {
        use super::GraphicRasterRecipe;
        let recipe = |definition: &str, params: serde_json::Value| GraphicRasterRecipe {
            definition_id: definition.into(),
            params: params.as_object().cloned().unwrap_or_default(),
            width: 64,
            height: 64,
        };

        let rectangle = TextureRasterizer::rasterize_graphic(&recipe(
            "rectangle",
            serde_json::json!({ "fill": "#ff0000", "cornerRadius": 50 }),
        ))
        .expect("rectangle");
        assert_eq!(
            &rectangle[0..4],
            &[0, 0, 0, 0],
            "rounded corners stay transparent"
        );
        assert_eq!(alpha_at(&rectangle, 64, 32, 32), 255);

        let ellipse = TextureRasterizer::rasterize_graphic(&recipe(
            "ellipse",
            serde_json::json!({ "fill": "#00ff00" }),
        ))
        .expect("ellipse");
        assert_eq!(alpha_at(&ellipse, 64, 32, 32), 255);
        assert_eq!(alpha_at(&ellipse, 64, 0, 0), 0);

        let star = TextureRasterizer::rasterize_graphic(&recipe(
            "star",
            serde_json::json!({ "fill": "#ffffff", "points": 5, "depth": 45 }),
        ))
        .expect("star");
        assert_eq!(alpha_at(&star, 64, 32, 32), 255);
        assert_eq!(
            alpha_at(&star, 64, 0, 0),
            0,
            "star is not a full-canvas fill"
        );

        let polygon = TextureRasterizer::rasterize_graphic(&recipe(
            "polygon",
            serde_json::json!({ "fill": "#ffffff", "sides": 6 }),
        ))
        .expect("polygon");
        assert_eq!(alpha_at(&polygon, 64, 32, 32), 255);
        assert_eq!(alpha_at(&polygon, 64, 0, 0), 0);

        let gradient = TextureRasterizer::rasterize_graphic(&recipe(
            "gradient-rectangle",
            serde_json::json!({ "colorStart": "#000000", "colorEnd": "#ffffff", "angle": 0 }),
        ))
        .expect("gradient rectangle");
        assert_ne!(
            &gradient[0..4],
            &gradient[(64 * 63 + 63) * 4..(64 * 63 + 63) * 4 + 4]
        );

        let error = TextureRasterizer::rasterize_graphic(&recipe("unknown", serde_json::json!({})))
            .expect_err("unknown graphic");
        assert!(error.contains("unsupported native graphic definition"));
    }

    fn text_recipe_json(overrides: serde_json::Value) -> String {
        let mut base = serde_json::json!({
            "kind": "text", "width": 160, "height": 100,
            "content": "A", "fontSizePx": 20.0, "fontWeight": "normal",
            "fontStyle": "normal", "textAlign": "center", "letterSpacing": 0.0,
            "lineHeightPx": 20.0, "color": "#ffffff", "x": 80.0, "y": 50.0,
        });
        for (key, value) in overrides.as_object().expect("override object") {
            base[key.as_str()] = value.clone();
        }
        base.to_string()
    }

    fn rendered_text_result(recipe: &str) -> Result<Vec<u8>, String> {
        let font = super::RasterizerFont::from_bytes(NOTO_SANS_REGULAR).expect("font");
        TextureRasterizer::rasterize_recipe_with_resources(recipe, None, Some(&font))
    }

    fn rendered_text(recipe: &str) -> Vec<u8> {
        rendered_text_result(recipe).expect("text recipe")
    }

    fn ink_count(pixels: &[u8]) -> usize {
        pixels.chunks_exact(4).filter(|pixel| pixel[3] != 0).count()
    }

    fn pixel_at(pixels: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
        let offset = (y as usize * width as usize + x as usize) * 4;
        [
            pixels[offset],
            pixels[offset + 1],
            pixels[offset + 2],
            pixels[offset + 3],
        ]
    }

    #[test]
    fn text_background_renders_its_real_rect_and_color() {
        let pixels = rendered_text(&text_recipe_json(serde_json::json!({
            "background": {
                "enabled": true, "color": "#3366cc", "paddingX": 10.0,
                "paddingY": 6.0, "offsetX": 0.0, "offsetY": 0.0, "cornerRadius": 0.0,
            },
            "fontSizeRatio": 1.0,
        })));
        assert_eq!(pixel_at(&pixels, 160, 66, 37), [0x33, 0x66, 0xcc, 255]);
        assert_eq!(pixel_at(&pixels, 160, 2, 2), [0, 0, 0, 0]);
    }

    #[test]
    fn text_decorations_add_shared_underline_and_strikethrough_pixels() {
        let plain = rendered_text(&text_recipe_json(
            serde_json::json!({"content": "H", "y": 50.0}),
        ));
        let underline = rendered_text(&text_recipe_json(serde_json::json!({
            "content": "H", "y": 50.0, "textDecoration": "underline",
        })));
        let strike = rendered_text(&text_recipe_json(serde_json::json!({
            "content": "H", "y": 50.0, "textDecoration": "line-through",
        })));
        assert!(
            ink_count(&underline) > ink_count(&plain),
            "underline omitted"
        );
        assert!(
            ink_count(&strike) > ink_count(&plain),
            "strikethrough omitted"
        );
        let extra_row =
            |pixels: &[u8]| (60..62).any(|y| (60..100).any(|x| pixel_at(pixels, 160, x, y)[3] > 0));
        assert!(extra_row(&underline) ^ extra_row(&plain));
        let error = rendered_text_result(&text_recipe_json(serde_json::json!({
            "textDecoration": "overline",
        })))
        .expect_err("unsupported decoration must fail");
        assert!(error.contains("textDecoration"), "{error}");
    }

    #[test]
    fn text_typewriter_hides_glyphs_before_entry_and_matches_final_layout() {
        let animation = serde_json::json!({
            "textAnimation": {"entrance": {"type": "typewriter", "duration": 100.0,
                "stagger": 0.0, "unit": "character", "easing": [0.0, 0.0, 1.0, 1.0]}},
            "elementDuration": 1000.0,
        });
        let mut before = animation.clone();
        before["localTime"] = serde_json::json!(0.0);
        let hidden = rendered_text(&text_recipe_json(before));
        assert_eq!(
            ink_count(&hidden),
            0,
            "typewriter leaked glyphs before entry"
        );

        let mut complete = animation;
        complete["localTime"] = serde_json::json!(500.0);
        let visible = rendered_text(&text_recipe_json(complete));
        assert!(ink_count(&visible) > 0, "typewriter did not reveal glyphs");
        let final_frame = rendered_text(&text_recipe_json(serde_json::json!({})));
        assert_eq!(
            visible, final_frame,
            "typewriter final frame layout drifted"
        );
    }

    #[test]
    fn text_exit_animation_terminates_without_ink() {
        let pixels = rendered_text(&text_recipe_json(serde_json::json!({
            "textAnimation": {"exit": {"type": "slide-down", "duration": 200.0,
                "stagger": 0.0, "unit": "character", "easing": [0.0, 0.0, 1.0, 1.0]}},
            "localTime": 1000.0, "elementDuration": 1000.0,
        })));
        assert_eq!(ink_count(&pixels), 0, "exit animation left terminal glyphs");
    }

    #[test]
    fn text_accepts_real_styled_faces_and_synthesizes_missing_variants() {
        let normal = rendered_text(&text_recipe_json(serde_json::json!({"content": "office"})));
        let italic = rendered_text(&text_recipe_json(serde_json::json!({
            "content": "office", "fontStyle": "italic",
        })));
        let bold = rendered_text(&text_recipe_json(serde_json::json!({
            "content": "office", "fontWeight": "bold",
        })));
        assert!(ink_count(&italic) > 0);
        assert!(ink_count(&bold) > 0);
        assert_ne!(italic, normal, "italic font style was silently dropped");
        assert_ne!(bold, normal, "bold font weight was silently dropped");
        let error = rendered_text_result(&text_recipe_json(serde_json::json!({
            "fontStyle": "slanted",
        })))
        .expect_err("unsupported font style must fail");
        assert!(error.contains("fontStyle"), "{error}");
    }

    #[test]
    fn generic_recipe_json_dispatches_graphic_and_mask_kinds() {
        let graphic = TextureRasterizer::rasterize_recipe_json(
            r##"{"kind":"graphic","definitionId":"ellipse","params":{"fill":"#ffffff"},"width":32,"height":32}"##,
        )
        .expect("graphic recipe");
        assert_eq!(alpha_at(&graphic, 32, 16, 16), 255);
        assert_eq!(alpha_at(&graphic, 32, 0, 0), 0);

        let mask = TextureRasterizer::rasterize_recipe_json(
            r##"{"kind":"mask-shape","width":8,"height":8,"shape":"rectangle","x":4,"y":4,"maskWidth":4,"maskHeight":4}"##,
        )
        .expect("mask recipe");
        assert_eq!(alpha_at(&mask, 8, 4, 4), 255);
        let error = TextureRasterizer::rasterize_recipe_json(
            r##"{"kind":"mask-shape","width":8,"height":8,"shape":"text","x":4,"y":4,"text":{"content":"x","fontSize":12}}"##,
        )
        .expect_err("text needs explicit host font");
        assert!(error.contains("font"));

        let background = TextureRasterizer::rasterize_recipe_json(
            r##"{"kind":"css-background","width":2,"height":1,"css":"#ff0000"}"##,
        )
        .expect("css background");
        assert_eq!(background, vec![255, 0, 0, 255, 255, 0, 0, 255]);
    }
}
