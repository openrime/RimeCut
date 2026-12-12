//! CSS `background` recipes shared by the native and WebAssembly rasterizers.
//!
//! This is the Rust equivalent of `apps/web/src/lib/gradients/parser.ts` and
//! `apps/web/src/lib/gradients/canvas.ts`: the same layer split, the same
//! gradient grammar and geometry, the same implicit-stop normalization, and
//! the same `source-over` paint order (the first CSS layer is painted on top).
//! Colors are interpolated in premultiplied sRGB, which is what the Canvas 2D
//! gradient backend does, and every layer is composited in premultiplied space
//! before being written back as straight-alpha RGBA.
//!
//! The recipe is parsed and compiled once per request; pixel evaluation only
//! samples the precompiled layers. The function never falls back to a guessed
//! color: unsupported syntax returns an error describing the offending layer.
//!
//! `repeating-linear-gradient()` and `repeating-radial-gradient()` are parsed
//! but, exactly like `canvas.ts` (which routes them through the plain gradient
//! draw path), they paint a single gradient span instead of tiling it.

const EM_SIZE: f32 = 16.0;

/// Rasterize a CSS `background` value into straight-alpha, row-major RGBA
/// bytes (`width * height * 4`), top row first.
///
/// Supported syntax:
///
/// * Solid colors: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`,
///   `hsl()`, `hsla()`, `transparent`, and the CSS named colors.
/// * `linear-gradient()` / `repeating-linear-gradient()` with a `to <side or
///   corner>`, legacy single-side keyword, `Ndeg`, or `Nrad` (evaluated as
///   degrees, matching the TypeScript renderer) orientation.
/// * `radial-gradient()` / `repeating-radial-gradient()` with `circle` /
///   `ellipse`, an optional `<extent-keyword>`, an optional explicit
///   radius/radii (`px`, `em`, or percentages), an optional `<position>` after
///   `at`, and the implicit `ellipse <rx> <ry> at <position>` form.
/// * Color stops with `%`, `px`, and `em` positions and omitted positions.
/// * Multiple comma-separated background layers, painted bottom-up.
///
/// An empty (or whitespace-only) recipe paints nothing and yields transparent
/// pixels. Zero dimensions yield an empty buffer.
pub fn rasterize_css_background(width: u32, height: u32, css: &str) -> Result<Vec<u8>, String> {
    let width_f32 = width as f32;
    let height_f32 = height as f32;
    let layers = parse_background_layers(css, width_f32, height_f32)?;
    let byte_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "background raster dimensions exceed addressable memory".to_string())?;
    let mut rgba = vec![0_u8; byte_len];
    if width == 0 || height == 0 || layers.is_empty() {
        return Ok(rgba);
    }

    for y in 0..height {
        for x in 0..width {
            // `fillRect(0, 0, width, height)` samples the gradient at pixel
            // centers.
            let sample_x = x as f32 + 0.5;
            let sample_y = y as f32 + 0.5;
            let mut destination = [0.0_f32; 4];
            // CSS lists the top-most layer first; canvas.ts reverses the list
            // before painting, so the last layer is the backdrop.
            for layer in layers.iter().rev() {
                layer.blend_into(&mut destination, sample_x, sample_y);
            }
            let offset = (y as usize * width as usize + x as usize) * 4;
            let alpha = destination[3].clamp(0.0, 1.0);
            if alpha > 0.0 {
                for channel in 0..3 {
                    let straight = (destination[channel] / alpha).clamp(0.0, 1.0);
                    rgba[offset + channel] = (straight * 255.0).round() as u8;
                }
            }
            rgba[offset + 3] = (alpha * 255.0).round() as u8;
        }
    }
    Ok(rgba)
}

// ---------------------------------------------------------------------------
// Compiled layers
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
enum Layer {
    /// Premultiplied straight-`Rgba` color, compiled once.
    Color([f32; 4]),
    Gradient(GradientLayer),
}

impl Layer {
    fn color(color: Rgba) -> Self {
        let alpha = color.a as f32 / 255.0;
        Self::Color([
            color.r as f32 / 255.0 * alpha,
            color.g as f32 / 255.0 * alpha,
            color.b as f32 / 255.0 * alpha,
            alpha,
        ])
    }

    fn blend_into(&self, destination: &mut [f32; 4], x: f32, y: f32) {
        let source = match self {
            Self::Color(color) => *color,
            Self::Gradient(gradient) => gradient.sample(x, y),
        };
        composite_over(destination, source);
    }
}

fn composite_over(destination: &mut [f32; 4], source: [f32; 4]) {
    let inverse = (1.0 - source[3]).clamp(0.0, 1.0);
    for channel in 0..4 {
        destination[channel] = source[channel] + destination[channel] * inverse;
    }
}

#[derive(Clone, Debug)]
struct GradientLayer {
    geometry: GradientGeometry,
    stops: Vec<Stop>,
}

#[derive(Clone, Copy, Debug)]
enum GradientGeometry {
    Linear {
        x0: f32,
        y0: f32,
        dx: f32,
        dy: f32,
        length: f32,
    },
    Radial {
        cx: f32,
        cy: f32,
        rx: f32,
        ry: f32,
    },
}

#[derive(Clone, Copy, Debug)]
struct Stop {
    offset: f32,
    /// Premultiplied sRGB plus alpha.
    premultiplied: [f32; 4],
}

impl GradientLayer {
    fn sample(&self, x: f32, y: f32) -> [f32; 4] {
        let Some(parameter) = self.parameter(x, y) else {
            return [0.0; 4];
        };
        self.interpolate(parameter)
    }

    fn parameter(&self, x: f32, y: f32) -> Option<f32> {
        match self.geometry {
            GradientGeometry::Linear {
                x0,
                y0,
                dx,
                dy,
                length,
            } => {
                if length > 0.0 {
                    Some(((x - x0) * dx + (y - y0) * dy) / length)
                } else {
                    Some(0.0)
                }
            }
            GradientGeometry::Radial { cx, cy, rx, ry } => {
                if rx <= 0.0 {
                    // A zero-radius canvas radial gradient paints nothing.
                    return None;
                }
                if ry == 0.0 || rx == ry {
                    Some((x - cx).hypot(y - cy) / rx)
                } else {
                    let nx = (x - cx) / rx;
                    let ny = (y - cy) / ry;
                    Some(nx.hypot(ny))
                }
            }
        }
    }

    fn interpolate(&self, parameter: f32) -> [f32; 4] {
        let Some(first) = self.stops.first() else {
            return [0.0; 4];
        };
        if self.stops.len() == 1 || parameter <= first.offset {
            return first.premultiplied;
        }
        let last = self.stops.last().unwrap();
        if parameter >= last.offset {
            return last.premultiplied;
        }
        // Stops are sorted by offset; duplicates resolve to the last stop at
        // that offset, exactly like Canvas 2D.
        let mut lower = 0_usize;
        for (index, stop) in self.stops.iter().enumerate() {
            if stop.offset <= parameter {
                lower = index;
            } else {
                break;
            }
        }
        let start = self.stops[lower];
        let end = self.stops[lower + 1];
        let span = end.offset - start.offset;
        let fraction = if span > 0.0 {
            (parameter - start.offset) / span
        } else {
            1.0
        };
        let mut premultiplied = [0.0_f32; 4];
        for channel in 0..4 {
            let from = start.premultiplied[channel];
            let to = end.premultiplied[channel];
            premultiplied[channel] = from + (to - from) * fraction;
        }
        premultiplied
    }
}

