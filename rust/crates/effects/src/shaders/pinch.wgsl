// Ported from ISF concept: Pinch distortion
// Credit: VIDVOX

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
// u.params[0] = amount
// u.params[1] = centerX
// u.params[2] = centerY
// u.params[3] = radius

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let center = vec2f(u.params[0][1], u.params[0][2]);
    let amount = u.params[0][0];
    let radius = u.params[0][3];

    let aspect = u.resolution.x / u.resolution.y;
    var coord = uv - center;
    coord.x *= aspect;

    let dist = length(coord);
    let rad = radius * max(aspect, 1.0);

    var result_uv = uv;
    if (dist < rad && dist > 0.0) {
        let percent = dist / rad;
        let pinch = pow(percent, 1.0 / max(1.0 - amount, 0.01));
        let new_coord = normalize(coord) * pinch * rad;
        var final_coord = new_coord;
        final_coord.x /= aspect;
        result_uv = final_coord + center;
    }
    return textureSample(input_texture, input_sampler, result_uv);
}
