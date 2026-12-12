// Ported from gl-transitions/ZoomInCircles.glsl
// Author: dycm8009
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

fn zoom(uv: vec2f, amount: f32) -> vec2f {
  return 0.5 + ((uv - 0.5) * amount);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var uv: vec2f = input.uv;
    let ratio2 = vec2f(1.0, 1.0 / u.ratio);
  var r: vec2f = 2.0 * ((vec2f(uv.xy) - 0.5) * ratio2);
  var pro: f32 = u.progress / 0.8;
  var z: f32 = pro * 0.2;
  var t: f32 = 0.0;
  if (pro > 1.0) {
    z = 0.2 + (pro - 1.0) * 5.0;
    t = clamp((u.progress - 0.8) / 0.07, 0.0, 1.0);
  }
  if (length(r) < 0.5+z) {
    // uv = zoom(uv, 0.9 - 0.1 * pro);
  }
  else if (length(r) < 0.8+z*1.5) {
    uv = zoom(uv, 1.0 - 0.15 * pro);
    t = t * 0.5;
  }
  else if (length(r) < 1.2+z*2.5) {
    uv = zoom(uv, 1.0 - 0.2 * pro);
    t = t * 0.2;
  }
  else {
    uv = zoom(uv, 1.0 - 0.25 * pro);
  }
  return mix(getFromColor(uv), getToColor(uv), t);
}
