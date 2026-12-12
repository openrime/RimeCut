// Ported from gl-transitions/squeeze.glsl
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
// u.params[0] = colorSeparation (default: 0.04)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var y: f32 = 0.5 + (uv.y-0.5) / (1.0-u.progress);
  var fp: vec2f = vec2f(uv.x, y);
  var off: vec2f = u.progress * vec2f(0.0, u.params[0][0]);
  let to_col = getToColor(uv);
  var c: vec4f = getFromColor(fp);
  var cn: vec4f = getFromColor(fp - off);
  var cp: vec4f = getFromColor(fp + off);
  if (y < 0.0 || y > 1.0) {
     return to_col;
  }
  else {
    return vec4f(cn.r, c.g, cp.b, c.a);
  }
}
