// Ported from gl-transitions/colorphase.glsl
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
// u.params[0..3] = fromStep (default: vec4(0.0, 0.2, 0.4, 0.0))
// u.params[4..7] = toStep (default: vec4(0.6, 0.8, 1.0, 1.0))

// Usage: vec4f(u.params[0], u.params[1], u.params[2], u.params[3]) and vec4f(u.params[4], u.params[5], u.params[6], u.params[7]) must be in [0.0, 1.0] range 
// and all(vec4f(u.params[0], u.params[1], u.params[2], u.params[3])) must be < all(vec4f(u.params[4], u.params[5], u.params[6], u.params[7]))

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var a: vec4f = getFromColor(uv);
  var b: vec4f = getToColor(uv);
  return mix(a, b, smoothstep(vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]), vec4f(u.params[1][0], u.params[1][1], u.params[1][2], u.params[1][3]), vec4f(u.progress)));
}
