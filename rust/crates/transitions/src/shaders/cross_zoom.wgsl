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

// params[0] = strength (default 0.4)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    let strength = u.params[0][0];
    let progress = u.progress;
    let center = vec2f(0.5, 0.5);

    let dissolve = 4.0 * progress * (1.0 - progress);

    let zoom_from = 1.0 - smoothstep(0.0, 0.5, progress) * strength;
    let zoom_to = 1.0 - (1.0 - smoothstep(0.5, 1.0, progress)) * strength;

    let uv_from = (uv - center) / zoom_from + center;
    let uv_to = (uv - center) / zoom_to + center;

    let from_color = getFromColor(uv_from);
    let to_color = getToColor(uv_to);

    return mix(from_color, to_color, dissolve);
}
