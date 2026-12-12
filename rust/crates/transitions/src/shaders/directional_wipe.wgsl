struct TransitionUniforms {
    resolution: vec2f,
    progress: f32,
    ratio: f32,
    params: array<vec4f, 4>,
}

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
}

@group(0) @binding(0) var<uniform> u: TransitionUniforms;
@group(1) @binding(0) var from_tex: texture_2d<f32>;
@group(1) @binding(1) var to_tex: texture_2d<f32>;
@group(1) @binding(2) var tex_sampler: sampler;

fn getFromColor(uv: vec2f) -> vec4f {
    return textureSample(from_tex, tex_sampler, uv);
}

fn getToColor(uv: vec2f) -> vec4f {
    return textureSample(to_tex, tex_sampler, uv);
}

// params[0] = direction_x (default 1.0)
// params[1] = direction_y (default -1.0)
// params[2] = smoothness (default 0.5)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    let direction = normalize(vec2f(u.params[0][0], u.params[0][1]));
    let smoothness = u.params[0][2];

    let v = dot(uv, direction);
    let m = smoothstep(-smoothness, 0.0, v - (u.progress * (1.0 + smoothness)));

    return mix(getToColor(uv), getFromColor(uv), m);
}
