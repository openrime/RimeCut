//! CSS colors for animation's unpremultiplied, unclipped linear RGBA channels.
//!
//! Grammar: https://drafts.csswg.org/css-color-4/ . Matrices and transfer
//! constants follow its conversion algorithms and the installed Culori source
//! (node_modules/culori/src). D50_TO_RGB includes Bradford D50 -> D65 adaptation.
//! The final asymmetric sRGB transfer deliberately matches params/index.ts,
//! rather than replacing its negative branch with a sign-reflected power.
//!
//! Conversion formula provenance: Culori, Copyright (c) 2018 Dan Burzo (MIT).
//! OKHSL/OKHSV algorithms: Copyright (c) 2021 Björn Ottosson (MIT).
//! Permission is hereby granted, free of charge, to any person obtaining a copy
//! of this software and associated documentation files (the "Software"), to deal
//! in the Software without restriction, including without limitation the rights
//! to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//! copies of the Software, and to permit persons to whom the Software is
//! furnished to do so, subject to the following conditions:
//! The above copyright notice and this permission notice shall be included in
//! all copies or substantial portions of the Software.
//! THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//! IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//! FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//! AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//! LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//! OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
//! THE SOFTWARE.

use cssparser::{ParseError, Parser, ParserInput, Token};
// Persisted animation components must have identical bits in native and WASM
// documents. Platform libm implementations behind f64 methods may differ by ULPs.
trait DeterministicColorMath {
    fn color_powf(self, exponent: f64) -> f64;
    fn color_powi(self, exponent: i32) -> f64;
    fn color_sqrt(self) -> f64;
    fn color_cbrt(self) -> f64;
    fn color_sin(self) -> f64;
    fn color_cos(self) -> f64;
    fn color_atan2(self, other: f64) -> f64;
    fn color_exp(self) -> f64;
    fn color_ln(self) -> f64;
}

impl DeterministicColorMath for f64 {
    fn color_powf(self, exponent: f64) -> f64 {
        libm::pow(self, exponent)
    }
    fn color_powi(self, exponent: i32) -> f64 {
        if exponent == 3 {
            self * self * self
        } else {
            libm::pow(self, f64::from(exponent))
        }
    }
    fn color_sqrt(self) -> f64 {
        libm::sqrt(self)
    }
    fn color_cbrt(self) -> f64 {
        libm::cbrt(self)
    }
    fn color_sin(self) -> f64 {
        libm::sin(self)
    }
    fn color_cos(self) -> f64 {
        libm::cos(self)
    }
    fn color_atan2(self, other: f64) -> f64 {
        libm::atan2(self, other)
    }
    fn color_exp(self) -> f64 {
        libm::exp(self)
    }
    fn color_ln(self) -> f64 {
        libm::log(self)
    }
}

type ColorResult<'i, T> = Result<T, ParseError<'i, &'static str>>;

/// Parse a complete CSS color into raw, unpremultiplied linear RGBA (`f64`).
/// RGB remains out of gamut; only alpha is clamped. Missing alpha means one.
pub fn parse_animation_color(input: &str) -> Result<[f64; 4], String> {
    let mut source = ParserInput::new(input);
    let mut parser = Parser::new(&mut source);
    let rgba = parser
        .parse_entirely(|parser| {
            let rgba = parse_css_color(parser)?;
            trivia(parser)?;
            Ok(rgba)
        })
        .map_err(|error| format!("invalid animation color: {:?}", error.kind))?;
    let result = [
        animation_linear(rgba[0]),
        animation_linear(rgba[1]),
        animation_linear(rgba[2]),
        rgba[3].clamp(0.0, 1.0),
    ];
    if !rgba.into_iter().chain(result).all(f64::is_finite) {
        return Err("animation color contains a non-finite component".into());
    }
    Ok(result)
}

/// Clamp linear RGBA and format lowercase CSS hex, retaining nonopaque alpha
/// even when it rounds to `ff`.
pub fn format_animation_color(value: [f64; 4]) -> Result<String, String> {
    if !value.into_iter().all(f64::is_finite) {
        return Err("animation color contains a non-finite component".into());
    }
    let byte = |v: f64| (v * 255.0 + 0.5).floor() as u8;
    let r = byte(encode_srgb(value[0].clamp(0.0, 1.0)));
    let g = byte(encode_srgb(value[1].clamp(0.0, 1.0)));
    let b = byte(encode_srgb(value[2].clamp(0.0, 1.0)));
    let alpha = value[3].clamp(0.0, 1.0);
    Ok(if alpha < 1.0 {
        format!("#{r:02x}{g:02x}{b:02x}{:02x}", byte(alpha))
    } else {
        format!("#{r:02x}{g:02x}{b:02x}")
    })
}

fn animation_linear(value: f64) -> f64 {
    if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).color_powf(2.4)
    }
}

// Profile conversion uses the reflected CSS transfer, BEFORE the application's
// asymmetric final transfer. In particular srgb-linear cannot bypass this step.
fn decode_srgb(value: f64) -> f64 {
    if value.abs() <= 0.04045 {
        value / 12.92
    } else {
        value.signum() * ((value.abs() + 0.055) / 1.055).color_powf(2.4)
    }
}

fn encode_srgb(value: f64) -> f64 {
    if value.abs() <= 0.0031308 {
        value * 12.92
    } else {
        value.signum() * (1.055 * value.abs().color_powf(1.0 / 2.4) - 0.055)
    }
}

// CSS tokenizers recover EOF inside comments; color authoring rejects it.
fn trivia<'i>(parser: &mut Parser<'i, '_>) -> ColorResult<'i, ()> {
    loop {
        let state = parser.state();
        let start = parser.position();
        match parser.next_including_whitespace_and_comments() {
            Ok(Token::WhiteSpace(_)) => {}
            Ok(Token::Comment(_)) => {
                if !parser.slice_from(start).ends_with("*/") {
                    return Err(parser.new_custom_error("unclosed CSS comment"));
                }
            }
            _ => {
                parser.reset(&state);
                return Ok(());
            }
        }
    }
}