// ---------------------------------------------------------------------------
// Parsed recipe representation
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rgba {
    r: u8,
    g: u8,
    b: u8,
    a: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GradientKind {
    Linear,
    RepeatingLinear,
    Radial,
    RepeatingRadial,
}

impl GradientKind {
    fn is_linear(self) -> bool {
        matches!(self, Self::Linear | Self::RepeatingLinear)
    }
}

#[derive(Clone, Copy, Debug)]
enum LinearOrientation {
    /// `sin(angle), -cos(angle)` from the pre-normalized degree angle.
    Angle(f32),
    /// A `to <side or corner>` (or legacy single keyword) direction.
    Direction { dx: f32, dy: f32 },
}

#[derive(Clone, Copy, Debug)]
enum PositionKeyword {
    Left,
    Right,
    Top,
    Bottom,
    Center,
}

#[derive(Clone, Copy, Debug)]
enum Distance {
    Percent(f32),
    Px(f32),
    Em(f32),
    /// `calc()` expressions are parsed but not evaluated; the TypeScript
    /// renderer also treats a `calc()` stop offset as unspecified.
    Calc,
    Keyword(PositionKeyword),
}

#[derive(Clone, Copy, Debug)]
struct Position {
    x: Option<Distance>,
    y: Option<Distance>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shape {
    Circle,
    Ellipse,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Extent {
    ClosestSide,
    ClosestCorner,
    FarthestSide,
    FarthestCorner,
}

#[derive(Clone, Copy, Debug)]
enum RadialStyle {
    Extents(Extent),
    /// Explicit radii: `<x>` for circles (px/em) and `<x> <y>` for ellipses.
    Radii(Distance, Option<Distance>),
}

#[derive(Clone, Debug)]
enum RadialOrientation {
    Shape {
        shape: Shape,
        style: Option<RadialStyle>,
        at: Option<Position>,
    },
    Extent {
        extent: Extent,
        at: Option<Position>,
    },
    Default {
        at: Position,
    },
}

#[derive(Clone, Debug)]
enum Orientation {
    Linear(LinearOrientation),
    Radial(Vec<RadialOrientation>),
}

#[derive(Clone, Copy, Debug)]
struct ParsedStop {
    color: Rgba,
    length: Option<Distance>,
}

#[derive(Clone, Debug)]
struct ParsedGradient {
    kind: GradientKind,
    orientation: Option<Orientation>,
    stops: Vec<ParsedStop>,
}

// ---------------------------------------------------------------------------
// Layer parsing
// ---------------------------------------------------------------------------

fn parse_background_layers(css: &str, width: f32, height: f32) -> Result<Vec<Layer>, String> {
    let trimmed = css.trim();
    let trimmed = trimmed.strip_suffix(';').unwrap_or(trimmed).trim_end();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let segments = split_layers(trimmed);
    let mut layers = Vec::with_capacity(segments.len());
    for (index, segment) in segments.iter().enumerate() {
        let layer_number = index + 1;
        let segment = segment.trim();
        if let Some(open) = segment.find('(') {
            let name = segment[..open].trim().to_ascii_lowercase();
            if gradient_kind(&name).is_some() {
                layers.push(
                    parse_gradient_layer(segment, width, height)
                        .map_err(|error| layer_error(layer_number, error))?,
                );
                continue;
            }
            if name.ends_with("-gradient") {
                return Err(layer_error(
                    layer_number,
                    format!("unsupported CSS gradient function '{name}'"),
                ));
            }
        }
        let color = parse_css_color(segment).map_err(|error| layer_error(layer_number, error))?;
        layers.push(Layer::color(color));
    }
    Ok(layers)
}

fn layer_error(layer_number: usize, message: impl AsRef<str>) -> String {
    format!("background layer {layer_number}: {}", message.as_ref())
}

/// Split the comma-separated CSS layer list. Parentheses clamp at zero and do
/// not error here, matching the TypeScript `splitCssLayers` helper; an
/// unbalanced expression is reported by the layer parser with its context.
fn split_layers(css: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut depth = 0_i32;
    for character in css.chars() {
        match character {
            '(' => {
                depth += 1;
                current.push(character);
            }
            ')' => {
                depth = (depth - 1).max(0);
                current.push(character);
            }
            ',' if depth == 0 => {
                let part = current.trim();
                if !part.is_empty() {
                    parts.push(part.to_string());
                }
                current.clear();
            }
            _ => current.push(character),
        }
    }
    let part = current.trim();
    if !part.is_empty() {
        parts.push(part.to_string());
    }
    parts
}

fn split_top_level(input: &str, separator: char) -> Result<Vec<String>, String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut depth = 0_i32;
    for character in input.chars() {
        match character {
            '(' => {
                depth += 1;
                current.push(character);
            }
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return Err("unbalanced ')' in background".into());
                }
                current.push(character);
            }
            value if value == separator && depth == 0 => {
                parts.push(std::mem::take(&mut current));
            }
            _ => current.push(character),
        }
    }
    if depth != 0 {
        return Err("unbalanced '(' in background".into());
    }
    parts.push(current);
    Ok(parts)
}

fn split_function(segment: &str) -> Result<(String, String), String> {
    let open = segment
        .find('(')
        .ok_or_else(|| "expected a CSS function".to_string())?;
    let name = segment[..open].trim();
    if name.is_empty() {
        return Err("CSS function is missing its name".into());
    }
    let rest = segment[open + 1..].trim_end();
    let inner = rest
        .strip_suffix(')')
        .ok_or_else(|| format!("CSS function '{name}' is missing its closing ')'"))?;
    Ok((name.to_ascii_lowercase(), inner.to_string()))
}

fn gradient_kind(name: &str) -> Option<GradientKind> {
    let mut name = name;
    for prefix in ["-webkit-", "-moz-", "-ms-", "-o-"] {
        if let Some(stripped) = name.strip_prefix(prefix) {
            name = stripped;
            break;
        }
    }
    match name {
        "linear-gradient" => Some(GradientKind::Linear),
        "repeating-linear-gradient" => Some(GradientKind::RepeatingLinear),
        "radial-gradient" => Some(GradientKind::Radial),
        "repeating-radial-gradient" => Some(GradientKind::RepeatingRadial),
        _ => None,
    }
}

fn parse_gradient_layer(segment: &str, width: f32, height: f32) -> Result<Layer, String> {
    parse_gradient(segment, width, height)
}

fn parse_gradient(segment: &str, width: f32, height: f32) -> Result<Layer, String> {
    let (name, arguments) = split_function(segment)?;
    let kind = gradient_kind(&name)
        .ok_or_else(|| format!("unsupported CSS gradient function '{name}'"))?;
    let items = split_top_level(&arguments, ',')?;
    if items.iter().any(|item| item.trim().is_empty()) {
        return Err("gradient contains an empty argument".into());
    }
    let first = items[0].trim();
    let second = items.get(1).map(|item| item.trim());

    let (orientation, consumed) = if kind.is_linear() {
        match parse_linear_orientation(first) {
            Some(orientation) => (Some(Orientation::Linear(orientation)), 1),
            None => (None, 0),
        }
    } else if let Some(first_orientation) = parse_radial_orientation(first) {
        let mut list = vec![first_orientation];
        let mut consumed = 1;
        // The TypeScript parser looks ahead for a second radial orientation;
        // canvas.ts only ever uses the first one.
        if let Some(second_item) = second {
            if let Some(second_orientation) = parse_radial_orientation(second_item) {
                list.push(second_orientation);
                consumed = 2;
            }
        }
        (Some(Orientation::Radial(list)), consumed)
    } else {
        (None, 0)
    };

    if orientation.is_none() && looks_like_orientation(first) {
        return Err(format!("invalid gradient orientation '{first}'"));
    }
    let stops = &items[consumed..];
    if stops.is_empty() {
        return Err("gradient requires at least one color stop".into());
    }
    let stops = stops
        .iter()
        .map(|item| parse_color_stop(item.trim()))
        .collect::<Result<Vec<_>, _>>()?;
    let gradient = ParsedGradient {
        kind,
        orientation,
        stops,
    };
    Ok(compile_gradient(gradient, width, height))
}

fn looks_like_orientation(item: &str) -> bool {
    let lower = item.trim().to_ascii_lowercase();
    if lower.starts_with("to ") || lower == "to" {
        return true;
    }
    let first = lower.split_whitespace().next().unwrap_or("");
    matches!(
        first,
        "circle"
            | "ellipse"
            | "at"
            | "closest-side"
            | "closest-corner"
            | "farthest-side"
            | "farthest-corner"
            | "contain"
            | "cover"
    )
}

fn parse_linear_orientation(item: &str) -> Option<LinearOrientation> {
    let tokens: Vec<&str> = item.split_whitespace().collect();
    let first = tokens.first()?.to_ascii_lowercase();
    if first == "to" {
        if tokens.len() < 2 || tokens.len() > 3 {
            return None;
        }
        let mut dx = 0.0_f32;
        let mut dy = 0.0_f32;
        for token in &tokens[1..] {
            match token.to_ascii_lowercase().as_str() {
                "left" => dx = -1.0,
                "right" => dx = 1.0,
                "top" => dy = -1.0,
                "bottom" => dy = 1.0,
                _ => return None,
            }
        }
        return Some(LinearOrientation::Direction { dx, dy });
    }
    if tokens.len() != 1 {
        return None;
    }
    match first.as_str() {
        "left" => Some(LinearOrientation::Direction { dx: -1.0, dy: 0.0 }),
        "right" => Some(LinearOrientation::Direction { dx: 1.0, dy: 0.0 }),
        "top" => Some(LinearOrientation::Direction { dx: 0.0, dy: -1.0 }),
        "bottom" => Some(LinearOrientation::Direction { dx: 0.0, dy: 1.0 }),
        "center" => Some(LinearOrientation::Direction { dx: 0.0, dy: 0.0 }),
        _ => parse_angle_token(&first).map(LinearOrientation::Angle),
    }
}

