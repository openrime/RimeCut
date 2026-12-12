//! CPU backend: [`oximedia-scopes`](https://crates.io/crates/oximedia-scopes)
//! wrapped behind the [`ScopeAnalyzer`](crate::ScopeAnalyzer) trait.
//!
//! Two adapter jobs:
//!
//! - **Input format**: compositor emits RGBA8; oximedia expects RGB24. We do
//!   a single-pass alpha drop in [`rgba_to_rgb24`]. On a 320×320 sample this
//!   is ≈100k iterations, fits comfortably in L2, ≤0.3 ms in release.
//! - **Enum translation**: [`crate::ScopeKind`] → `oximedia_scopes::ScopeType`.
//!   Kept exhaustive so future variants force a compile error here.
//!
//! Rendering (graticule, labels, anti-aliasing) is all inside oximedia; we
//! simply forward its `ScopeData` bytes into a [`ScopeFrame`].

use oximedia_scopes::{ScopeConfig as OxiConfig, ScopeType, VideoScopes};

use crate::{ScopeAnalyzer, ScopeConfig, ScopeError, ScopeFrame, ScopeKind};

/// Default CPU analyzer, backed by the `oximedia-scopes` crate.
///
/// One [`OximediaAnalyzer`] handles every [`ScopeKind`]: kind selection
/// happens per call. Constructing one is cheap (no GPU resources); construct
/// once per worker and reuse.
pub struct OximediaAnalyzer {
    config: ScopeConfig,
}

impl OximediaAnalyzer {
    /// Build a new analyzer with the given rendered-scope-image config.
    #[must_use]
    pub fn new(config: ScopeConfig) -> Self {
        Self { config }
    }

    /// Read-only access to this analyzer's rendered-image config.
    #[must_use]
    pub const fn config(&self) -> &ScopeConfig {
        &self.config
    }
}

impl ScopeAnalyzer for OximediaAnalyzer {
    fn analyze(
        &self,
        rgba: &[u8],
        width: u32,
        height: u32,
        kind: ScopeKind,
    ) -> Result<ScopeFrame, ScopeError> {
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or(ScopeError::Backend(format!(
                "frame size overflow: {width}x{height} RGBA"
            )))?;
        if rgba.len() < expected {
            return Err(ScopeError::FrameTooSmall {
                expected,
                got: rgba.len(),
                width,
                height,
            });
        }

        // Drop alpha in one pass; oximedia's public API takes RGB24.
        let rgb24 = rgba_to_rgb24(rgba, width, height);

        let oxi_config = OxiConfig {
            width: self.config.width,
            height: self.config.height,
            show_graticule: self.config.show_graticule,
            show_labels: self.config.show_labels,
            ..OxiConfig::default()
        };
        let scopes = VideoScopes::new(oxi_config);
        let data = scopes
            .analyze(&rgb24, width, height, scope_type_for(kind))
            .map_err(|err| ScopeError::Backend(err.to_string()))?;
        let out_width = data.width;
        let out_height = data.height;
        let mut bytes = data.data;

        // Post-process the analyzer output before handing it to the frontend.
        //
        // Two adjustments, both born from oximedia's rendering choices that
        // don't match a live editor's "read the scope at a glance" UX:
        //
        // 1. Oximedia plots traces with partial alpha so long exposures
        //    build up over multiple frames — great for still analysis,
        //    invisible for a real-time preview. Promote every non-zero
        //    alpha pixel to full opacity so first-frame traces read
        //    immediately.
        // 2. Vectorscope SMPTE targets are drawn as filled 5×5 squares
        //    (see oximedia render.rs::draw_vectorscope_graticule). Too
        //    small to eyeball in a 192-px scope. Overlay hollow rings at
        //    the same six positions but larger — hollow so they don't
        //    obscure the actual trace.
        boost_trace_alpha(&mut bytes);
        if kind == ScopeKind::Vectorscope {
            enhance_vectorscope_overlay(&mut bytes, out_width, out_height);
        }

        Ok(ScopeFrame {
            width: out_width,
            height: out_height,
            data: bytes,
            kind,
        })
    }
}