fn parse_css_color<'i>(parser: &mut Parser<'i, '_>) -> ColorResult<'i, [f64; 4]> {
    trivia(parser)?;
    let token = parser.next()?.clone();
    match token {
        Token::Hash(hex) | Token::IDHash(hex) => {
            parse_hex(&hex).ok_or_else(|| parser.new_custom_error("invalid color hex digits"))
        }
        Token::Ident(name) if name.eq_ignore_ascii_case("transparent") => Ok([0.0; 4]),
        Token::Ident(name) => {
            let (r, g, b) = cssparser::color::parse_named_color(&name)
                .map_err(|_| parser.new_custom_error("unknown named color"))?;
            Ok([
                f64::from(r) / 255.0,
                f64::from(g) / 255.0,
                f64::from(b) / 255.0,
                1.0,
            ])
        }
        Token::Function(name) => {
            // Culori's modern token parser recovers a missing terminal `)`;
            // its legacy comma parser does not.
            let start = parser.position();
            let result = parser.parse_nested_block(|nested| parse_function(nested, &name))?;
            let source = parser.slice_from(start);
            let legacy_name = name.eq_ignore_ascii_case("rgb")
                || name.eq_ignore_ascii_case("rgba")
                || name.eq_ignore_ascii_case("hsl")
                || name.eq_ignore_ascii_case("hsla");
            if legacy_name && source.contains(',') && !source.ends_with(')') {
                return Err(parser.new_custom_error("legacy color function is missing `)`"));
            }
            Ok(result)
        }
        _ => Err(parser.new_custom_error("expected a CSS color")),
    }
}

fn parse_hex(hex: &str) -> Option<[f64; 4]> {
    let bytes = hex.as_bytes();
    let nibble = |byte: u8| -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    };
    let mut rgba = [0.0, 0.0, 0.0, 1.0];
    match bytes.len() {
        3 | 4 => {
            for (channel, byte) in rgba.iter_mut().zip(bytes) {
                *channel = f64::from(nibble(*byte)? * 17) / 255.0;
            }
        }
        6 | 8 => {
            for (channel, pair) in rgba.iter_mut().zip(bytes.chunks_exact(2)) {
                *channel = f64::from(nibble(pair[0])? * 16 + nibble(pair[1])?) / 255.0;
            }
        }
        _ => return None,
    }
    Some(rgba)
}

#[derive(Clone, Copy, PartialEq)]
enum Component {
    Number(f64),
    Percent(f64),
    Hue(f64),
    None,
}

impl Component {
    fn scalar(self, percent_scale: f64) -> Option<f64> {
        match self {
            Self::Number(value) => Some(value),
            Self::Percent(value) => Some(value * percent_scale / 100.0),
            Self::None => Some(0.0),
            Self::Hue(_) => None,
        }
    }

    fn fraction(self, number_divisor: f64) -> Option<f64> {
        match self {
            Self::Number(value) => Some(value / number_divisor),
            Self::Percent(value) => Some(value / 100.0),
            Self::None => Some(0.0),
            Self::Hue(_) => None,
        }
    }

    fn hue(self) -> Option<f64> {
        match self {
            Self::Number(value) | Self::Hue(value) => Some(value.rem_euclid(360.0)),
            Self::None => Some(0.0),
            Self::Percent(_) => None,
        }
    }
}

fn scalar_component<'i>(
    parser: &mut Parser<'i, '_>,
    component: Component,
    percent_scale: f64,
) -> ColorResult<'i, f64> {
    component
        .scalar(percent_scale)
        .filter(|value| value.is_finite())
        .ok_or_else(|| parser.new_custom_error("invalid or overflowing color component units"))
}

fn fractional_component<'i>(
    parser: &mut Parser<'i, '_>,
    component: Component,
    number_divisor: f64,
) -> ColorResult<'i, f64> {
    component
        .fraction(number_divisor)
        .ok_or_else(|| parser.new_custom_error("invalid color component units"))
}

fn hue_component<'i>(parser: &mut Parser<'i, '_>, component: Component) -> ColorResult<'i, f64> {
    component
        .hue()
        .ok_or_else(|| parser.new_custom_error("invalid color component units"))
}

fn component<'i>(parser: &mut Parser<'i, '_>, require_gap: bool) -> ColorResult<'i, Component> {
    let mut separated = false;
    loop {
        let start = parser.position();
        let token = parser.next_including_whitespace_and_comments()?.clone();
        if matches!(token, Token::Comment(_)) && !parser.slice_from(start).ends_with("*/") {
            return Err(parser.new_custom_error("unclosed CSS comment"));
        }
        if matches!(token, Token::WhiteSpace(_) | Token::Comment(_)) {
            separated = true;
            continue;
        }
        if require_gap && !separated {
            return Err(parser.new_custom_error("expected space between color components"));
        }
        if let Token::Ident(name) = &token {
            if name.eq_ignore_ascii_case("none") {
                return Ok(Component::None);
            }
        }
        let lexeme = parser.slice_from(start);
        // Never widen cssparser's f32 fields; retain the f64 source lexeme.
        let number = match token {
            Token::Number { .. } => lexeme,
            Token::Percentage { .. } => &lexeme[..lexeme.len() - 1],
            Token::Dimension { .. } => &lexeme[..number_prefix_len(lexeme)],
            _ => return Err(parser.new_custom_error("expected numeric color component")),
        };
        let value = number
            .parse::<f64>()
            .map_err(|_| parser.new_custom_error("invalid color number"))?;
        if !value.is_finite() {
            return Err(parser.new_custom_error("non-finite color number"));
        }
        return match token {
            Token::Number { .. } => Ok(Component::Number(value)),
            Token::Percentage { .. } => Ok(Component::Percent(value)),
            Token::Dimension { unit, .. } => {
                let degrees = if unit.eq_ignore_ascii_case("deg") {
                    value.rem_euclid(360.0)
                } else if unit.eq_ignore_ascii_case("grad") {
                    value.rem_euclid(400.0) * 0.9
                } else if unit.eq_ignore_ascii_case("rad") {
                    value.rem_euclid(std::f64::consts::TAU) * 180.0 / std::f64::consts::PI
                } else if unit.eq_ignore_ascii_case("turn") {
                    value.rem_euclid(1.0) * 360.0
                } else {
                    return Err(parser.new_custom_error("unsupported color dimension"));
                };
                Ok(Component::Hue(degrees))
            }
            _ => unreachable!(),
        };
    }
}

// The token kind validates CSS number syntax; this only locates the original
// numeric prefix of a dimension (whose unit may contain CSS escapes).
fn number_prefix_len(input: &str) -> usize {
    let bytes = input.as_bytes();
    let mut i = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
        i += 1;
    }
    if bytes.get(i) == Some(&b'.') {
        i += 1;
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        let mut end = i + 1;
        if matches!(bytes.get(end), Some(b'+' | b'-')) {
            end += 1;
        }
        let digits = end;
        while bytes.get(end).is_some_and(u8::is_ascii_digit) {
            end += 1;
        }
        if end > digits {
            i = end;
        }
    }
    i
}

