use serde::{Deserialize, Serialize};

/// Data-only texture recipe shared with native renderers and the web renderer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum TextureRecipe {
    SolidColor {
        color: String,
    },
    LinearGradient {
        #[serde(rename = "angleDegrees")]
        angle_degrees: f32,
        #[serde(rename = "startColor")]
        start_color: String,
        #[serde(rename = "endColor")]
        end_color: String,
    },
}

/// Data-only geometry for a native rectangle or ellipse mask recipe.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskShapeGeometry {
    pub kind: String,
    pub shape: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// The only currently supported native text recipe kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TextRecipeKind {
    #[serde(rename = "text")]
    Text,
}
/// Data-only text recipe shared with native renderers and the web renderer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRecipe {
    pub kind: TextRecipeKind,
    pub content: String,
    pub font_family: String,
    pub font_size_px: f64,
    pub font_weight: String,
    pub font_style: String,
    pub text_align: String,
    pub letter_spacing: f64,
    pub line_height_px: f64,
    pub color: String,
    pub x: f64,
    pub y: f64,
    pub rotation_degrees: f64,
    pub scale_x: f64,
    pub scale_y: f64,
}

/// Inputs that determine whether a text node can use a native text recipe.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRecipeEligibility {
    pub has_text_animation: bool,
    pub has_background: bool,
    pub text_decoration: String,
    pub rotate: f64,
    pub scale_x: f64,
    pub scale_y: f64,
    pub font_weight: String,
    pub font_style: String,
    pub text_baseline: Option<String>,
    pub color: String,
}

/// Builds the canvas font string used by the TypeScript text renderer.
pub fn css_font_string(
    font_style: &str,
    font_weight: &str,
    font_size_px: f64,
    font_family: &str,
) -> String {
    use std::fmt::Write;

    let mut font =
        String::with_capacity(font_style.len() + font_weight.len() + font_family.len() + 32);
    write!(font, "{font_style} {font_weight} {font_size_px}px \"")
        .expect("writing to a String cannot fail");
    for character in font_family.chars() {
        if character == '"' {
            font.push_str("\\\"");
        } else {
            font.push(character);
        }
    }
    font.push_str("\", sans-serif");
    font
}

/// Returns whether text parameters satisfy the web renderer's native recipe gate.
pub fn text_recipe_supports_native(params: TextRecipeEligibility) -> bool {
    let color = params.color.as_bytes();
    !params.has_text_animation
        && !params.has_background
        && params.text_decoration == "none"
        && params.rotate == 0.0
        && params.scale_x == 1.0
        && params.scale_y == 1.0
        && (params.font_weight == "normal" || params.font_weight == "bold")
        && params.font_style == "normal"
        && params
            .text_baseline
            .as_deref()
            .is_none_or(|baseline| baseline == "middle")
        && color.len() == 7
        && color[0] == b'#'
        && color[1..].iter().all(u8::is_ascii_hexdigit)
}

/// Computes rectangle/ellipse mask geometry from mask parameters and layer quad.
pub fn mask_shape_geometry(
    shape: &str,
    center_x: f64,
    center_y: f64,
    width: f64,
    height: f64,
    scale: f64,
    quad_center_x: f64,
    quad_center_y: f64,
    quad_width: f64,
    quad_height: f64,
) -> Option<MaskShapeGeometry> {
    if shape != "rectangle" && shape != "ellipse" {
        return None;
    }
    Some(MaskShapeGeometry {
        kind: "mask-shape".into(),
        shape: shape.into(),
        x: (quad_center_x + center_x * quad_width) as f32,
        y: (quad_center_y + center_y * quad_height) as f32,
        width: (width * quad_width * scale) as f32,
        height: (height * quad_height * scale) as f32,
    })
}

/// Parses the deliberately narrow CSS gradient syntax consumed by the web renderer.
///
/// Preserves the TypeScript parser's quirks: function name and `deg` are
/// case-insensitive, hex digits accept either case, whitespace is allowed only
/// inside the parentheses, and original color spelling is retained.
pub fn parse_linear_gradient(css: &str) -> Option<TextureRecipe> {
    let prefix = "linear-gradient(";
    if !css
        .get(..prefix.len())
        .is_some_and(|candidate| candidate.eq_ignore_ascii_case(prefix))
    {
        return None;
    }
    let inner = css.get(prefix.len()..)?.strip_suffix(')')?;
    let mut input = inner;
    skip_css_whitespace(&mut input);

    let angle_start = inner.len() - input.len();
    if input.starts_with('-') {
        input = &input[1..];
    }
    let integer_digits = input.bytes().take_while(u8::is_ascii_digit).count();
    if integer_digits == 0 {
        return None;
    }
    input = &input[integer_digits..];
    if input.starts_with('.') {
        input = &input[1..];
        let fraction_digits = input.bytes().take_while(u8::is_ascii_digit).count();
        if fraction_digits == 0 {
            return None;
        }
        input = &input[fraction_digits..];
    }
    let angle_end = inner.len() - input.len();
    let angle = inner[angle_start..angle_end].parse::<f32>().ok()?;
    if !input
        .get(..3)
        .is_some_and(|unit| unit.eq_ignore_ascii_case("deg"))
    {
        return None;
    }
    input = &input[3..];
    skip_css_whitespace(&mut input);
    input = input.strip_prefix(',')?;
    skip_css_whitespace(&mut input);
    let (start_color, remaining) = take_hex_color(input)?;
    input = remaining;
    skip_css_whitespace(&mut input);
    input = input.strip_prefix(',')?;
    skip_css_whitespace(&mut input);
    let (end_color, remaining) = take_hex_color(input)?;
    input = remaining;
    skip_css_whitespace(&mut input);
    if !input.is_empty() {
        return None;
    }

    Some(TextureRecipe::LinearGradient {
        angle_degrees: angle,
        start_color: start_color.to_owned(),
        end_color: end_color.to_owned(),
    })
}