const fn scope_type_for(kind: ScopeKind) -> ScopeType {
    match kind {
        ScopeKind::WaveformRgbParade => ScopeType::WaveformRgbParade,
        ScopeKind::Vectorscope => ScopeType::Vectorscope,
        ScopeKind::WaveformRgbOverlay => ScopeType::WaveformRgbOverlay,
    }
}

/// Drop the alpha channel of an RGBA8 frame in a single sequential pass.
///
/// The caller has already checked `rgba.len() >= width * height * 4`; we
/// take only the first `width * height * 4` bytes so trailing row padding
/// from `copy_texture_to_buffer` is safely ignored.
fn rgba_to_rgb24(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let pixel_count = (width as usize) * (height as usize);
    let mut out = Vec::with_capacity(pixel_count * 3);
    for chunk in rgba[..pixel_count * 4].chunks_exact(4) {
        out.push(chunk[0]);
        out.push(chunk[1]);
        out.push(chunk[2]);
    }
    out
}

/// Un-premultiply and force to full opacity every semi-transparent pixel
/// in an RGBA8 buffer.
///
/// Oximedia paints scope traces additively with partial alpha so exposures
/// build up over multiple frames. In a real-time preview we want first-
/// frame visibility; also, oximedia's per-hit RGB values are dim (a single
/// trace hit lands as, e.g., `[R, 0, 0, α]` with modest R and small α, so
/// the composited pixel is `R × α/255` — barely visible against black).
///
/// To make traces read at a glance we invert the pre-blend: treat the
/// stored RGB as if it had been pre-multiplied by α, divide RGB by (α/255)
/// (saturating), then force α = 255. Fully-transparent pixels stay
/// transparent; pixels already at α = 255 (graticule / labels) are left
/// alone so we don't blow them out.
fn boost_trace_alpha(bytes: &mut [u8]) {
    for pixel in bytes.chunks_exact_mut(4) {
        let alpha = pixel[3];
        if alpha == 0 || alpha == 255 {
            continue;
        }
        let factor = 255.0 / alpha as f32;
        pixel[0] = ((pixel[0] as f32 * factor).min(255.0)) as u8;
        pixel[1] = ((pixel[1] as f32 * factor).min(255.0)) as u8;
        pixel[2] = ((pixel[2] as f32 * factor).min(255.0)) as u8;
        pixel[3] = 255;
    }
}

/// Overlay a more-legible graticule on a vectorscope image.
///
/// Two additions on top of what oximedia draws natively:
///
/// 1. **Enlarged SMPTE 75%-bars targets.** Oximedia's
///    `draw_vectorscope_graticule` places six filled 5×5 squares at the
///    color-primary angles (R at 104°, Y 168°, G 241°, C 284°, B 348°,
///    M 61°) on a 3/4-radius circle. At 192-px scope size those squares
///    are barely visible. We overlay a hollow 21×21 ring at each of the
///    same six positions using the target's channel color; hollow so the
///    actual trace continues to read through the target.
///
/// 2. **Skin-tone line ("I line").** Human flesh tones cluster along an
///    axis about 123° from the Cb axis. Colorists use this reference
///    line to check white-balance drift on faces — when skin points
///    stray away from the I line, the frame has a color cast. Oximedia
///    draws this at α=128 which our un-premultiply booster over-brightens
///    into a hard-to-read pale line; we redraw it at α=255 in a warm
///    skin tone so it always reads clearly.
///
/// Positions MUST mirror `oximedia_scopes::render::draw_vectorscope_graticule`
/// (center, max_radius = min(w,h)/2 − 10, 3/4 radius for 75% bars, 123°
/// skin axis) — a future oximedia upgrade that shifts geometry needs to
/// be caught in one place.
fn enhance_vectorscope_overlay(bytes: &mut [u8], width: u32, height: u32) {
    let cx = (width / 2) as i32;
    let cy = (height / 2) as i32;
    let max_radius = (width.min(height) / 2).saturating_sub(10) as f32;
    if max_radius <= 0.0 {
        return;
    }

    // (1) SMPTE 75% target rings — hollow so the trace shows through.
    let radius_75 = max_radius * 0.75;
    let half: i32 = 10;
    let targets: [(f32, [u8; 4]); 6] = [
        (104.0, [255, 0, 0, 255]),   // Red
        (168.0, [255, 255, 0, 255]), // Yellow
        (241.0, [0, 255, 0, 255]),   // Green
        (284.0, [0, 255, 255, 255]), // Cyan
        (348.0, [0, 0, 255, 255]),   // Blue
        (61.0, [255, 0, 255, 255]),  // Magenta
    ];
    for (angle_deg, color) in &targets {
        let rad = angle_deg.to_radians();
        let x = cx + (rad.cos() * radius_75) as i32;
        let y = cy - (rad.sin() * radius_75) as i32;
        draw_rect_outline(
            bytes,
            width,
            height,
            x - half,
            y - half,
            half * 2 + 1,
            *color,
        );
    }

    // (2) Skin-tone I-line: center outward at 123° in a warm tone.
    // Fully opaque so the un-premultiply booster in `boost_trace_alpha`
    // ignores it (α = 255 branch), preserving the intended skin color.
    let skin_rad = 123.0_f32.to_radians();
    let skin_x = cx + (skin_rad.cos() * max_radius) as i32;
    let skin_y = cy - (skin_rad.sin() * max_radius) as i32;
    draw_line(
        bytes,
        width,
        height,
        cx,
        cy,
        skin_x,
        skin_y,
        [255, 165, 120, 255],
    );
}