#[derive(Clone, Copy, PartialEq)]
enum Space {
    Rgb,
    Hsl,
    Hwb,
    Lab,
    Lch,
    Oklab,
    Oklch,
    Linear,
    P3,
    A98,
    Prophoto,
    Rec2020,
    Xyz50,
    Xyz65,
    Custom(CustomSpace),
}

#[derive(Clone, Copy, PartialEq)]
enum CustomSpace {
    Cubehelix,
    Dlab,
    Dlch,
    Hsi,
    Hsv,
    Itp,
    Jab,
    Jch,
    Lab65,
    Lch65,
    Lchuv,
    Luv,
    Okhsl,
    Okhsv,
    Xyb,
    Yiq,
}

fn custom_space(name: &str) -> Option<CustomSpace> {
    let names = [
        ("--cubehelix", CustomSpace::Cubehelix),
        ("--din99o-lab", CustomSpace::Dlab),
        ("--din99o-lch", CustomSpace::Dlch),
        ("--hsi", CustomSpace::Hsi),
        ("--hsv", CustomSpace::Hsv),
        ("--ictcp", CustomSpace::Itp),
        ("--jzazbz", CustomSpace::Jab),
        ("--jzczhz", CustomSpace::Jch),
        ("--lab-d65", CustomSpace::Lab65),
        ("--lch-d65", CustomSpace::Lch65),
        ("--lchuv", CustomSpace::Lchuv),
        ("--luv", CustomSpace::Luv),
        ("--okhsl", CustomSpace::Okhsl),
        ("--okhsv", CustomSpace::Okhsv),
        ("--xyb", CustomSpace::Xyb),
        ("--yiq", CustomSpace::Yiq),
    ];
    names
        .iter()
        .find(|(known, _)| *known == name)
        .map(|(_, space)| *space)
}

fn parse_function<'i>(parser: &mut Parser<'i, '_>, name: &str) -> ColorResult<'i, [f64; 4]> {
    let profile = name.eq_ignore_ascii_case("color");
    let space = if profile {
        let name = parser.expect_ident_cloned()?;
        if name.eq_ignore_ascii_case("srgb") {
            Space::Rgb
        } else if name.eq_ignore_ascii_case("srgb-linear") {
            Space::Linear
        } else if name.eq_ignore_ascii_case("display-p3") {
            Space::P3
        } else if name.eq_ignore_ascii_case("a98-rgb") {
            Space::A98
        } else if name.eq_ignore_ascii_case("prophoto-rgb") {
            Space::Prophoto
        } else if name.eq_ignore_ascii_case("rec2020") {
            Space::Rec2020
        } else if name.eq_ignore_ascii_case("xyz-d50") {
            Space::Xyz50
        } else if name.eq_ignore_ascii_case("xyz") || name.eq_ignore_ascii_case("xyz-d65") {
            Space::Xyz65
        } else if let Some(custom) = custom_space(&name) {
            Space::Custom(custom)
        } else {
            return Err(parser.new_custom_error("unsupported CSS color profile"));
        }
    } else if name.eq_ignore_ascii_case("rgb") || name.eq_ignore_ascii_case("rgba") {
        Space::Rgb
    } else if name.eq_ignore_ascii_case("hsl") || name.eq_ignore_ascii_case("hsla") {
        Space::Hsl
    } else if name.eq_ignore_ascii_case("hwb") {
        Space::Hwb
    } else if name.eq_ignore_ascii_case("lab") {
        Space::Lab
    } else if name.eq_ignore_ascii_case("lch") {
        Space::Lch
    } else if name.eq_ignore_ascii_case("oklab") {
        Space::Oklab
    } else if name.eq_ignore_ascii_case("oklch") {
        Space::Oklch
    } else {
        return Err(parser.new_custom_error("unsupported CSS color function"));
    };

    let first = component(parser, false)?;
    let legacy = !profile
        && matches!(space, Space::Rgb | Space::Hsl)
        && parser.try_parse(|p| p.expect_comma()).is_ok();
    let second = component(parser, false)?;
    if legacy {
        parser.expect_comma()?;
    }
    let third = component(parser, false)?;
    if legacy {
        let valid = if space == Space::Rgb {
            matches!(
                (first, second, third),
                (
                    Component::Number(_),
                    Component::Number(_),
                    Component::Number(_)
                ) | (
                    Component::Percent(_),
                    Component::Percent(_),
                    Component::Percent(_)
                )
            )
        } else {
            first != Component::None
                && first.hue().is_some()
                && matches!(
                    (second, third),
                    (Component::Percent(_), Component::Percent(_))
                )
        };
        if !valid {
            return Err(parser.new_custom_error("invalid legacy color components"));
        }
    }
    trivia(parser)?;
    let alpha = if parser.is_exhausted() {
        1.0
    } else {
        if legacy {
            parser.expect_comma()?;
        } else {
            parser.expect_delim('/')?;
        }
        let alpha = component(parser, false)?;
        if alpha == Component::None {
            if legacy {
                return Err(parser.new_custom_error("none is not a legacy alpha"));
            }
            1.0
        } else {
            alpha
                .scalar(1.0)
                .ok_or_else(|| parser.new_custom_error("invalid alpha"))?
                .clamp(0.0, 1.0)
        }
    };
    trivia(parser)?;
    parser.expect_exhausted()?;
    let rgb = match space {
        Space::Rgb => {
            let divisor = if profile { 1.0 } else { 255.0 };
            [
                fractional_component(parser, first, divisor)?,
                fractional_component(parser, second, divisor)?,
                fractional_component(parser, third, divisor)?,
            ]
        }
        Space::Hsl => {
            let s = fractional_component(parser, second, 100.0)?;
            let l = fractional_component(parser, third, 100.0)?;
            hsl_rgb(
                hue_component(parser, first)?,
                if legacy { s.clamp(0.0, 1.0) } else { s },
                if legacy { l.clamp(0.0, 1.0) } else { l },
            )
        }
        Space::Hwb => {
            let mut w = fractional_component(parser, second, 100.0)?;
            let mut b = fractional_component(parser, third, 100.0)?;
            if !(w + b).is_finite() {
                return Err(parser.new_custom_error("overflowing HWB normalization"));
            }
            if w + b > 1.0 {
                let sum = w + b;
                w /= sum;
                b /= sum;
            }
            hsv_rgb(
                hue_component(parser, first)?,
                if b == 1.0 { 1.0 } else { 1.0 - w / (1.0 - b) },
                1.0 - b,
            )
        }
        Space::Lab | Space::Lch | Space::Oklab | Space::Oklch => {
            let ok = matches!(space, Space::Oklab | Space::Oklch);
            let l = scalar_component(parser, first, if ok { 1.0 } else { 100.0 })?
                .clamp(0.0, if ok { 1.0 } else { 100.0 });
            let (a, b) = if matches!(space, Space::Lch | Space::Oklch) {
                let c = scalar_component(parser, second, if ok { 0.4 } else { 150.0 })?.max(0.0);
                let angle = hue_component(parser, third)? / 180.0 * std::f64::consts::PI;
                (c * angle.color_cos(), c * angle.color_sin())
            } else {
                (
                    scalar_component(parser, second, if ok { 0.4 } else { 125.0 })?,
                    scalar_component(parser, third, if ok { 0.4 } else { 125.0 })?,
                )
            };
            if ok {
                oklab_linear(l, a, b).map(encode_srgb)
            } else {
                matrix(D50_TO_RGB, lab_xyz(l, a, b)).map(encode_srgb)
            }
        }
        Space::Custom(custom) => custom_rgb(parser, custom, [first, second, third])?,
        _ => profile_rgb(
            space,
            [
                scalar_component(parser, first, 1.0)?,
                scalar_component(parser, second, 1.0)?,
                scalar_component(parser, third, 1.0)?,
            ],
        ),
    };
    // Culori's Luv conversion returns an alpha-less XYZ black when L is zero.
    let alpha = if matches!(space, Space::Custom(CustomSpace::Luv | CustomSpace::Lchuv))
        && scalar_component(parser, first, 1.0)? == 0.0
    {
        1.0
    } else {
        alpha
    };
    Ok([rgb[0], rgb[1], rgb[2], alpha])
}