fn parse_angle_token(token: &str) -> Option<f32> {
    let lower = token.to_ascii_lowercase();
    let value = lower
        .strip_suffix("deg")
        .or_else(|| lower.strip_suffix("rad"))?;
    let parsed = parse_number(value)?;
    Some(parsed)
}

fn parse_radial_orientation(item: &str) -> Option<RadialOrientation> {
    let tokens = tokenize(item).ok()?;
    if tokens.is_empty() {
        return None;
    }
    attempt_shape(&tokens)
        .or_else(|| attempt_extent(&tokens))
        .or_else(|| attempt_implicit_ellipse(&tokens))
        .or_else(|| attempt_at_position(&tokens))
        .or_else(|| attempt_position(&tokens))
}

#[derive(Clone)]
struct Tokens<'a> {
    items: &'a [String],
    index: usize,
}

impl<'a> Tokens<'a> {
    fn new(items: &'a [String]) -> Self {
        Self { items, index: 0 }
    }

    fn peek(&self) -> Option<&'a str> {
        self.items.get(self.index).map(String::as_str)
    }

    fn next(&mut self) -> Option<&'a str> {
        let item = self.peek();
        if item.is_some() {
            self.index += 1;
        }
        item
    }

    fn at_end(&self) -> bool {
        self.index >= self.items.len()
    }
}

fn tokenize(input: &str) -> Result<Vec<String>, String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut depth = 0_i32;
    for character in input.chars() {
        match character {
            '(' => {
                depth += 1;
                current.push(character);
            }
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return Err("unbalanced ')' in gradient orientation".into());
                }
                current.push(character);
            }
            value if value.is_whitespace() && depth == 0 => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(character),
        }
    }
    if depth != 0 {
        return Err("unbalanced '(' in gradient orientation".into());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    Ok(tokens)
}

fn shape_keyword(token: &str) -> Option<Shape> {
    if token.eq_ignore_ascii_case("circle") {
        Some(Shape::Circle)
    } else if token.eq_ignore_ascii_case("ellipse") {
        Some(Shape::Ellipse)
    } else {
        None
    }
}

fn is_at_token(token: &str) -> bool {
    token.eq_ignore_ascii_case("at")
}

fn attempt_shape(tokens: &[String]) -> Option<RadialOrientation> {
    let shape = shape_keyword(tokens.first()?)?;
    let mut cursor = Tokens::new(tokens);
    cursor.next();
    let style = match shape {
        Shape::Circle => {
            let mut style = None;
            if let Some(token) = cursor.peek() {
                if let Some(distance) = parse_distance(token) {
                    if matches!(distance, Distance::Px(_) | Distance::Em(_)) {
                        cursor.next();
                        style = Some(RadialStyle::Radii(distance, None));
                    }
                } else if let Some(extent) = parse_extent(token) {
                    cursor.next();
                    style = Some(RadialStyle::Extents(extent));
                }
            }
            style
        }
        Shape::Ellipse => {
            let mut style = None;
            if let Some(x) = cursor.peek().and_then(parse_distance) {
                cursor.next();
                let y = cursor.peek().and_then(parse_distance);
                if y.is_some() {
                    cursor.next();
                }
                style = Some(RadialStyle::Radii(x, y));
            } else if let Some(extent) = cursor.peek().and_then(parse_extent) {
                cursor.next();
                style = Some(RadialStyle::Extents(extent));
            }
            style
        }
    };
    let at = if cursor.peek().is_some_and(is_at_token) {
        cursor.next();
        Some(parse_position(&mut cursor)?)
    } else {
        None
    };
    if !cursor.at_end() {
        return None;
    }
    Some(RadialOrientation::Shape { shape, style, at })
}

fn attempt_extent(tokens: &[String]) -> Option<RadialOrientation> {
    let extent = parse_extent(tokens.first()?)?;
    let mut cursor = Tokens::new(tokens);
    cursor.next();
    let at = if cursor.peek().is_some_and(is_at_token) {
        cursor.next();
        Some(parse_position(&mut cursor)?)
    } else {
        None
    };
    if !cursor.at_end() {
        return None;
    }
    Some(RadialOrientation::Extent { extent, at })
}

fn attempt_implicit_ellipse(tokens: &[String]) -> Option<RadialOrientation> {
    let mut cursor = Tokens::new(tokens);
    let x = cursor.peek().and_then(parse_distance)?;
    cursor.next();
    let y = cursor.peek().and_then(parse_distance)?;
    cursor.next();
    if !cursor.peek().is_some_and(is_at_token) {
        return None;
    }
    cursor.next();
    let at = parse_position(&mut cursor)?;
    if !cursor.at_end() {
        return None;
    }
    Some(RadialOrientation::Shape {
        shape: Shape::Ellipse,
        style: Some(RadialStyle::Radii(x, Some(y))),
        at: Some(at),
    })
}

fn attempt_at_position(tokens: &[String]) -> Option<RadialOrientation> {
    let mut cursor = Tokens::new(tokens);
    if !cursor.peek().is_some_and(is_at_token) {
        return None;
    }
    cursor.next();
    let at = parse_position(&mut cursor)?;
    if !cursor.at_end() {
        return None;
    }
    Some(RadialOrientation::Default { at })
}

fn attempt_position(tokens: &[String]) -> Option<RadialOrientation> {
    let mut cursor = Tokens::new(tokens);
    let at = parse_position(&mut cursor)?;
    if !cursor.at_end() {
        return None;
    }
    Some(RadialOrientation::Default { at })
}

fn parse_position(cursor: &mut Tokens<'_>) -> Option<Position> {
    let x = cursor.peek().and_then(parse_distance)?;
    cursor.next();
    let y = cursor.peek().and_then(parse_distance);
    if y.is_some() {
        cursor.next();
    }
    Some(Position { x: Some(x), y })
}

fn parse_extent(token: &str) -> Option<Extent> {
    match token.to_ascii_lowercase().as_str() {
        "closest-side" => Some(Extent::ClosestSide),
        "closest-corner" => Some(Extent::ClosestCorner),
        "farthest-side" => Some(Extent::FarthestSide),
        // `contain` and `cover` fall through to the farthest-corner branch in
        // the TypeScript renderer.
        "farthest-corner" | "contain" | "cover" => Some(Extent::FarthestCorner),
        _ => None,
    }
}

fn parse_distance(token: &str) -> Option<Distance> {
    let lower = token.to_ascii_lowercase();
    if lower.starts_with("calc(") && lower.ends_with(')') {
        return Some(Distance::Calc);
    }
    if let Some(value) = lower.strip_suffix('%') {
        return parse_number(value).map(Distance::Percent);
    }
    if let Some(value) = lower.strip_suffix("px") {
        return parse_number(value).map(Distance::Px);
    }
    if let Some(value) = lower.strip_suffix("em") {
        return parse_number(value).map(Distance::Em);
    }
    match lower.as_str() {
        "left" => Some(Distance::Keyword(PositionKeyword::Left)),
        "right" => Some(Distance::Keyword(PositionKeyword::Right)),
        "top" => Some(Distance::Keyword(PositionKeyword::Top)),
        "bottom" => Some(Distance::Keyword(PositionKeyword::Bottom)),
        "center" => Some(Distance::Keyword(PositionKeyword::Center)),
        _ => None,
    }
}

fn parse_number(value: &str) -> Option<f32> {
    if value.is_empty() {
        return None;
    }
    let parsed: f32 = value.parse().ok()?;
    if parsed.is_finite() {
        Some(parsed)
    } else {
        None
    }
}

fn parse_color_stop(item: &str) -> Result<ParsedStop, String> {
    let (color_text, remainder) = split_color_prefix(item)?;
    let color = parse_css_color(color_text)?;
    let remainder = remainder.trim();
    let length = if remainder.is_empty() {
        None
    } else {
        Some(
            parse_distance(remainder)
                .ok_or_else(|| format!("invalid color stop position '{remainder}'"))?,
        )
    };
    Ok(ParsedStop { color, length })
}

fn split_color_prefix(input: &str) -> Result<(&str, &str), String> {
    let input = input.trim_start();
    if input.is_empty() {
        return Err("expected color definition".into());
    }
    if input.starts_with('#') {
        let end = input.find(char::is_whitespace).unwrap_or(input.len());
        return Ok((&input[..end], &input[end..]));
    }
    if let Some(open) = input.find('(') {
        let head = &input[..open];
        if !head.is_empty()
            && head
                .chars()
                .all(|character| character.is_ascii_alphabetic())
            && matches!(
                head.to_ascii_lowercase().as_str(),
                "rgb" | "rgba" | "hsl" | "hsla" | "var"
            )
        {
            let close = find_matching_paren(input, open)?;
            return Ok((&input[..=close], &input[close + 1..]));
        }
    }
    let end = input.find(char::is_whitespace).unwrap_or(input.len());
    Ok((&input[..end], &input[end..]))
}

