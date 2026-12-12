// Ported from gl-transitions/crosshatch.glsl
// Author: pthrasher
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
// u.params[0..1] = center (default: vec2(0.5))
// u.params[2] = fadeEdge (default: 0.1)
// u.params[3] = threshold (default: 3.0)

// adapted by gre from https://gist.github.com/pthrasher/04fd9a7de4012cbb03f6

fn rand(co: vec2f) -> f32 {
  return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var dist: f32 = distance(vec2f(u.params[0][0], u.params[0][1]), p) / u.params[0][3];
  var r: f32 = u.progress - min(rand(vec2f(p.y, 0.0)), rand(vec2f(0.0, p.x)));
  return mix(getFromColor(p), getToColor(p), mix(0.0, mix(step(dist, r), 1.0, smoothstep(1.0-u.params[0][2], 1.0, u.progress)), smoothstep(0.0, u.params[0][2], u.progress)));    
}