fn hsl_rgb(h: f64, s: f64, l: f64) -> [f64; 3] {
    let m1 = l + s * if l < 0.5 { l } else { 1.0 - l };
    let m2 = m1 - (m1 - l) * 2.0 * ((h / 60.0) % 2.0 - 1.0).abs();
    let m0 = 2.0 * l - m1;
    match (h / 60.0).floor() as u8 {
        0 => [m1, m2, m0],
        1 => [m2, m1, m0],
        2 => [m0, m1, m2],
        3 => [m0, m2, m1],
        4 => [m2, m0, m1],
        _ => [m1, m0, m2],
    }
}

// Installed Culori custom profile conversions; coordinates are raw numbers or
// percentages / 100, independent of the UI channel ranges in mode definitions.
fn custom_rgb<'i>(
    parser: &mut Parser<'i, '_>,
    space: CustomSpace,
    components: [Component; 3],
) -> ColorResult<'i, [f64; 3]> {
    // color() profiles never accept angle dimensions, even for hue channels.
    let [x, y, z] = [
        fractional_component(parser, components[0], 1.0)?,
        fractional_component(parser, components[1], 1.0)?,
        fractional_component(parser, components[2], 1.0)?,
    ];
    let polar = |c: f64, h: f64| {
        let h = h / 180.0 * std::f64::consts::PI;
        (c * h.color_cos(), c * h.color_sin())
    };
    let rgb = match space {
        CustomSpace::Hsv => hsv_rgb(x, y, z),
        CustomSpace::Hsi => hsi_rgb(x, y, z),
        CustomSpace::Yiq => [
            x + 0.95608445 * y + 0.6208885 * z,
            x - 0.27137664 * y - 0.6486059 * z,
            x - 1.10561724 * y + 1.70250126 * z,
        ],
        CustomSpace::Cubehelix => {
            let h = (if components[0] == Component::None {
                0.0
            } else {
                x + 120.0
            }) * (std::f64::consts::PI / 180.0);
            let amp = y * z * (1.0 - z);
            let c = h.color_cos();
            let s = h.color_sin();
            [
                z + amp * (-0.14861 * c + 1.78277 * s),
                z + amp * (-0.29227 * c - 0.90649 * s),
                z + amp * (1.97294 * c),
            ]
        }
        CustomSpace::Lab65 => matrix(D65_TO_RGB, lab65_xyz(x, y, z)).map(encode_srgb),
        CustomSpace::Lch65 => {
            let (a, b) = polar(y, z);
            matrix(D65_TO_RGB, lab65_xyz(x, a, b)).map(encode_srgb)
        }
        CustomSpace::Luv | CustomSpace::Lchuv => {
            let (u, v) = if space == CustomSpace::Lchuv {
                polar(y, z)
            } else {
                (y, z)
            };
            matrix(D50_TO_RGB, luv_xyz(x, u, v)).map(encode_srgb)
        }
        CustomSpace::Dlab | CustomSpace::Dlch => {
            let (c, h) = if space == CustomSpace::Dlch {
                (y, z)
            } else {
                (
                    (y * y + z * z).color_sqrt(),
                    (z.color_atan2(y) * 180.0 / std::f64::consts::PI).rem_euclid(360.0),
                )
            };
            let theta = 26.0 / 180.0 * std::f64::consts::PI;
            let factor = 100.0 / (139.0_f64 / 100.0).color_ln();
            let l = ((x / factor).color_exp() - 1.0) / 0.0039;
            let g = ((0.0435 * c).color_exp() - 1.0) / 0.075;
            let e = g * (h / 180.0 * std::f64::consts::PI - theta).color_cos();
            let f = g * (h / 180.0 * std::f64::consts::PI - theta).color_sin();
            matrix(
                D65_TO_RGB,
                lab65_xyz(
                    l,
                    e * theta.color_cos() - (f / 0.83) * theta.color_sin(),
                    e * theta.color_sin() + (f / 0.83) * theta.color_cos(),
                ),
            )
            .map(encode_srgb)
        }
        CustomSpace::Xyb => {
            let bias = 0.0037930732552754493_f64;
            let bc = bias.color_cbrt();
            let transfer = |v: f64| (v + bc).color_powi(3) - bias;
            let l = transfer(x + y);
            let m = transfer(y - x);
            let s = transfer(z + y);
            [
                11.031566904639861 * l - 9.866943908131562 * m - 0.16462299650829934 * s,
                -3.2541473810744237 * l + 4.418770377582723 * m - 0.16462299650829934 * s,
                -3.6588512867136815 * l + 2.7129230459360922 * m + 1.9459282407775895 * s,
            ]
            .map(encode_srgb)
        }
        CustomSpace::Itp => matrix(D65_TO_RGB, itp_xyz(x, y, z)).map(encode_srgb),
        CustomSpace::Jab => matrix(D65_TO_RGB, jab_xyz(x, y, z)).map(encode_srgb),
        CustomSpace::Jch => {
            let (a, b) = polar(y, z);
            matrix(D65_TO_RGB, jab_xyz(x, a, b)).map(encode_srgb)
        }
        CustomSpace::Okhsl | CustomSpace::Okhsv => {
            let [l, a, b] = ok_hsx_lab(space == CustomSpace::Okhsv, x, y, z);
            oklab_linear(l, a, b).map(encode_srgb)
        }
    };
    Ok(rgb)
}

