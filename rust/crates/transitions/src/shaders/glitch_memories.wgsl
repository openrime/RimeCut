// Ported from gl-transitions/GlitchMemories.glsl
// Author: Gunnar Roth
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

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var block: vec2f = floor(p.xy / vec2f(16));
  var uv_noise: vec2f = block / vec2f(64);
  uv_noise += floor(vec2f(u.progress) * vec2f(1200.0, 3500.0)) / vec2f(64);
  var dist: vec2f = select(vec2f(0.0), (fract(uv_noise) - 0.5) * 0.3 * (1.0 - u.progress), u.progress > 0.0);
  var red: vec2f = p + dist * 0.2;
  var green: vec2f = p + dist * 0.3;
  var blue: vec2f = p + dist * 0.5;

  return vec4f(mix(getFromColor(red), getToColor(red), u.progress).r, mix(getFromColor(green), getToColor(green), u.progress).g, mix(getFromColor(blue), getToColor(blue), u.progress).b, 1.0);
}
