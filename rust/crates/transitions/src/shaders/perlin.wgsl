// Ported from gl-transitions/perlin.glsl
// Author: Rich Harris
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
// u.params[0] = scale (default: 4.0)
// u.params[1] = seed (default: 12.9898)
// u.params[2] = smoothness (default: 0.01)

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn random(co: vec2f) -> f32 {
    var a: f32 = u.params[0][1];
    var b: f32 = 78.233;
    var c: f32 = 43758.5453;
    var dt: f32 = dot(co.xy ,vec2f(a,b));
    var sn: f32 = glsl_mod(dt,3.14);
    return fract(sin(sn) * c);
}

fn noise(st: vec2f) -> f32 {
    var i: vec2f = floor(st);
    var f: vec2f = fract(st);

    var a: f32 = random(i);
    var b: f32 = random(i + vec2f(1.0, 0.0));
    var c: f32 = random(i + vec2f(0.0, 1.0));
    var d: f32 = random(i + vec2f(1.0, 1.0));

    var uu: vec2f = f*f*(3.0-2.0*f);

    return mix(a, b, uu.x) +
            (c - a)* uu.y * (1.0 - uu.x) +
            (d - b) * uu.x * uu.y;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var fromColor: vec4f = getFromColor(uv);
  var toColor: vec4f = getToColor(uv);
  var n: f32 = noise(uv * u.params[0][0]);

  var p: f32 = mix(-u.params[0][2], 1.0 + u.params[0][2], u.progress);
  var lower: f32 = p - u.params[0][2];
  var higher: f32 = p + u.params[0][2];

  var q: f32 = smoothstep(lower, higher, n);

  return mix(
    fromColor,
    toColor,
    1.0 - q
  );
}