fn hsv_rgb(h: f64, s: f64, v: f64) -> [f64; 3] {
    let h = h.rem_euclid(360.0) / 60.0;
    let f = ((h % 2.0) - 1.0).abs();
    let low = v * (1.0 - s);
    let mid = v * (1.0 - s * f);
    match h.floor() as u8 {
        0 => [v, mid, low],
        1 => [mid, v, low],
        2 => [low, v, mid],
        3 => [low, mid, v],
        4 => [mid, low, v],
        _ => [v, low, mid],
    }
}

fn hsi_rgb(h: f64, s: f64, i: f64) -> [f64; 3] {
    let h = h.rem_euclid(360.0) / 60.0;
    let f = ((h % 2.0) - 1.0).abs();
    let high = i * (1.0 + s * (3.0 / (2.0 - f) - 1.0));
    let mid = i * (1.0 + s * (3.0 * (1.0 - f) / (2.0 - f) - 1.0));
    let low = i * (1.0 - s);
    match h.floor() as u8 {
        0 => [high, mid, low],
        1 => [mid, high, low],
        2 => [low, high, mid],
        3 => [low, mid, high],
        4 => [mid, low, high],
        _ => [high, low, mid],
    }
}

fn lab65_xyz(l: f64, a: f64, b: f64) -> [f64; 3] {
    let f = |v: f64| {
        if v.color_powi(3) > 216.0 / 24389.0 {
            v.color_powi(3)
        } else {
            (116.0 * v - 16.0) / (24389.0 / 27.0)
        }
    };
    let y = (l + 16.0) / 116.0;
    [
        f(y + a / 500.0) * (0.3127 / 0.329),
        f(y),
        f(y - b / 200.0) * ((1.0 - 0.3127 - 0.329) / 0.329),
    ]
}

fn luv_xyz(l: f64, u: f64, v: f64) -> [f64; 3] {
    if l == 0.0 {
        return [0.0; 3];
    }
    let dx = 0.3457 / 0.3585;
    let dz = (1.0 - 0.3457 - 0.3585) / 0.3585;
    let un = 4.0 * dx / (dx + 15.0 + 3.0 * dz);
    let vn = 9.0 / (dx + 15.0 + 3.0 * dz);
    let up = u / (13.0 * l) + un;
    let vp = v / (13.0 * l) + vn;
    let y = if l <= 8.0 {
        l / (24389.0 / 27.0)
    } else {
        ((l + 16.0) / 116.0).color_powi(3)
    };
    [
        (y * (9.0 * up)) / (4.0 * vp),
        y,
        (y * (12.0 - 3.0 * up - 20.0 * vp)) / (4.0 * vp),
    ]
}

fn jab_xyz(j: f64, a: f64, b: f64) -> [f64; 3] {
    let dec = |v: f64| {
        if v < 0.0 {
            0.0
        } else {
            let vp = v.color_powf(1.0 / 134.03437499999998);
            10000.0
                * ((0.8359375 - vp) / (18.6875 * vp - 18.8515625)).color_powf(1.0 / 0.1593017578125)
        }
    };
    let d0 = 1.6295499532821566e-11;
    let i = (j + d0) / (0.44 + 0.56 * (j + d0));
    let l = dec(i + 0.13860504 * a + 0.058047316 * b);
    let m = dec(i - 0.13860504 * a - 0.058047316 * b);
    let s = dec(i - 0.096019242 * a - 0.8118919 * b);
    [
        (1.661373024652174 * l - 0.914523081304348 * m + 0.23136208173913045 * s) / 203.0,
        (-0.3250758611844533 * l + 1.571847026732543 * m - 0.21825383453227928 * s) / 203.0,
        (-0.090982811 * l - 0.31272829 * m + 1.5227666 * s) / 203.0,
    ]
}

fn itp_xyz(i: f64, t: f64, p: f64) -> [f64; 3] {
    let pq = |v: f64| {
        if v < 0.0 {
            0.0
        } else {
            let c = v.color_powf(1.0 / 78.84375);
            10000.0
                * ((c - 0.8359375).max(0.0) / (18.8515625 - 18.6875 * c))
                    .color_powf(1.0 / 0.1593017578125)
        }
    };
    let l = pq(i + 0.008609037037932761 * t + 0.11102962500302593 * p);
    let m = pq(i - 0.00860903703793275 * t - 0.11102962500302599 * p);
    let s = pq(i + 0.5600313357106791 * t - 0.32062717498731885 * p);
    [
        (2.0701522183894219 * l - 1.3263473389671556 * m + 0.2066510476294051 * s) / 203.0,
        (0.3647385209748074 * l + 0.680566024947227 * m - 0.0453045459220346 * s) / 203.0,
        (-0.049747207535812 * l - 0.0492609666966138 * m + 1.1880659249923042 * s) / 203.0,
    ]
    .map(|v| v.max(0.0))
}

// Ottosson's OKHSL/OKHSV gamut geometry, adapted from Culori okhsl/helpers.js
// and the two inverse converters. Copyright (c) 2021 Björn Ottosson (MIT;
// permission and warranty terms at the top of this module).
fn ok_toe_inv(x: f64) -> f64 {
    (x * x + 0.206 * x) / ((1.206 / 1.03) * (x + 0.03))
}