fn skip_css_whitespace(input: &mut &str) {
    let len = input
        .char_indices()
        .take_while(|(_, c)| is_js_regex_whitespace(*c))
        .map(|(i, c)| i + c.len_utf8())
        .last()
        .unwrap_or(0);
    *input = &input[len..];
}

fn is_js_regex_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn take_hex_color(input: &str) -> Option<(&str, &str)> {
    let bytes = input.as_bytes();
    if bytes.len() < 7 || bytes[0] != b'#' || !bytes[1..7].iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    Some((&input[..7], &input[7..]))
}

#[cfg(test)]
mod tests {
    use super::{
        MaskShapeGeometry, TextRecipe, TextRecipeEligibility, TextRecipeKind, TextureRecipe,
        css_font_string, mask_shape_geometry, parse_linear_gradient, text_recipe_supports_native,
    };

    fn eligible_text_recipe() -> TextRecipeEligibility {
        TextRecipeEligibility {
            has_text_animation: false,
            has_background: false,
            text_decoration: "none".into(),
            rotate: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
            font_weight: "normal".into(),
            font_style: "normal".into(),
            text_baseline: None,
            color: "#123aBc".into(),
        }
    }

    #[test]
    fn allows_native_text_recipe_for_default_eligibility() {
        assert!(text_recipe_supports_native(eligible_text_recipe()));
    }

    #[test]
    fn rejects_each_native_text_recipe_disqualifier_individually() {
        let mut animation = eligible_text_recipe();
        animation.has_text_animation = true;
        let mut background = eligible_text_recipe();
        background.has_background = true;
        let mut underline = eligible_text_recipe();
        underline.text_decoration = "underline".into();
        let mut rotated = eligible_text_recipe();
        rotated.rotate = 1.0;
        let mut scaled_x = eligible_text_recipe();
        scaled_x.scale_x = 2.0;
        let mut scaled_y = eligible_text_recipe();
        scaled_y.scale_y = 2.0;
        let mut italic = eligible_text_recipe();
        italic.font_style = "italic".into();
        let mut numeric_weight = eligible_text_recipe();
        numeric_weight.font_weight = "600".into();
        let mut top_baseline = eligible_text_recipe();
        top_baseline.text_baseline = Some("top".into());
        let mut short_hex = eligible_text_recipe();
        short_hex.color = "#fff".into();
        let mut named_color = eligible_text_recipe();
        named_color.color = "red".into();
        let mut invalid_hex = eligible_text_recipe();
        invalid_hex.color = "#gggggg".into();

        for (reason, params) in [
            ("text animation", animation),
            ("background", background),
            ("underline", underline),
            ("rotation", rotated),
            ("scaleX", scaled_x),
            ("scaleY", scaled_y),
            ("italic", italic),
            ("numeric font weight", numeric_weight),
            ("top baseline", top_baseline),
            ("three-digit color", short_hex),
            ("named color", named_color),
            ("non-hex color", invalid_hex),
        ] {
            assert!(
                !text_recipe_supports_native(params),
                "native recipe unexpectedly supported with {reason}"
            );
        }
    }

    #[test]
    fn builds_css_font_strings_with_typescript_spacing_and_order() {
        for (style, weight, size, family, expected) in [
            (
                "normal",
                "normal",
                16.0,
                "Arial",
                "normal normal 16px \"Arial\", sans-serif",
            ),
            (
                "normal",
                "bold",
                18.0,
                "Inter",
                "normal bold 18px \"Inter\", sans-serif",
            ),
            (
                "italic",
                "normal",
                14.0,
                "Noto Sans",
                "italic normal 14px \"Noto Sans\", sans-serif",
            ),
            (
                "italic",
                "bold",
                20.0,
                "Inter",
                "italic bold 20px \"Inter\", sans-serif",
            ),
            (
                "normal",
                "normal",
                12.5,
                "Roboto",
                "normal normal 12.5px \"Roboto\", sans-serif",
            ),
            (
                "normal",
                "normal",
                14.0,
                "A\"B",
                r#"normal normal 14px "A\"B", sans-serif"#,
            ),
        ] {
            assert_eq!(css_font_string(style, weight, size, family), expected);
        }
    }

