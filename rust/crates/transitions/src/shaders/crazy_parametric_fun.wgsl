// Ported from gl-transitions/CrazyParametricFun.glsl
// Author: mandubian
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
// u.params[0] = a (default: 4)
// u.params[1] = amplitude (default: 120)
// u.params[2] = b (default: 1)
// u.params[3] = smoothness (default: 0.1)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var p: vec2f = uv.xy / vec2f(1.0).xy;
  var dir: vec2f = p - vec2f(0.5);
  var dist: f32 = length(dir);
  var x: f32 = (u.params[0][0] - u.params[0][2]) * cos(u.progress) + u.params[0][2] * cos(u.progress * ((u.params[0][0] / u.params[0][2]) - 1.0) );
  var y: f32 = (u.params[0][0] - u.params[0][2]) * sin(u.progress) - u.params[0][2] * sin(u.progress * ((u.params[0][0] / u.params[0][2]) - 1.0));
  var offset: vec2f = dir * vec2f(sin(u.progress  * dist * u.params[0][1] * x), sin(u.progress * dist * u.params[0][1] * y)) / u.params[0][3];
  return mix(getFromColor(p + offset), getToColor(p), smoothstep(0.2, 1.0, u.progress));
}
