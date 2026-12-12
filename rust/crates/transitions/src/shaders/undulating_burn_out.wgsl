// Ported from gl-transitions/undulatingBurnOut.glsl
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
// u.params[2..4] = color (default: vec3(0.0))
// u.params[5] = smoothness (default: 0.03)

// adapted by gre from https://gist.github.com/pthrasher/8e6226b215548ba12734

const M_PI: f32 = 3.14159265358979323846;

fn quadraticInOut(t: f32) -> f32 {
  var p: f32 = 2.0 * t * t;
  return select(-p + (4.0 * t) - 1.0, p, t < 0.5);
}

fn getGradient(r: f32, dist: f32) -> f32 {
  var d: f32 = r - dist;
  return mix(
    smoothstep(-u.params[1][1], 0.0, r - dist * (1.0 + u.params[1][1])),
    -1.0 - step(0.005, d),
    step(-0.005, d) * step(d, 0.01)
  );
}

fn getWave(p: vec2f) -> f32 {
  var _p: vec2f = p - vec2f(u.params[0][0], u.params[0][1]); // offset from vec2f(u.params[0][0], u.params[0][1])
  var rads: f32 = atan2(_p.y, _p.x);
  var degs: f32 = degrees(rads) + 180.0;
  var range: vec2f = vec2f(0.0, M_PI * 30.0);
  var domain: vec2f = vec2f(0.0, 360.0);
  var ratio: f32 = (M_PI * 30.0) / 360.0;
  degs = degs * ratio;
  var x: f32 = u.progress;
  var magnitude: f32 = mix(0.02, 0.09, smoothstep(0.0, 1.0, x));
  var offset: f32 = mix(40.0, 30.0, smoothstep(0.0, 1.0, x));
  var ease_degs: f32 = quadraticInOut(sin(degs));
  var deg_wave_pos: f32 = (ease_degs * magnitude) * sin(x * offset);
  return x + deg_wave_pos;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var dist: f32 = distance(vec2f(u.params[0][0], u.params[0][1]), p);
  var m: f32 = getGradient(getWave(p), dist);
  var cfrom: vec4f = getFromColor(p);
  var cto: vec4f = getToColor(p);
  return mix(mix(cfrom, cto, m), mix(cfrom, vec4f(vec3f(u.params[0][2], u.params[0][3], u.params[1][0]), 1.0), 0.75), step(m, -2.0));
}
