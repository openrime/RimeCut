// Ported from gl-transitions/TVStatic.glsl
// Author: Brandon Anzaldi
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
// u.params[0] = offset (default: 0.05)

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}

// Pseudo-random noise function
// http://byteblacksmith.com/improvements-to-the-canonical-one-liner-glsl-rand-for-opengl-es-2-0/
fn noise(co: vec2f) -> f32 {
    var a: f32 = 12.9898;
    var b: f32 = 78.233;
    var c: f32 = 43758.5453;
    var dt: f32 = dot(co.xy * u.progress, vec2f(a, b));
    var sn: f32 = glsl_mod(dt, 3.14);
    return fract(sin(sn) * c);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  if (u.progress < u.params[0][0]) {
    return getFromColor(p);
  } else if (u.progress > (1.0 - u.params[0][0])) {
    return getToColor(p);
  } else {
    return vec4f(vec3f(noise(p)), 1.0);
  }
}