fn ok_max_saturation(a: f64, b: f64) -> f64 {
    let (k, w) = if -1.88170328 * a - 0.80936493 * b > 1.0 {
        (
            [1.19086277, 1.76576728, 0.59662641, 0.75515197, 0.56771245],
            [4.0767416621, -3.3077115913, 0.2309699292],
        )
    } else if 1.81444104 * a - 1.19445276 * b > 1.0 {
        (
            [0.73956515, -0.45954404, 0.08285427, 0.1254107, 0.14503204],
            [-1.2684380046, 2.6097574011, -0.3413193965],
        )
    } else {
        (
            [1.35733652, -0.00915799, -1.1513021, -0.50559606, 0.00692167],
            [-0.0041960863, -0.7034186147, 1.707614701],
        )
    };
    let s = k[0] + k[1] * a + k[2] * b + k[3] * a * a + k[4] * a * b;
    let kl = 0.3963377774 * a + 0.2158037573 * b;
    let km = -0.1055613458 * a - 0.0638541728 * b;
    let ks = -0.0894841775 * a - 1.291485548 * b;
    let l = 1.0 + s * kl;
    let m = 1.0 + s * km;
    let ss = 1.0 + s * ks;
    let f = w[0] * l * l * l + w[1] * m * m * m + w[2] * ss * ss * ss;
    let f1 = w[0] * (3.0 * kl * l * l) + w[1] * (3.0 * km * m * m) + w[2] * (3.0 * ks * ss * ss);
    let f2 = w[0] * (6.0 * kl * kl * l) + w[1] * (6.0 * km * km * m) + w[2] * (6.0 * ks * ks * ss);
    s - (f * f1) / (f1 * f1 - 0.5 * f * f2)
}

fn ok_cusp(a: f64, b: f64) -> [f64; 2] {
    let s = ok_max_saturation(a, b);
    let rgb = oklab_linear(1.0, s * a, s * b);
    let l = (1.0 / rgb[0].max(rgb[1]).max(rgb[2])).color_cbrt();
    [l, l * s]
}

fn ok_cs(l: f64, a: f64, b: f64) -> [f64; 3] {
    let [lc, cc] = ok_cusp(a, b);
    // Here the gamut line has L0=L1=L and C1=1; use the same triangular
    // intersection and single Halley correction as the source algorithm.
    let cmax = if -(lc - l) <= 0.0 {
        cc * l / lc
    } else {
        let mut t = cc * (l - 1.0) / (lc - 1.0);
        let kl = 0.3963377774 * a + 0.2158037573 * b;
        let km = -0.1055613458 * a - 0.0638541728 * b;
        let ks = -0.0894841775 * a - 1.291485548 * b;
        let ll = l + t * kl;
        let mm = l + t * km;
        let ss = l + t * ks;
        let cube = [ll * ll * ll, mm * mm * mm, ss * ss * ss];
        let d1 = [3.0 * kl * ll * ll, 3.0 * km * mm * mm, 3.0 * ks * ss * ss];
        let d2 = [6.0 * kl * kl * ll, 6.0 * km * km * mm, 6.0 * ks * ks * ss];
        let weights = [
            [4.0767416621, -3.3077115913, 0.2309699292],
            [-1.2684380046, 2.6097574011, -0.3413193965],
            [-0.0041960863, -0.7034186147, 1.707614701],
        ];
        let corrections = weights.map(|row| {
            let dot = |v: [f64; 3]| row[0] * v[0] + row[1] * v[1] + row[2] * v[2];
            let f = dot(cube) - 1.0;
            let f1 = dot(d1);
            let f2 = dot(d2);
            let u = f1 / (f1 * f1 - 0.5 * f * f2);
            if u >= 0.0 {
                -f * u
            } else {
                1e6
            }
        });
        t += corrections[0].min(corrections[1].min(corrections[2]));
        t
    };
    let smax = cc / lc;
    let tmax = cc / (1.0 - lc);
    let smid = 0.11516993
        + 1.0
            / (7.4477897
                + 4.1590124 * b
                + a * (-2.19557347
                    + 1.75198401 * b
                    + a * (-2.13704948 - 10.02301043 * b
                        + a * (-4.24894561 + 5.38770819 * b + 4.69891013 * a))));
    let tmid = 0.11239642
        + 1.0
            / (1.6132032 - 0.68124379 * b
                + a * (0.40370612
                    + 0.90148123 * b
                    + a * (-0.27087943
                        + 0.6122399 * b
                        + a * (0.00299215 - 0.45399568 * b - 0.14661872 * a))));
    let k = cmax / (l * smax).min((1.0 - l) * tmax);
    let ca = l * smid;
    let cb = (1.0 - l) * tmid;
    let cmid = 0.9
        * k
        * (1.0 / (1.0 / (ca * ca * ca * ca) + 1.0 / (cb * cb * cb * cb)))
            .color_sqrt()
            .color_sqrt();
    let ca = l * 0.4;
    let cb = (1.0 - l) * 0.8;
    [
        (1.0 / (1.0 / (ca * ca) + 1.0 / (cb * cb))).color_sqrt(),
        cmid,
        cmax,
    ]
}

fn ok_hsx_lab(hsv: bool, h: f64, s: f64, v: f64) -> [f64; 3] {
    let a = (h / 180.0 * std::f64::consts::PI).color_cos();
    let b = (h / 180.0 * std::f64::consts::PI).color_sin();
    if hsv {
        let [lc, cc] = ok_cusp(a, b);
        let smax = cc / lc;
        let t = cc / (1.0 - lc);
        let s0 = 0.5;
        let k = 1.0 - s0 / smax;
        let lv = 1.0 - (s * s0) / (s0 + t - t * k * s);
        let cv = (s * t * s0) / (s0 + t - t * k * s);
        let lvt = ok_toe_inv(lv);
        let cvt = cv * lvt / lv;
        let rgb = oklab_linear(lvt, a * cvt, b * cvt);
        let scale = (1.0 / rgb[0].max(rgb[1]).max(rgb[2]).max(0.0)).color_cbrt();
        let l = ok_toe_inv(v * lv);
        let c = cv * l / lv;
        [l * scale, c * a * scale, c * b * scale]
    } else {
        let l = ok_toe_inv(v);
        if s == 0.0 || v == 1.0 {
            return [l, 0.0, 0.0];
        }
        let [c0, cmid, cmax] = ok_cs(l, a, b);
        let (t, k0, k1, k2) = if s < 0.8 {
            let k1 = 0.8 * c0;
            (1.25 * s, 0.0, k1, 1.0 - k1 / cmid)
        } else {
            let k1 = (0.2 * cmid * cmid * 1.25 * 1.25) / c0;
            (5.0 * (s - 0.8), cmid, k1, 1.0 - k1 / (cmax - cmid))
        };
        let c = k0 + (t * k1) / (1.0 - k2 * t);
        [l, c * a, c * b]
    }
}