// ---------------------------------------------------------------------------
// Color parsing
// ---------------------------------------------------------------------------

fn parse_css_color(input: &str) -> Result<Rgba, String> {
    let value = input.trim();
    if value.is_empty() {
        return Err("expected color definition".into());
    }
    if let Some(hex) = value.strip_prefix('#') {
        return parse_hex_color(hex);
    }
    let lower = value.to_ascii_lowercase();
    if lower == "transparent" {
        return Ok(Rgba {
            r: 0,
            g: 0,
            b: 0,
            a: 0,
        });
    }
    if let Some(open) = value.find('(') {
        let name = value[..open].trim().to_ascii_lowercase();
        let close = find_matching_paren(value, open)?;
        let trailing = value[close + 1..].trim();
        if !trailing.is_empty() {
            return Err(format!("unexpected text '{trailing}' after color"));
        }
        let arguments = &value[open + 1..close];
        return match name.as_str() {
            "rgb" | "rgba" => parse_rgb_function(arguments),
            "hsl" | "hsla" => parse_hsl_function(arguments),
            "var" => Err("CSS var() colors are not supported in native background recipes".into()),
            _ => Err(format!("unsupported CSS color function '{name}'")),
        };
    }
    if let Some([r, g, b]) = named_color(&lower) {
        return Ok(Rgba { r, g, b, a: 255 });
    }
    Err(format!("unsupported color '{value}'"))
}

fn find_matching_paren(input: &str, open: usize) -> Result<usize, String> {
    let mut depth = 0_i32;
    for (offset, character) in input.char_indices() {
        if offset < open {
            continue;
        }
        match character {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Ok(offset);
                }
                if depth < 0 {
                    break;
                }
            }
            _ => {}
        }
    }
    Err("unbalanced ')' in CSS color".into())
}

fn parse_hex_color(hex: &str) -> Result<Rgba, String> {
    if !hex.chars().all(|character| character.is_ascii_hexdigit()) {
        return Err(format!("invalid hex color '#{hex}'"));
    }
    let digits: Vec<u8> = hex
        .chars()
        .map(|character| character.to_digit(16).unwrap() as u8)
        .collect();
    let expand = |value: u8| value * 17;
    match digits.len() {
        3 => Ok(Rgba {
            r: expand(digits[0]),
            g: expand(digits[1]),
            b: expand(digits[2]),
            a: 255,
        }),
        4 => Ok(Rgba {
            r: expand(digits[0]),
            g: expand(digits[1]),
            b: expand(digits[2]),
            a: expand(digits[3]),
        }),
        6 => Ok(Rgba {
            r: digits[0] * 16 + digits[1],
            g: digits[2] * 16 + digits[3],
            b: digits[4] * 16 + digits[5],
            a: 255,
        }),
        8 => Ok(Rgba {
            r: digits[0] * 16 + digits[1],
            g: digits[2] * 16 + digits[3],
            b: digits[4] * 16 + digits[5],
            a: digits[6] * 16 + digits[7],
        }),
        _ => Err(format!("invalid hex color '#{hex}'")),
    }
}

fn split_function_arguments(arguments: &str) -> Result<Vec<String>, String> {
    let trimmed = arguments.trim();
    if trimmed.is_empty() {
        return Err("color function has no arguments".into());
    }
    let parts: Vec<String> = if trimmed.contains(',') {
        let parts: Vec<String> = trimmed
            .split(',')
            .map(|part| part.trim().to_string())
            .collect();
        if parts.iter().any(|part| part.is_empty()) {
            return Err("color function contains an empty channel".into());
        }
        parts
    } else {
        trimmed
            .split_whitespace()
            .filter(|part| *part != "/")
            .map(str::to_string)
            .collect()
    };
    if parts.is_empty() {
        return Err("color function has no arguments".into());
    }
    Ok(parts)
}

fn parse_rgb_function(arguments: &str) -> Result<Rgba, String> {
    let parts = split_function_arguments(arguments)?;
    if parts.len() != 3 && parts.len() != 4 {
        return Err(format!(
            "rgb() expects 3 or 4 channels, got {}",
            parts.len()
        ));
    }
    let mut channels = [0_u8; 3];
    for (index, channel) in channels.iter_mut().enumerate() {
        *channel = parse_rgb_channel(&parts[index])?;
    }
    let alpha = if parts.len() == 4 {
        parse_alpha_channel(&parts[3])?
    } else {
        255
    };
    Ok(Rgba {
        r: channels[0],
        g: channels[1],
        b: channels[2],
        a: alpha,
    })
}

fn parse_rgb_channel(token: &str) -> Result<u8, String> {
    let lower = token.to_ascii_lowercase();
    let value = if let Some(percentage) = lower.strip_suffix('%') {
        let parsed =
            parse_number(percentage).ok_or_else(|| format!("invalid rgb channel '{token}'"))?;
        parsed / 100.0 * 255.0
    } else {
        parse_number(&lower).ok_or_else(|| format!("invalid rgb channel '{token}'"))?
    };
    Ok(value.round().clamp(0.0, 255.0) as u8)
}

fn parse_alpha_channel(token: &str) -> Result<u8, String> {
    let lower = token.to_ascii_lowercase();
    let value = if let Some(percentage) = lower.strip_suffix('%') {
        let parsed =
            parse_number(percentage).ok_or_else(|| format!("invalid alpha channel '{token}'"))?;
        parsed / 100.0
    } else {
        parse_number(&lower).ok_or_else(|| format!("invalid alpha channel '{token}'"))?
    };
    Ok((value.clamp(0.0, 1.0) * 255.0).round() as u8)
}

fn parse_hsl_function(arguments: &str) -> Result<Rgba, String> {
    let parts = split_function_arguments(arguments)?;
    if parts.len() != 3 && parts.len() != 4 {
        return Err(format!(
            "hsl() expects 3 or 4 channels, got {}",
            parts.len()
        ));
    }
    let hue = parse_hue(&parts[0])?;
    let saturation = parse_percentage_channel(&parts[1], "saturation")?;
    let lightness = parse_percentage_channel(&parts[2], "lightness")?;
    let alpha = if parts.len() == 4 {
        parse_alpha_channel(&parts[3])?
    } else {
        255
    };
    let [r, g, b] = hsl_to_rgb(hue, saturation, lightness);
    Ok(Rgba { r, g, b, a: alpha })
}

fn parse_hue(token: &str) -> Result<f32, String> {
    let lower = token.to_ascii_lowercase();
    if let Some(value) = lower.strip_suffix("deg") {
        return parse_number(value).ok_or_else(|| format!("invalid hue '{token}'"));
    }
    if let Some(value) = lower.strip_suffix("grad") {
        let parsed = parse_number(value).ok_or_else(|| format!("invalid hue '{token}'"))?;
        return Ok(parsed * 0.9);
    }
    if let Some(value) = lower.strip_suffix("turn") {
        let parsed = parse_number(value).ok_or_else(|| format!("invalid hue '{token}'"))?;
        return Ok(parsed * 360.0);
    }
    if let Some(value) = lower.strip_suffix("rad") {
        let parsed = parse_number(value).ok_or_else(|| format!("invalid hue '{token}'"))?;
        return Ok(parsed.to_degrees());
    }
    parse_number(&lower).ok_or_else(|| format!("invalid hue '{token}'"))
}

fn parse_percentage_channel(token: &str, name: &str) -> Result<f32, String> {
    let lower = token.to_ascii_lowercase();
    let value = lower
        .strip_suffix('%')
        .ok_or_else(|| format!("hsl() {name} must be a percentage, got '{token}'"))?;
    let parsed = parse_number(value).ok_or_else(|| format!("invalid hsl() {name} '{token}'"))?;
    Ok((parsed / 100.0).clamp(0.0, 1.0))
}