/// Stamp a square outline of `size × size` pixels at `(x0, y0)` into an RGBA8
/// buffer. Pixels outside `[0, width) × [0, height)` are silently skipped —
/// callers don't need to pre-clip.
fn draw_rect_outline(
    bytes: &mut [u8],
    width: u32,
    height: u32,
    x0: i32,
    y0: i32,
    size: i32,
    color: [u8; 4],
) {
    let w = width as i32;
    let h = height as i32;
    let put = |bytes: &mut [u8], px: i32, py: i32| {
        if px < 0 || py < 0 || px >= w || py >= h {
            return;
        }
        let idx = ((py as usize) * (width as usize) + (px as usize)) * 4;
        bytes[idx] = color[0];
        bytes[idx + 1] = color[1];
        bytes[idx + 2] = color[2];
        bytes[idx + 3] = color[3];
    };
    // Top + bottom edges (full width).
    for dx in 0..size {
        put(bytes, x0 + dx, y0);
        put(bytes, x0 + dx, y0 + size - 1);
    }
    // Left + right edges (excluding corners already stamped).
    for dy in 1..(size - 1) {
        put(bytes, x0, y0 + dy);
        put(bytes, x0 + size - 1, y0 + dy);
    }
}

/// Bresenham's line algorithm over an RGBA8 buffer. Draws a single-pixel
/// line from `(x0, y0)` to `(x1, y1)` in `color`. Pixels outside the frame
/// are silently clipped.
fn draw_line(
    bytes: &mut [u8],
    width: u32,
    height: u32,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    color: [u8; 4],
) {
    let w = width as i32;
    let h = height as i32;
    let dx = (x1 - x0).abs();
    let dy = -(y1 - y0).abs();
    let sx = if x0 < x1 { 1 } else { -1 };
    let sy = if y0 < y1 { 1 } else { -1 };
    let mut err = dx + dy;
    let mut x = x0;
    let mut y = y0;
    loop {
        if x >= 0 && y >= 0 && x < w && y < h {
            let idx = ((y as usize) * (width as usize) + (x as usize)) * 4;
            bytes[idx] = color[0];
            bytes[idx + 1] = color[1];
            bytes[idx + 2] = color[2];
            bytes[idx + 3] = color[3];
        }
        if x == x1 && y == y1 {
            break;
        }
        let e2 = 2 * err;
        if e2 >= dy {
            err += dy;
            x += sx;
        }
        if e2 <= dx {
            err += dx;
            y += sy;
        }
    }
}
