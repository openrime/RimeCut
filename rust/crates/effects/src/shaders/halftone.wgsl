// Halftone dot effect
// Credit: hand-written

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

// Params mapping (sorted alphabetically):
// u.params[0] = dotSize
// u.params[1] = scale

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let dotSize = max(u.params[0][0], 1.0);
    let scale = max(u.params[0][1], 0.1);

    let pixel = input.position.xy;
    let cell = floor(pixel / (dotSize * scale));
    let cell_center = (cell + 0.5) * dotSize * scale;
    let cell_uv = cell_center / u.resolution;

    let color = textureSample(input_texture, input_sampler, cell_uv);
    let luma = dot(color.rgb, vec3f(0.299, 0.587, 0.114));

    let dist = length(pixel - cell_center) / (dotSize * scale * 0.5);
    let radius = sqrt(1.0 - luma);
    let dot_val = step(dist, radius);

    return vec4f(color.rgb * dot_val, color.a);
}