fn hsl_to_rgb(hue: f32, saturation: f32, lightness: f32) -> [u8; 3] {
    let hue = hue.rem_euclid(360.0) / 360.0;
    let saturation = saturation.clamp(0.0, 1.0);
    let lightness = lightness.clamp(0.0, 1.0);
    let channel = |value: f32| -> u8 { (value.clamp(0.0, 1.0) * 255.0).round() as u8 };
    if saturation == 0.0 {
        let gray = channel(lightness);
        return [gray, gray, gray];
    }
    let q = if lightness < 0.5 {
        lightness * (1.0 + saturation)
    } else {
        lightness + saturation - lightness * saturation
    };
    let p = 2.0 * lightness - q;
    let component = |mut t: f32| -> f32 {
        t = t.rem_euclid(1.0);
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    [
        channel(component(hue + 1.0 / 3.0)),
        channel(component(hue)),
        channel(component(hue - 1.0 / 3.0)),
    ]
}

fn named_color(name: &str) -> Option<[u8; 3]> {
    Some(match name {
        "aliceblue" => [240, 248, 255],
        "antiquewhite" => [250, 235, 215],
        "aqua" => [0, 255, 255],
        "aquamarine" => [127, 255, 212],
        "azure" => [240, 255, 255],
        "beige" => [245, 245, 220],
        "bisque" => [255, 228, 196],
        "black" => [0, 0, 0],
        "blanchedalmond" => [255, 235, 205],
        "blue" => [0, 0, 255],
        "blueviolet" => [138, 43, 226],
        "brown" => [165, 42, 42],
        "burlywood" => [222, 184, 135],
        "cadetblue" => [95, 158, 160],
        "chartreuse" => [127, 255, 0],
        "chocolate" => [210, 105, 30],
        "coral" => [255, 127, 80],
        "cornflowerblue" => [100, 149, 237],
        "cornsilk" => [255, 248, 220],
        "crimson" => [220, 20, 60],
        "cyan" => [0, 255, 255],
        "darkblue" => [0, 0, 139],
        "darkcyan" => [0, 139, 139],
        "darkgoldenrod" => [184, 134, 11],
        "darkgray" => [169, 169, 169],
        "darkgreen" => [0, 100, 0],
        "darkgrey" => [169, 169, 169],
        "darkkhaki" => [189, 183, 107],
        "darkmagenta" => [139, 0, 139],
        "darkolivegreen" => [85, 107, 47],
        "darkorange" => [255, 140, 0],
        "darkorchid" => [153, 50, 204],
        "darkred" => [139, 0, 0],
        "darksalmon" => [233, 150, 122],
        "darkseagreen" => [143, 188, 143],
        "darkslateblue" => [72, 61, 139],
        "darkslategray" => [47, 79, 79],
        "darkslategrey" => [47, 79, 79],
        "darkturquoise" => [0, 206, 209],
        "darkviolet" => [148, 0, 211],
        "deeppink" => [255, 20, 147],
        "deepskyblue" => [0, 191, 255],
        "dimgray" => [105, 105, 105],
        "dimgrey" => [105, 105, 105],
        "dodgerblue" => [30, 144, 255],
        "firebrick" => [178, 34, 34],
        "floralwhite" => [255, 250, 240],
        "forestgreen" => [34, 139, 34],
        "fuchsia" => [255, 0, 255],
        "gainsboro" => [220, 220, 220],
        "ghostwhite" => [248, 248, 255],
        "gold" => [255, 215, 0],
        "goldenrod" => [218, 165, 32],
        "gray" => [128, 128, 128],
        "green" => [0, 128, 0],
        "greenyellow" => [173, 255, 47],
        "grey" => [128, 128, 128],
        "honeydew" => [240, 255, 240],
        "hotpink" => [255, 105, 180],
        "indianred" => [205, 92, 92],
        "indigo" => [75, 0, 130],
        "ivory" => [255, 255, 240],
        "khaki" => [240, 230, 140],
        "lavender" => [230, 230, 250],
        "lavenderblush" => [255, 240, 245],
        "lawngreen" => [124, 252, 0],
        "lemonchiffon" => [255, 250, 205],
        "lightblue" => [173, 216, 230],
        "lightcoral" => [240, 128, 128],
        "lightcyan" => [224, 255, 255],
        "lightgoldenrodyellow" => [250, 250, 210],
        "lightgray" => [211, 211, 211],
        "lightgreen" => [144, 238, 144],
        "lightgrey" => [211, 211, 211],
        "lightpink" => [255, 182, 193],
        "lightsalmon" => [255, 160, 122],
        "lightseagreen" => [32, 178, 170],
        "lightskyblue" => [135, 206, 250],
        "lightslategray" => [119, 136, 153],
        "lightslategrey" => [119, 136, 153],
        "lightsteelblue" => [176, 196, 222],
        "lightyellow" => [255, 255, 224],
        "lime" => [0, 255, 0],
        "limegreen" => [50, 205, 50],
        "linen" => [250, 240, 230],
        "magenta" => [255, 0, 255],
        "maroon" => [128, 0, 0],
        "mediumaquamarine" => [102, 205, 170],
        "mediumblue" => [0, 0, 205],
        "mediumorchid" => [186, 85, 211],
        "mediumpurple" => [147, 112, 219],
        "mediumseagreen" => [60, 179, 113],
        "mediumslateblue" => [123, 104, 238],
        "mediumspringgreen" => [0, 250, 154],
        "mediumturquoise" => [72, 209, 204],
        "mediumvioletred" => [199, 21, 133],
        "midnightblue" => [25, 25, 112],
        "mintcream" => [245, 255, 250],
        "mistyrose" => [255, 228, 225],
        "moccasin" => [255, 228, 181],
        "navajowhite" => [255, 222, 173],
        "navy" => [0, 0, 128],
        "oldlace" => [253, 245, 230],
        "olive" => [128, 128, 0],
        "olivedrab" => [107, 142, 35],
        "orange" => [255, 165, 0],
        "orangered" => [255, 69, 0],
        "orchid" => [218, 112, 214],
        "palegoldenrod" => [238, 232, 170],
        "palegreen" => [152, 251, 152],
        "paleturquoise" => [175, 238, 238],
        "palevioletred" => [219, 112, 147],
        "papayawhip" => [255, 239, 213],
        "peachpuff" => [255, 218, 185],
        "peru" => [205, 133, 63],
        "pink" => [255, 192, 203],
        "plum" => [221, 160, 221],
        "powderblue" => [176, 224, 230],
        "purple" => [128, 0, 128],
        "rebeccapurple" => [102, 51, 153],
        "red" => [255, 0, 0],
        "rosybrown" => [188, 143, 143],
        "royalblue" => [65, 105, 225],
        "saddlebrown" => [139, 69, 19],
        "salmon" => [250, 128, 114],
        "sandybrown" => [244, 164, 96],
        "seagreen" => [46, 139, 87],
        "seashell" => [255, 245, 238],
        "sienna" => [160, 82, 45],
        "silver" => [192, 192, 192],
        "skyblue" => [135, 206, 235],
        "slateblue" => [106, 90, 205],
        "slategray" => [112, 128, 144],
        "slategrey" => [112, 128, 144],
        "snow" => [255, 250, 250],
        "springgreen" => [0, 255, 127],
        "steelblue" => [70, 130, 180],
        "tan" => [210, 180, 140],
        "teal" => [0, 128, 128],
        "thistle" => [216, 191, 216],
        "tomato" => [255, 99, 71],
        "turquoise" => [64, 224, 208],
        "violet" => [238, 130, 238],
        "wheat" => [245, 222, 179],
        "white" => [255, 255, 255],
        "whitesmoke" => [245, 245, 245],
        "yellow" => [255, 255, 0],
        "yellowgreen" => [154, 205, 50],
        _ => return None,
    })
}

// ---------------------------------------------------------------------------
// Gradient geometry and stop normalization
// ---------------------------------------------------------------------------

fn compile_gradient(gradient: ParsedGradient, width: f32, height: f32) -> Layer {
    let (geometry, gradient_length) = match (gradient.kind.is_linear(), &gradient.orientation) {
        (true, Some(Orientation::Linear(orientation))) => {
            let (dx, dy) = resolve_linear_direction(orientation);
            compile_linear_geometry(width, height, dx, dy)
        }
        // A linear gradient without an orientation runs top to bottom.
        (true, _) => compile_linear_geometry(width, height, 0.0, 1.0),
        (false, _) => compile_radial_geometry(&gradient.orientation, width, height),
    };
    let stops = compile_stops(&gradient.stops, gradient_length);
    Layer::Gradient(GradientLayer { geometry, stops })
}

fn compile_linear_geometry(width: f32, height: f32, dx: f32, dy: f32) -> (GradientGeometry, f32) {
    let half_length = (width * dx.abs() + height * dy.abs()) / 2.0;
    let center_x = width / 2.0;
    let center_y = height / 2.0;
    let x0 = center_x - dx * half_length;
    let y0 = center_y - dy * half_length;
    let x1 = center_x + dx * half_length;
    let y1 = center_y + dy * half_length;
    let length = (x1 - x0).hypot(y1 - y0);
    (
        GradientGeometry::Linear {
            x0,
            y0,
            dx,
            dy,
            length,
        },
        length,
    )
}

fn compile_radial_geometry(
    orientation: &Option<Orientation>,
    width: f32,
    height: f32,
) -> (GradientGeometry, f32) {
    let radial = match orientation {
        Some(Orientation::Radial(list)) => Some(list.as_slice()),
        _ => None,
    };
    let (cx, cy, rx, ry) = resolve_radial_dimensions(width, height, radial);
    let gradient_length = rx.max(ry);
    (GradientGeometry::Radial { cx, cy, rx, ry }, gradient_length)
}

fn resolve_linear_direction(orientation: &LinearOrientation) -> (f32, f32) {
    match *orientation {
        LinearOrientation::Angle(angle) => {
            let radians = angle.to_radians();
            (radians.sin(), -radians.cos())
        }
        LinearOrientation::Direction { dx, dy } => {
            if dx == 0.0 && dy == 0.0 {
                (0.0, 1.0)
            } else {
                let length = (dx * dx + dy * dy).sqrt();
                (dx / length, dy / length)
            }
        }
    }
}

fn resolve_radial_dimensions(
    width: f32,
    height: f32,
    orientation: Option<&[RadialOrientation]>,
) -> (f32, f32, f32, f32) {
    let default_center = (width / 2.0, height / 2.0);
    let Some(orientation) = orientation.and_then(|list| list.first()) else {
        let (rx, ry) = radial_extents(
            width,
            height,
            default_center.0,
            default_center.1,
            Shape::Ellipse,
            Extent::FarthestCorner,
        );
        return (default_center.0, default_center.1, rx, ry);
    };

    match orientation {
        RadialOrientation::Shape { shape, style, at } => {
            let (cx, cy) = resolve_radial_center(width, height, at.as_ref());
            match style {
                Some(RadialStyle::Extents(extent)) => {
                    let (rx, ry) = radial_extents(width, height, cx, cy, *shape, *extent);
                    (cx, cy, rx, ry)
                }
                Some(RadialStyle::Radii(x, y)) => match shape {
                    Shape::Circle => {
                        let radius =
                            resolve_distance_in_pixels(*x, width.max(height)).unwrap_or(0.0);
                        (cx, cy, radius, radius)
                    }
                    Shape::Ellipse => {
                        let rx = resolve_ellipse_dimension(*x, width);
                        let ry = match y {
                            Some(distance) => resolve_ellipse_dimension(*distance, height),
                            None => height / 2.0,
                        };
                        (cx, cy, rx, ry)
                    }
                },
                None => {
                    let (rx, ry) =
                        radial_extents(width, height, cx, cy, *shape, Extent::FarthestCorner);
                    (cx, cy, rx, ry)
                }
            }
        }
        RadialOrientation::Extent { extent, at } => {
            let (cx, cy) = resolve_radial_center(width, height, at.as_ref());
            let (rx, ry) = radial_extents(width, height, cx, cy, Shape::Ellipse, *extent);
            (cx, cy, rx, ry)
        }
        RadialOrientation::Default { at } => {
            let (cx, cy) = resolve_radial_center(width, height, Some(at));
            let (rx, ry) = radial_extents(
                width,
                height,
                cx,
                cy,
                Shape::Ellipse,
                Extent::FarthestCorner,
            );
            (cx, cy, rx, ry)
        }
    }
}

fn resolve_radial_center(width: f32, height: f32, position: Option<&Position>) -> (f32, f32) {
    let Some(position) = position else {
        return (width / 2.0, height / 2.0);
    };
    let (x, y) = normalize_position_keywords(position);
    (
        resolve_position_value(x, width, Axis::X),
        resolve_position_value(y, height, Axis::Y),
    )
}

fn normalize_position_keywords(position: &Position) -> (Option<Distance>, Option<Distance>) {
    if let (Some(Distance::Keyword(x)), Some(Distance::Keyword(y))) =
        (position.x.as_ref(), position.y.as_ref())
    {
        let x_is_vertical = matches!(x, PositionKeyword::Top | PositionKeyword::Bottom);
        let y_is_horizontal = matches!(y, PositionKeyword::Left | PositionKeyword::Right);
        if x_is_vertical && y_is_horizontal {
            return (Some(Distance::Keyword(*y)), Some(Distance::Keyword(*x)));
        }
    }
    (position.x, position.y)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Axis {
    X,
    Y,
}

fn resolve_position_value(distance: Option<Distance>, axis_size: f32, axis: Axis) -> f32 {
    let Some(distance) = distance else {
        return axis_size / 2.0;
    };
    match distance {
        Distance::Percent(value) => value / 100.0 * axis_size,
        Distance::Px(value) => value,
        Distance::Em(value) => value * EM_SIZE,
        Distance::Keyword(keyword) => keyword_to_position(keyword, axis_size, axis),
        Distance::Calc => axis_size / 2.0,
    }
}

fn keyword_to_position(keyword: PositionKeyword, axis_size: f32, axis: Axis) -> f32 {
    match keyword {
        PositionKeyword::Center => axis_size / 2.0,
        PositionKeyword::Left if axis == Axis::X => 0.0,
        PositionKeyword::Right if axis == Axis::X => axis_size,
        PositionKeyword::Top if axis == Axis::Y => 0.0,
        PositionKeyword::Bottom if axis == Axis::Y => axis_size,
        _ => axis_size / 2.0,
    }
}

fn resolve_distance_in_pixels(distance: Distance, axis_size: f32) -> Option<f32> {
    match distance {
        Distance::Percent(value) => Some(value / 100.0 * axis_size),
        Distance::Px(value) => Some(value),
        Distance::Em(value) => Some(value * EM_SIZE),
        Distance::Calc | Distance::Keyword(_) => None,
    }
}

fn resolve_ellipse_dimension(distance: Distance, axis_size: f32) -> f32 {
    match distance {
        Distance::Percent(value) => value / 100.0 * axis_size,
        Distance::Px(value) => value,
        Distance::Em(value) => value * EM_SIZE,
        Distance::Calc | Distance::Keyword(_) => axis_size / 2.0,
    }
}

fn radial_extents(
    width: f32,
    height: f32,
    cx: f32,
    cy: f32,
    shape: Shape,
    extent: Extent,
) -> (f32, f32) {
    let left = cx;
    let right = width - cx;
    let top = cy;
    let bottom = height - cy;

    if shape == Shape::Circle {
        let corner_distances = [
            left.hypot(top),
            right.hypot(top),
            left.hypot(bottom),
            right.hypot(bottom),
        ];
        let radius = match extent {
            Extent::ClosestSide => left.min(right).min(top).min(bottom),
            Extent::FarthestSide => left.max(right).max(top).max(bottom),
            Extent::ClosestCorner => corner_distances
                .iter()
                .copied()
                .fold(f32::INFINITY, f32::min),
            Extent::FarthestCorner => corner_distances
                .iter()
                .copied()
                .fold(f32::NEG_INFINITY, f32::max),
        };
        return (radius, 0.0);
    }

    match extent {
        Extent::ClosestSide => (left.min(right), top.min(bottom)),
        Extent::FarthestSide => (left.max(right), top.max(bottom)),
        Extent::ClosestCorner | Extent::FarthestCorner => {
            let corners = [(left, top), (right, top), (left, bottom), (right, bottom)];
            let mut ordered = corners;
            ordered.sort_by(|a, b| a.0.hypot(a.1).total_cmp(&b.0.hypot(b.1)));
            let chosen = if extent == Extent::ClosestCorner {
                ordered[0]
            } else {
                ordered[ordered.len() - 1]
            };
            (chosen.0.abs(), chosen.1.abs())
        }
    }
}

fn compile_stops(stops: &[ParsedStop], gradient_length: f32) -> Vec<Stop> {
    if stops.is_empty() {
        return Vec::new();
    }
    let mut offsets: Vec<Option<f32>> = stops
        .iter()
        .map(|stop| resolve_stop_offset(stop.length, gradient_length))
        .collect();
    normalize_stop_offsets(&mut offsets);
    let mut compiled: Vec<Stop> = stops
        .iter()
        .zip(offsets.iter())
        .map(|(stop, offset)| {
            let alpha = stop.color.a as f32 / 255.0;
            Stop {
                offset: clamp_unit(offset.unwrap_or(0.0)),
                premultiplied: [
                    stop.color.r as f32 / 255.0 * alpha,
                    stop.color.g as f32 / 255.0 * alpha,
                    stop.color.b as f32 / 255.0 * alpha,
                    alpha,
                ],
            }
        })
        .collect();
    // Canvas 2D keeps stops ordered by offset regardless of declaration order.
    compiled.sort_by(|a, b| a.offset.total_cmp(&b.offset));
    compiled
}

fn resolve_stop_offset(distance: Option<Distance>, gradient_length: f32) -> Option<f32> {
    match distance? {
        Distance::Percent(value) => Some(value / 100.0),
        Distance::Px(value) => {
            if gradient_length > 0.0 {
                Some(value / gradient_length)
            } else {
                None
            }
        }
        Distance::Em(value) => {
            if gradient_length > 0.0 {
                Some(value * EM_SIZE / gradient_length)
            } else {
                None
            }
        }
        Distance::Calc | Distance::Keyword(_) => None,
    }
}

/// Implicit stop distribution exactly as the TypeScript renderer implements it:
/// known offsets anchor the list, the missing neighbors are spread linearly,
/// and a list without any known offset is spread across the whole gradient.
fn normalize_stop_offsets(offsets: &mut [Option<f32>]) {
    let len = offsets.len();
    if len == 0 {
        return;
    }
    let known: Vec<usize> = offsets
        .iter()
        .enumerate()
        .filter_map(|(index, offset)| offset.map(|_| index))
        .collect();
    if known.is_empty() {
        let step = if len > 1 { 1.0 / (len - 1) as f32 } else { 1.0 };
        for (index, offset) in offsets.iter_mut().enumerate() {
            *offset = Some(step * index as f32);
        }
        return;
    }

    let first = known[0];
    let first_offset = offsets[first].unwrap_or(0.0);
    if first > 0 {
        for index in 0..first {
            offsets[index] = Some(first_offset * index as f32 / first as f32);
        }
    }

    for pair in known.windows(2) {
        let start = pair[0];
        let end = pair[1];
        let start_offset = offsets[start].unwrap_or(0.0);
        let end_offset = offsets[end].unwrap_or(start_offset);
        let gap = end - start;
        if gap <= 1 {
            continue;
        }
        let step = (end_offset - start_offset) / gap as f32;
        for index in 1..gap {
            offsets[start + index] = Some(start_offset + step * index as f32);
        }
    }

    let last = *known.last().unwrap();
    let last_offset = offsets[last].unwrap_or(1.0);
    if last < len - 1 {
        let gap = len - 1 - last;
        let step = (1.0 - last_offset) / gap as f32;
        for index in 1..=gap {
            offsets[last + index] = Some(last_offset + step * index as f32);
        }
    }
}

fn clamp_unit(value: f32) -> f32 {
    if value.is_nan() {
        return 0.0;
    }
    value.clamp(0.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::rasterize_css_background;

    fn pixel(bytes: &[u8], width: u32, x: u32, y: u32) -> [u8; 4] {
        let offset = ((y * width + x) * 4) as usize;
        [
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]
    }

    fn render(width: u32, height: u32, css: &str) -> Vec<u8> {
        rasterize_css_background(width, height, css)
            .unwrap_or_else(|error| panic!("failed to rasterize {css:?}: {error}"))
    }

    #[test]
    fn solid_hex_color_fills_every_pixel() {
        let bytes = render(2, 2, "#112233");
        assert_eq!(bytes.len(), 16);
        for y in 0..2 {
            for x in 0..2 {
                assert_eq!(pixel(&bytes, 2, x, y), [0x11, 0x22, 0x33, 255]);
            }
        }
    }

    #[test]
    fn solid_named_and_rgba_colors_match_css() {
        assert_eq!(pixel(&render(1, 1, "white"), 1, 0, 0), [255, 255, 255, 255]);
        assert_eq!(
            pixel(&render(1, 1, "rgba(0, 0, 0, 0.5)"), 1, 0, 0),
            [0, 0, 0, 128]
        );
        assert_eq!(pixel(&render(1, 1, "transparent"), 1, 0, 0), [0, 0, 0, 0]);
        assert_eq!(
            pixel(&render(1, 1, "rebeccapurple"), 1, 0, 0),
            [102, 51, 153, 255]
        );
        assert_eq!(pixel(&render(1, 1, "#0f08"), 1, 0, 0), [0, 255, 0, 136]);
        assert_eq!(
            pixel(&render(1, 1, "hsl(0, 100%, 50%)"), 1, 0, 0),
            [255, 0, 0, 255]
        );
    }

    #[test]
    fn first_css_layer_is_painted_on_top() {
        let bytes = render(2, 1, "#ff0000, #0000ff");
        assert_eq!(pixel(&bytes, 2, 0, 0), [255, 0, 0, 255]);
        assert_eq!(pixel(&bytes, 2, 1, 0), [255, 0, 0, 255]);

        let transparent_top = render(2, 1, "transparent, #0000ff");
        assert_eq!(pixel(&transparent_top, 2, 0, 0), [0, 0, 255, 255]);

        // 50% red over opaque blue.
        let blended = render(1, 1, "rgba(255, 0, 0, 0.5), #0000ff");
        let [r, g, b, a] = pixel(&blended, 1, 0, 0);
        assert_eq!(g, 0);
        assert_eq!(a, 255);
        assert!((r as i32 - 128).abs() <= 1, "red was {r}");
        assert!((b as i32 - 127).abs() <= 1, "blue was {b}");
    }

    #[test]
    fn linear_gradient_direction_and_endpoint_clamping() {
        let horizontal = render(4, 1, "linear-gradient(90deg, #000000, #ffffff)");
        let mut previous = None;
        for x in 0..4 {
            let [r, _, _, a] = pixel(&horizontal, 4, x, 0);
            assert_eq!(a, 255);
            if let Some(previous) = previous {
                assert!(r > previous, "gradient must be strictly increasing");
            }
            previous = Some(r);
        }
        assert!((pixel(&horizontal, 4, 0, 0)[0] as i32 - 32).abs() <= 1);
        assert!((pixel(&horizontal, 4, 3, 0)[0] as i32 - 222).abs() <= 1);

        // Default orientation is 180deg: top to bottom.
        let vertical = render(1, 4, "linear-gradient(#ffffff, #000000)");
        assert!(pixel(&vertical, 1, 0, 0)[0] > 200);
        assert!(pixel(&vertical, 1, 0, 3)[0] < 40);

        let to_bottom_right = render(4, 4, "linear-gradient(to bottom right, #ffffff, #000000)");
        assert!(pixel(&to_bottom_right, 4, 0, 0)[0] > 200);
        assert!(pixel(&to_bottom_right, 4, 3, 3)[0] < 40);
    }

    #[test]
    fn gradient_interpolates_in_premultiplied_alpha() {
        let bytes = render(
            2,
            1,
            "linear-gradient(90deg, rgba(255, 0, 0, 1) 0%, rgba(0, 0, 255, 0) 100%)",
        );
        for x in 0..2 {
            let [r, _, b, a] = pixel(&bytes, 2, x, 0);
            assert_eq!(r, 255, "premultiplied red must stay fully saturated");
            assert_eq!(b, 0, "premultiplied blue must not bleed into the color");
            assert!(a > 0 && a < 255);
        }
        let [_, _, _, left_alpha] = pixel(&bytes, 2, 0, 0);
        let [_, _, _, right_alpha] = pixel(&bytes, 2, 1, 0);
        assert!((left_alpha as i32 - 191).abs() <= 1, "alpha {left_alpha}");
        assert!((right_alpha as i32 - 64).abs() <= 1, "alpha {right_alpha}");
    }

    #[test]
    fn gradient_with_all_transparent_stops_is_transparent() {
        let bytes = render(2, 2, "linear-gradient(90deg, transparent, transparent)");
        assert!(bytes.iter().all(|byte| *byte == 0));
    }

    #[test]
    fn implicit_color_stop_offsets_are_evenly_distributed() {
        let bytes = render(5, 1, "linear-gradient(90deg, #000000, #ffffff, #000000)");
        let gray_at = |x: u32| pixel(&bytes, 5, x, 0)[0] as i32;
        assert!((gray_at(0) - 51).abs() <= 3, "{}", gray_at(0));
        assert!((gray_at(1) - 153).abs() <= 3, "{}", gray_at(1));
        assert!((gray_at(2) - 255).abs() <= 1, "{}", gray_at(2));
        assert!((gray_at(3) - 153).abs() <= 3, "{}", gray_at(3));
        assert!((gray_at(4) - 51).abs() <= 3, "{}", gray_at(4));
    }

    #[test]
    fn pixel_color_stop_offsets_use_the_gradient_length() {
        let bytes = render(4, 1, "linear-gradient(90deg, #000000 0px, #ffffff 2px)");
        let gray_at = |x: u32| pixel(&bytes, 4, x, 0)[0] as i32;
        // The gradient line is 4px long; 2px is offset 0.5.
        assert!((gray_at(0) - 64).abs() <= 1, "{}", gray_at(0));
        assert!((gray_at(1) - 191).abs() <= 1, "{}", gray_at(1));
        assert_eq!(gray_at(2), 255);
        assert_eq!(gray_at(3), 255);
    }

    #[test]
    fn radial_circle_uses_the_farthest_corner_and_keyword_positions() {
        let bytes = render(
            4,
            4,
            "radial-gradient(circle at top right, #ffffff 0%, #000000 100%)",
        );
        // `top right` normalizes to x=right, y=top.
        let center = pixel(&bytes, 4, 3, 0)[0] as i32;
        let far_corner = pixel(&bytes, 4, 0, 3)[0] as i32;
        assert!(center > 200, "center was {center}");
        assert!(far_corner < 60, "far corner was {far_corner}");
        let mut previous = None;
        for x in 0..4 {
            let value = pixel(&bytes, 4, x, 0)[0] as i32;
            if let Some(previous) = previous {
                assert!(
                    value >= previous,
                    "gradient must brighten toward the center"
                );
            }
            previous = Some(value);
        }
    }

    #[test]
    fn radial_ellipse_radii_scale_each_axis_independently() {
        let bytes = render(
            4,
            4,
            "radial-gradient(ellipse 50% 25% at 50% 50%, #ffffff 0%, #000000 100%)",
        );
        // rx = 2px, ry = 1px around the canvas center.
        let mid_x = pixel(&bytes, 4, 2, 2)[0] as i32;
        let far_x = pixel(&bytes, 4, 3, 2)[0] as i32;
        let far_y = pixel(&bytes, 4, 2, 3)[0] as i32;
        assert!((mid_x - 112).abs() <= 4, "mid was {mid_x}");
        assert!(far_x < 40, "far x was {far_x}");
        // At dx = 0 and dy = 1.5/1 the parameter is far beyond the ellipse too.
        assert!(far_y < 40, "far y was {far_y}");
    }

    #[test]
    fn implicit_ellipse_orientation_is_supported() {
        let bytes = render(
            10,
            10,
            "radial-gradient(68% 58% at 50% 50%, #ff0000 0%, #0000ff 100%)",
        );
        let [r, _, b, a] = pixel(&bytes, 10, 4, 4);
        assert_eq!(a, 255);
        assert!(r > 200 && b < 60, "center was {r}/{b}");
    }

    #[test]
    fn radial_layers_composite_over_a_bottom_color_layer() {
        // 9x9 puts a pixel center exactly on the gradient center.
        let bytes = render(
            9,
            9,
            "radial-gradient(circle at center, #8FFFB0, transparent), white",
        );
        let [r, g, b, a] = pixel(&bytes, 9, 4, 4);
        assert_eq!([r, g, b, a], [0x8f, 0xff, 0xb0, 255]);

        let [r, g, b, a] = pixel(&bytes, 9, 0, 0);
        assert_eq!(a, 255);
        assert!(r > 220 && g > 220 && b > 220, "corner was {r}/{g}/{b}");
    }

    #[test]
    fn repeating_gradients_render_one_span_like_the_canvas_renderer() {
        let repeating = render(
            40,
            1,
            "repeating-linear-gradient(90deg, #ff0000 0%, #ff0000 10%, #0000ff 10%, #0000ff 20%)",
        );
        let single = render(
            40,
            1,
            "linear-gradient(90deg, #ff0000 0%, #ff0000 10%, #0000ff 10%, #0000ff 20%)",
        );
        assert_eq!(repeating, single);
        // Past the last stop the end color is held, exactly like
        // `createLinearGradient` without a repeating tile.
        assert_eq!(pixel(&repeating, 40, 20, 0), [0, 0, 255, 255]);
        assert_eq!(pixel(&repeating, 40, 39, 0), [0, 0, 255, 255]);
    }

    #[test]
    fn preset_background_syntax_renders_without_fallback() {
        let presets = [
            "radial-gradient(circle at 30% 70%, rgba(173, 216, 230, 0.35), transparent 60%), radial-gradient(circle at 70% 30%, rgba(255, 182, 193, 0.4), transparent 60%), white",
            "radial-gradient(ellipse 85% 65% at 8% 8%, rgba(175, 109, 255, 0.42), transparent 60%), radial-gradient(ellipse 75% 60% at 75% 35%, rgba(255, 235, 170, 0.55), transparent 62%), radial-gradient(ellipse 70% 60% at 15% 80%, rgba(255, 100, 180, 0.40), transparent 62%), radial-gradient(ellipse 70% 60% at 92% 92%, rgba(120, 190, 255, 0.45), transparent 62%), linear-gradient(180deg, #f7eaff 0%, #fde2ea 100%)",
            "radial-gradient(circle at 20% 80%, rgba(255, 160, 146, 0.25) 0%, transparent 50%), radial-gradient(circle at 80% 20%, rgba(255, 244, 228, 0.3) 0%, transparent 50%), radial-gradient(circle at 40% 40%, rgba(255, 160, 146, 0.15) 0%, transparent 50%), #fef9f7",
            "linear-gradient(120deg, #d5c5ff 0%, #a7f3d0 50%, #f0f0f0 100%)",
            "linear-gradient(to right, #22d3ee, #0ea5e9, #0284c7)",
            "radial-gradient(circle at bottom left, #ff00ff, #00ffff)",
            "radial-gradient(68% 58% at 50% 50%, #c81e3a 0%, #a51d35 16%, #7d1a2f 34%, #0a1b30 50%, #071226 66%, #020814 92%, #000000 100%)",
            "radial-gradient(ellipse at 20% 30%, rgba(56, 189, 248, 0.4) 0%, transparent 60%), radial-gradient(ellipse at 80% 70%, rgba(139, 92, 246, 0.4) 0%, transparent 60%), #0f172a",
            "linear-gradient(180deg, rgba(245, 245, 220, 1) 0%, rgba(255, 223, 186, 0.8) 25%, rgba(255, 182, 193, 0.6) 50%, rgba(147, 112, 219, 0.7) 100%)",
            "linear-gradient(0deg, rgba(0, 0, 0, 0.6), rgba(0, 0, 0, 0.6)), radial-gradient(68% 58% at 50% 50%, #c81e3a 0%, #a51d35 16%, #7d1a2f 100%)",
            "radial-gradient(circle at top right, rgba(173, 109, 244, 0.5), transparent 70%), white",
            "#ffffff",
        ];
        for preset in presets {
            let bytes = render(16, 9, preset);
            assert_eq!(bytes.len(), 16 * 9 * 4, "{preset}");
            assert!(
                bytes.chunks_exact(4).any(|pixel| pixel[3] > 0),
                "preset painted nothing: {preset}"
            );
        }
        // The opaque bottom layer must stay visible through the transparent
        // tail of the radial layers.
        let bytes = render(
            16,
            9,
            "radial-gradient(circle at top right, rgba(173, 109, 244, 0.5), transparent 70%), white",
        );
        assert_eq!(pixel(&bytes, 16, 0, 8), [255, 255, 255, 255]);
    }

    #[test]
    fn empty_recipe_and_zero_dimensions_are_transparent() {
        let bytes = rasterize_css_background(2, 2, "   ").unwrap();
        assert!(bytes.iter().all(|byte| *byte == 0));
        assert!(rasterize_css_background(0, 4, "white").unwrap().is_empty());
        assert!(rasterize_css_background(4, 0, "white").unwrap().is_empty());
    }

    #[test]
    fn unsupported_syntax_returns_explicit_errors() {
        let cases = [
            (
                "conic-gradient(from 180deg at 50% 50%, red, blue)",
                "unsupported CSS gradient function",
            ),
            ("#ff000, #ffffff", "invalid hex color"),
            ("notacolor", "unsupported color"),
            ("linear-gradient(90deg)", "requires at least one color stop"),
            ("linear-gradient(90deg, red, )", "empty argument"),
            (
                "linear-gradient(90deg, red 10px 20px, blue)",
                "invalid color stop position",
            ),
            (
                "linear-gradient(to sideways, red, blue)",
                "invalid gradient orientation",
            ),
            (
                "radial-gradient(circle at, red, blue)",
                "invalid gradient orientation",
            ),
            ("linear-gradient(90deg, var(--brand), blue)", "var()"),
            ("rgb(1, 2, 3", "unbalanced"),
            ("linear-gradient(90deg, red, blue", "closing ')'"),
            ("hsl(0, 100, 50)", "must be a percentage"),
        ];
        for (css, expected) in cases {
            let error = rasterize_css_background(4, 4, css)
                .expect_err(&format!("expected an error for {css:?}"));
            assert!(
                error.contains(expected),
                "error for {css:?} was {error:?}, expected to contain {expected:?}"
            );
            assert!(
                error.starts_with("background layer 1:") || error.starts_with("unbalanced"),
                "error for {css:?} lacks layer context: {error:?}"
            );
        }
        let second_layer = rasterize_css_background(4, 4, "white, bogus").unwrap_err();
        assert!(
            second_layer.starts_with("background layer 2:"),
            "{second_layer}"
        );
    }
}
