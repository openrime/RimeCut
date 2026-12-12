// Ported from gl-transitions/ButterflyWaveScrawler.glsl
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
// u.params[0] = amplitude (default: 1.0)
// u.params[1] = colorSeparation (default: 0.3)
// u.params[2] = waves (default: 30.0)

const PI: f32 = 3.14159265358979323846264;
fn compute(p: vec2f, progress_val: f32, center: vec2f) -> f32 {
var o: vec2f = p*sin(progress_val * u.params[0][0])-center;
var h: vec2f = vec2f(1.0, 0.0);
var theta: f32 = acos(dot(o, h)) * u.params[0][2];
var s: f32 = sin((2.0*theta - PI) / 24.0);
var s2: f32 = s * s;
return (exp(cos(theta)) - 2.0*cos(4.0*theta) + s2 * s2 * s) / 10.0;
}
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  if (u.progress <= 0.0) { return getFromColor(uv); }
  if (u.progress >= 1.0) { return getToColor(uv); }
  var p: vec2f = uv;
  var inv: f32 = 1.0- u.progress;
  var disp: f32 = compute(p, u.progress, vec2f(0.5, 0.5));
  var texTo: vec4f = getToColor(p + inv*disp);
  var texFrom: vec4f = vec4f(
    getFromColor(p + u.progress*disp*(1.0 - u.params[0][1])).r,
    getFromColor(p + u.progress*disp).g,
    getFromColor(p + u.progress*disp*(1.0 + u.params[0][1])).b,
    1.0);
  return texTo*u.progress + texFrom*inv;
}
