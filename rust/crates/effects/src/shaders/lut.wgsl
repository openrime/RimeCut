// LUT (Look-Up Table) color grading
// Auto-detects format: Hald CLUT vs tile-based square LUT
// Hald CLUT: linear scan of 3D cube (index = b*N²+g*N+r)
// Square LUT: tile grid (R→x, G→y within tile, B→tile index)

struct EffectUniforms {
    resolution: vec2f,
    time: f32,
    _pad: f32,
    params: array<vec4f, 8>,
}

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

@group(0) @binding(0) var input_texture: texture_2d<f32>;
@group(0) @binding(1) var input_sampler: sampler;
@group(1) @binding(0) var<uniform> u: EffectUniforms;
@group(2) @binding(0) var lut_texture: texture_2d<f32>;
@group(2) @binding(1) var lut_sampler: sampler;

// Params mapping (sorted alphabetically):
// u.params[0] = intensity

fn tile_lookup(color: vec3f, cube: f32, tex_size: vec2f) -> vec3f {
    let m = cube - 1.0;
    let b = color.b * m;
    let b0 = floor(b);
    let b1 = min(ceil(b), m);
    let bf = b - b0;
    let tpr = tex_size.x / cube;

    let t0 = vec2f((b0 % tpr) * cube, floor(b0 / tpr) * cube);
    let uv0 = (t0 + vec2f(color.r, color.g) * m + vec2f(0.5)) / tex_size;
    let c0 = textureSampleLevel(lut_texture, lut_sampler, uv0, 0.0).rgb;

    let t1 = vec2f((b1 % tpr) * cube, floor(b1 / tpr) * cube);
    let uv1 = (t1 + vec2f(color.r, color.g) * m + vec2f(0.5)) / tex_size;
    let c1 = textureSampleLevel(lut_texture, lut_sampler, uv1, 0.0).rgb;

    return mix(c0, c1, bf);
}

fn hald_lookup(color: vec3f, cube: f32, tex_size: vec2f) -> vec3f {
    let m = cube - 1.0;
    let r = color.r * m;
    let g = color.g * m;
    let b = color.b * m;

    let b0 = floor(b);
    let b1 = min(ceil(b), m);
    let bf = b - b0;

    let idx0 = b0 * cube * cube + floor(g) * cube + floor(r);
    let uv0 = (vec2f(idx0 % tex_size.x, floor(idx0 / tex_size.x)) + vec2f(0.5)) / tex_size;
    let c0 = textureSampleLevel(lut_texture, lut_sampler, uv0, 0.0).rgb;

    let idx1 = b1 * cube * cube + floor(g) * cube + floor(r);
    let uv1 = (vec2f(idx1 % tex_size.x, floor(idx1 / tex_size.x)) + vec2f(0.5)) / tex_size;
    let c1 = textureSampleLevel(lut_texture, lut_sampler, uv1, 0.0).rgb;

    return mix(c0, c1, bf);
}

fn is_hald_clut(w: f32) -> bool {
    // Hald CLUT level L: width = L³. Common levels: 12→1728, 16→4096
    // 512 = 8³ is ambiguous (could be either format), default to square/tile
    // Width > 512 and width == L³ for integer L → Hald CLUT
    if (w <= 512.0) {
        return false;
    }
    let l = round(pow(w, 1.0 / 3.0));
    return abs(l * l * l - w) < 0.5;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let color = textureSample(input_texture, input_sampler, input.tex_coord);
    let intensity = u.params[0][0];

    let tex_size = vec2f(textureDimensions(lut_texture));
    let total = tex_size.x * tex_size.y;
    let cube = round(pow(total, 1.0 / 3.0));
    let clamped = clamp(color.rgb, vec3f(0.0), vec3f(1.0));

    var graded: vec3f;
    if (is_hald_clut(tex_size.x)) {
        graded = hald_lookup(clamped, cube, tex_size);
    } else {
        graded = tile_lookup(clamped, cube, tex_size);
    }
    return vec4f(mix(color.rgb, graded, intensity), color.a);
}
