// Ported from gl-transitions/directionalwarp.glsl
// Author: pschroen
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
// u.params[0..1] = direction (default: vec2(-1.0, 1.0))
// u.params[2] = smoothness (default: 0.1)

const center: vec2f = vec2f(0.5, 0.5);

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var v: vec2f = normalize(vec2f(u.params[0][0], u.params[0][1]));
  v /= abs(v.x) + abs(v.y);
  var d: f32 = v.x * center.x + v.y * center.y;
  var m: f32 = 1.0 - smoothstep(-u.params[0][2], 0.0, v.x * uv.x + v.y * uv.y - (d - 0.5 + u.progress * (1.0 + u.params[0][2])));
  return mix(getFromColor((uv - 0.5) * (1.0 - m) + 0.5), getToColor((uv - 0.5) * m + 0.5), m);
}
