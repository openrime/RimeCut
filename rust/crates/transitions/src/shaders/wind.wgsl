// Ported from gl-transitions/wind.glsl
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
// u.params[0] = reversed (default: false)
// u.params[1] = size (default: 0.2)

// Custom parameters

fn rand(co: vec2f) -> f32 {
  return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var x: f32 = select(uv.x, 1.0- uv.x, (u.params[0][0] > 0.5));
  var r: f32 = rand(vec2f(0, uv.y));
  var m: f32 = smoothstep(0.0, -u.params[0][1], x*(1.0-u.params[0][1]) + u.params[0][1]*r - (u.progress * (1.0 + u.params[0][1])));
  return mix(
    getFromColor(uv),
    getToColor(uv),
    m
  );
}
