// Ported from gl-transitions/fadecolor.glsl
// Author: gre
// License: MIT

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
// Params mapping (sorted alphabetically):
// u.params[0..2] = color (default: vec3(0.0))
// u.params[3] = colorPhase (default: 0.4 ; // if 0.0, there is no black phase, if 0.9, the black phase is very important)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  return mix(
    mix(vec4f(vec3f(u.params[0][0], u.params[0][1], u.params[0][2]), 1.0), getFromColor(uv), smoothstep(1.0-u.params[0][3], 0.0, u.progress)),
    mix(vec4f(vec3f(u.params[0][0], u.params[0][1], u.params[0][2]), 1.0), getToColor(uv), smoothstep(    u.params[0][3], 1.0, u.progress)),
    u.progress);
}