fn lab_xyz(l: f64, a: f64, b: f64) -> [f64; 3] {
    let f = |v: f64| {
        let cube = v.color_powi(3);
        if cube > 216.0 / 24389.0 {
            cube
        } else {
            (116.0 * v - 16.0) / (24389.0 / 27.0)
        }
    };
    let y = (l + 16.0) / 116.0;
    [
        f(y + a / 500.0) * (0.3457 / 0.3585),
        f(y),
        f(y - b / 200.0) * ((1.0 - 0.3457 - 0.3585) / 0.3585),
    ]
}

fn oklab_linear(l: f64, a: f64, b: f64) -> [f64; 3] {
    let lms = [
        (l + 0.3963377773761749 * a + 0.2158037573099136 * b).color_powi(3),
        (l - 0.1055613458156586 * a - 0.0638541728258133 * b).color_powi(3),
        (l - 0.0894841775298119 * a - 1.2914855480194092 * b).color_powi(3),
    ];
    matrix(
        [
            [4.0767416360759574, -3.3077115392580616, 0.2309699031821044],
            [-1.2684379732850317, 2.6097573492876887, -0.3413193760026573],
            [-0.0041960761386756, -0.7034186179359362, 1.7076146940746117],
        ],
        lms,
    )
}

type Matrix = [[f64; 3]; 3];

fn matrix(matrix: Matrix, value: [f64; 3]) -> [f64; 3] {
    matrix.map(|row| row[0] * value[0] + row[1] * value[1] + row[2] * value[2])
}

const D65_TO_RGB: Matrix = [
    [3.2409699419045226, -1.5373831775700939, -0.4986107602930034],
    [-0.9692436362808796, 1.8759675015077204, 0.0415550574071756],
    [0.0556300796969936, -0.2039769588889765, 1.0569715142428784],
];
const D50_TO_RGB: Matrix = [
    [3.1341359569958707, -1.6173863321612538, -0.4906619460083532],
    [-0.978795502912089, 1.916254567259524, 0.03344273116131949],
    [0.07195537988411677, -0.2289768264158322, 1.405386058324125],
];

fn profile_rgb(space: Space, value: [f64; 3]) -> [f64; 3] {
    let (xyz, d50) = match space {
        Space::Linear => return value.map(encode_srgb),
        Space::Xyz50 => (value, true),
        Space::Xyz65 => (value, false),
        Space::P3 => (
            matrix(
                [
                    [0.486570948648216, 0.265667693169093, 0.1982172852343625],
                    [0.2289745640697487, 0.6917385218365062, 0.079286914093745],
                    [0.0, 0.0451133818589026, 1.043944368900976],
                ],
                value.map(decode_srgb),
            ),
            false,
        ),
        Space::A98 => (
            matrix(
                [
                    [0.5766690429101305, 0.1855582379065463, 0.1882286462349947],
                    [0.297344975250536, 0.6273635662554661, 0.0752914584939979],
                    [0.0270313613864123, 0.0706888525358272, 0.9913375368376386],
                ],
                value.map(|v| v.signum() * v.abs().color_powf(563.0 / 256.0)),
            ),
            false,
        ),
        Space::Prophoto => (
            matrix(
                [
                    [0.7977666449006423, 0.1351812974005331, 0.0313477341283922],
                    [0.2880748288194013, 0.7118352342418731, 0.0000899369387256],
                    [0.0, 0.0, 0.8251046025104602],
                ],
                value.map(|v| {
                    if v.abs() >= 16.0 / 512.0 {
                        v.signum() * v.abs().color_powf(1.8)
                    } else {
                        v / 16.0
                    }
                }),
            ),
            true,
        ),
        Space::Rec2020 => (
            matrix(
                [
                    [0.6369580483012911, 0.1446169035862083, 0.1688809751641721],
                    [0.262700212011267, 0.6779980715188708, 0.059301716469862],
                    [0.0, 0.0280726930490874, 1.0609850577107909],
                ],
                value.map(|v| {
                    if v.abs() < 0.018053968510807 * 4.5 {
                        v / 4.5
                    } else {
                        v.signum()
                            * ((v.abs() + 1.09929682680944 - 1.0) / 1.09929682680944)
                                .color_powf(1.0 / 0.45)
                    }
                }),
            ),
            false,
        ),
        _ => unreachable!("profile space is selected by parse_function"),
    };
    matrix(if d50 { D50_TO_RGB } else { D65_TO_RGB }, xyz).map(encode_srgb)
}

#[cfg(test)]
mod tests {
    use super::{format_animation_color, parse_animation_color};

    fn close(input: &str, expected: [f64; 4], tolerance: f64) {
        let actual = parse_animation_color(input).unwrap();
        for (actual, expected) in actual.into_iter().zip(expected) {
            assert!(
                (actual - expected).abs() <= tolerance,
                "{input}: {actual} != {expected}"
            );
        }
    }

    #[test]
    fn fixed_hex_and_named_oracles() {
        close(
            "#80808080",
            [
                0.21586050011389926,
                0.21586050011389926,
                0.21586050011389926,
                128.0 / 255.0,
            ],
            1e-12,
        );
        close(
            "#808080",
            [
                0.21586050011389926,
                0.21586050011389926,
                0.21586050011389926,
                1.0,
            ],
            1e-12,
        );
        close("#f008", [1.0, 0.0, 0.0, 136.0 / 255.0], 1e-12);
        close("#F00", [1.0, 0.0, 0.0, 1.0], 1e-12);
        close("red", [1.0, 0.0, 0.0, 1.0], 1e-12);
        close("transparent", [0.0; 4], 0.0);
        close(
            "rebeccapurple",
            [
                0.13286832155381798,
                0.033104766570885055,
                0.31854677812509186,
                1.0,
            ],
            1e-12,
        );
    }

    #[test]
    fn modern_legacy_missing_and_source_precision() {
        close("rgb(100% 0% 0% / 50%)", [1.0, 0.0, 0.0, 0.5], 1e-12);
        close("rgba(255, 0, 0, .25)", [1.0, 0.0, 0.0, 0.25], 1e-12);
        close("rgb(none 0 0 / none)", [0.0, 0.0, 0.0, 1.0], 0.0);
        close(
            "rgb(0 0 0 / .9999999999999999)",
            [0.0, 0.0, 0.0, 0.9999999999999999],
            0.0,
        );
        close("rgb(0 0 0 / 1e40)", [0.0, 0.0, 0.0, 1.0], 0.0);
        close("rgb(0 0 0 / 1e-100)", [0.0, 0.0, 0.0, 1e-100], 0.0);
        close(
            "rgb(1e0 /* channel */ 0 0)",
            [1.0 / 255.0 / 12.92, 0.0, 0.0, 1.0],
            1e-15,
        );
        close("r\\65 d", [1.0, 0.0, 0.0, 1.0], 1e-12);
        close(
            "/* leading */ RED /* trailing */",
            [1.0, 0.0, 0.0, 1.0],
            1e-12,
        );
    }