    #[test]
    fn serializes_text_recipe_with_typescript_wire_field_names() {
        let recipe = TextRecipe {
            kind: TextRecipeKind::Text,
            content: "hello".into(),
            font_family: "Arial".into(),
            font_size_px: 24.0,
            font_weight: "normal".into(),
            font_style: "normal".into(),
            text_align: "center".into(),
            letter_spacing: 0.5,
            line_height_px: 28.0,
            color: "#123456".into(),
            x: 100.0,
            y: 200.0,
            rotation_degrees: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
        };
        let serialized = serde_json::to_string(&recipe).unwrap();
        assert_eq!(
            serialized,
            r##"{"kind":"text","content":"hello","fontFamily":"Arial","fontSizePx":24.0,"fontWeight":"normal","fontStyle":"normal","textAlign":"center","letterSpacing":0.5,"lineHeightPx":28.0,"color":"#123456","x":100.0,"y":200.0,"rotationDegrees":0.0,"scaleX":1.0,"scaleY":1.0}"##
        );
        assert_eq!(
            serde_json::from_str::<TextRecipe>(&serialized).unwrap(),
            recipe
        );
    }
    #[test]
    fn computes_mask_shape_geometry_with_quad_and_scale() {
        assert_eq!(
            mask_shape_geometry(
                "rectangle",
                0.0,
                0.0,
                0.5,
                0.25,
                1.0,
                100.0,
                50.0,
                200.0,
                80.0
            ),
            Some(MaskShapeGeometry {
                kind: "mask-shape".into(),
                shape: "rectangle".into(),
                x: 100.0,
                y: 50.0,
                width: 100.0,
                height: 20.0,
            })
        );
        assert_eq!(
            mask_shape_geometry(
                "ellipse", 0.1, -0.2, 0.5, 0.25, 2.0, 100.0, 50.0, 200.0, 80.0
            ),
            Some(MaskShapeGeometry {
                kind: "mask-shape".into(),
                shape: "ellipse".into(),
                x: 120.0,
                y: 34.0,
                width: 200.0,
                height: 40.0,
            })
        );
        for shape in ["heart", "freeform", "unknown"] {
            assert_eq!(
                mask_shape_geometry(shape, 0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 1.0, 1.0),
                None
            );
        }
    }

    #[test]
    fn serializes_mask_shape_geometry_with_wire_names() {
        let geometry =
            mask_shape_geometry("ellipse", 0.0, 0.0, 1.0, 1.0, 1.0, 2.0, 3.0, 4.0, 5.0).unwrap();
        assert_eq!(
            serde_json::to_string(&geometry).unwrap(),
            r#"{"kind":"mask-shape","shape":"ellipse","x":2.0,"y":3.0,"width":4.0,"height":5.0}"#
        );
    }

    #[test]
    fn parses_and_serializes_two_stop_gradient_with_wire_field_names() {
        let recipe = parse_linear_gradient("linear-gradient(45deg, #aBc123, #00FF00)").unwrap();
        assert_eq!(
            recipe,
            TextureRecipe::LinearGradient {
                angle_degrees: 45.0,
                start_color: "#aBc123".into(),
                end_color: "#00FF00".into(),
            }
        );
        let serialized = serde_json::to_string(&recipe).unwrap();
        assert_eq!(
            serialized,
            r##"{"kind":"linear-gradient","angleDegrees":45.0,"startColor":"#aBc123","endColor":"#00FF00"}"##
        );
        assert_eq!(
            serde_json::from_str::<TextureRecipe>(&serialized).unwrap(),
            recipe
        );
    }

    #[test]
    fn accepts_typescript_angle_variants_and_case_insensitive_tokens() {
        for (css, angle) in [
            ("linear-gradient(0deg,#000000,#ffffff)", 0.0),
            ("linear-gradient(-12deg,#000000,#ffffff)", -12.0),
            ("linear-gradient(12.5deg,#000000,#ffffff)", 12.5),
            ("LINEAR-GRADIENT(12.5DEG,#000000,#ffffff)", 12.5),
        ] {
            let Some(TextureRecipe::LinearGradient { angle_degrees, .. }) =
                parse_linear_gradient(css)
            else {
                panic!("expected gradient for {css}");
            };
            assert_eq!(angle_degrees, angle);
        }
    }

    #[test]
    fn preserves_permitted_inner_whitespace_and_color_case() {
        assert!(parse_linear_gradient("linear-gradient( 1deg ,  #aBc123 , #00Ff00  )").is_some());
        assert!(parse_linear_gradient(" Linear-gradient(1deg,#000000,#ffffff)").is_none());
        assert!(parse_linear_gradient("linear-gradient(1deg,#000000,#ffffff) ").is_none());
    }

    #[test]
    fn rejects_unsupported_gradient_syntax() {
        for css in [
            "radial-gradient(45deg,#000000,#ffffff)",
            "linear-gradient(45deg,#000000,#888888,#ffffff)",
            "linear-gradient(45deg,rgba(0,0,0,1),#ffffff)",
            "linear-gradient(45deg,red,#ffffff)",
            "",
        ] {
            assert_eq!(
                parse_linear_gradient(css),
                None,
                "unexpectedly parsed {css}"
            );
        }
    }
}