    #[test]
    fn hue_units_hwb_and_neutral_lab() {
        for input in [
            "hsl(-240deg 100% 50%)",
            "hsl(.3333333333333333turn 100% 50%)",
            "hsla(120,100%,50%,1)",
            "hsl(133.33333333333333grad 100% 50%)",
            "hsl(2.0943951023931953rad 100% 50%)",
            "hwb(120 0% 0%)",
        ] {
            close(input, [0.0, 1.0, 0.0, 1.0], 1e-12);
        }
        close(
            "hwb(0 50% 50%)",
            [
                0.21404114048223255,
                0.21404114048223255,
                0.21404114048223255,
                1.0,
            ],
            1e-12,
        );
        // Captured from current Culori: D50-to-sRGB matrices do not map its
        // chromaticity-derived white point to bit-exact [1, 1, 1].
        let d50_white = [
            0.9999999905840784,
            1.000000047094417,
            0.9999999403295383,
            1.0,
        ];
        close("lab(100% 0 0)", d50_white, 1e-12);
        close(
            "lab(50% 0 0)",
            [
                0.18418651677815834,
                0.18418652718660078,
                0.18418650752194962,
                1.0,
            ],
            1e-12,
        );
        close("lch(100% 0 none)", d50_white, 1e-12);
        close("oklab(.5 0 0)", [0.125, 0.125, 0.125, 1.0], 1e-12);
        close("oklch(50% 0 90deg)", [0.125, 0.125, 0.125, 1.0], 1e-12);
        // Published Oklab coordinates of sRGB red (Ottosson's reference).
        close(
            "oklab(.6279553606145516 .22486306106597398 .1258462985307351)",
            [1.0, 0.0, 0.0, 1.0],
            1e-6,
        );
    }

    #[test]
    fn standard_profiles_and_unclamped_negative_transfer() {
        // Captured from current Culori (same D50 white as lab(100% 0 0)).
        close(
            "color(xyz-d50 0.9642956764295677 1 0.8251046025104602)",
            [
                0.9999999905840784,
                1.000000047094417,
                0.9999999403295383,
                1.0,
            ],
            1e-12,
        );
        for profile in ["srgb", "srgb-linear", "display-p3", "a98-rgb", "rec2020"] {
            close(&format!("color({profile} 1 1 1)"), [1.0; 4], 1e-12);
        }
        // Captured from current Culori: ProPhoto uses the same D50 white.
        close(
            "color(prophoto-rgb 1 1 1)",
            [
                0.9999999905840784,
                1.000000047094417,
                0.9999999403295383,
                1.0,
            ],
            1e-12,
        );
        close(
            "color(xyz 0.9504559270516716 1 1.0890577507598784)",
            [1.0; 4],
            1e-12,
        );
        close("color(xyz-d65 0 0 0 / none)", [0.0, 0.0, 0.0, 1.0], 0.0);
        close("color(srgb -.5 0 0)", [-0.5 / 12.92, 0.0, 0.0, 1.0], 1e-15);
        close(
            "color(srgb-linear -.5 0 0)",
            [-0.7353569830524495 / 12.92, 0.0, 0.0, 1.0],
            1e-15,
        );
        let p3 = parse_animation_color("color(display-p3 1 0 0)").unwrap();
        assert!(p3[0] > 1.0 && p3[1] < 0.0 && p3[2] < 0.0);
        assert_eq!(format_animation_color(p3).unwrap(), "#ff0000");
    }

    #[test]
    fn culori_legacy_acceptance_and_hwb_boundary() {
        close("rgb(255 0 0", [1.0, 0.0, 0.0, 1.0], 1e-12);
        close("rgb(255+0+0)", [1.0, 0.0, 0.0, 1.0], 1e-12);
        close("color(--hsv 0 1 1)", [1.0, 0.0, 0.0, 1.0], 1e-12);
        close("hwb(0 -100% 100%)", [0.0, 0.0, 0.0, 1.0], 0.0);
    }

    #[test]
    fn invalid_syntax_and_nonfinite_are_errors() {
        for input in [
            "",
            "#12",
            "#12345",
            "no-such-color",
            "currentColor",
            "red trailing",
            "red/* unterminated",
            "rgb(255,0,0",
            "rgba(255,0,0,0.5",
            "hsl(0,100%,50%",
            "rgb(1,2 3)",
            "rgb(1%,2,3)",
            "rgb(none,0,0)",
            "rgb(0 0 0 / 1e999)",
            "rgb(1e999 0 0)",
            "rgb(NaN 0 0)",
            "rgb(calc(1) 0 0)",
            "hsl(20% 50% 50%)",
            "color(unknown 1 0 0)",
            "color(srgb 1 0 0) trailing",
            "lab(50 0 0 / 1 / 1)",
            "oklab(.5 1e308 1e308)",
        ] {
            assert!(parse_animation_color(input).is_err(), "accepted {input}");
        }
        for invalid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            for channel in 0..4 {
                let mut color = [0.0, 0.0, 0.0, 1.0];
                color[channel] = invalid;
                assert!(format_animation_color(color).is_err());
            }
        }
    }

    #[test]
    fn formatting_clamps_rounds_and_keeps_near_opaque_alpha() {
        assert_eq!(
            format_animation_color([1.0, 0.0, 0.0, 1.0]).unwrap(),
            "#ff0000"
        );
        assert_eq!(
            format_animation_color([1.0, 0.0, 0.0, 0.9999999999999999]).unwrap(),
            "#ff0000ff"
        );
        assert_eq!(
            format_animation_color([-1.0, 2.0, 0.0, 0.5 / 255.0]).unwrap(),
            "#00ff0001"
        );
        assert_eq!(
            format_animation_color([0.0, 0.0, 0.0, 128.0 / 255.0]).unwrap(),
            "#00000080"
        );
        assert_eq!(
            format_animation_color([0.5 / 255.0 / 12.92, 0.0, 0.0, 2.0]).unwrap(),
            "#010000"
        );
    }
}
