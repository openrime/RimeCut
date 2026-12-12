// Ported from gl-transitions/DoomScreenTransition.glsl
// Author: Zeh Fernando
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
// u.params[0] = amplitude (default: 2)
// u.params[1] = bars (default: 30)
// u.params[2] = dripScale (default: 0.5)
// u.params[3] = frequency (default: 0.5)
// u.params[4] = noise (default: 0.1)

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}

// Transition parameters --------

// Number of total i32(u.params[1])/columns

// Multiplier for speed ratio. 0 = no variation when going down, higher = some elements go much faster

// Further variations in speed. 0 = no u.params[4], 1 = super noisy (ignore u.params[3])

// Speed variation horizontally. the bigger the value, the shorter the waves

// How much the i32(u.params[1]) seem to "run" from the middle of the screen first (sticking to the sides). 0 = no drip, 1 = curved drip

// The code proper --------

fn rand(num: i32) -> f32 {
  return fract(glsl_mod(f32(num) * 67123.313, 12.0) * sin(f32(num) * 10.3) * cos(f32(num)));
}

fn wave(num: i32) -> f32 {
  var fnVal: f32 = f32(num) * u.params[0][3] * 0.1 * f32(i32(u.params[0][1]));
  return cos(fnVal * 0.5) * cos(fnVal * 0.13) * sin((fnVal+10.0) * 0.3) / 2.0 + 0.5;
}

fn drip(num: i32) -> f32 {
  return sin(f32(num) / f32(i32(u.params[0][1]) - 1) * 3.141592) * u.params[0][2];
}

fn pos(num: i32) -> f32 {
  let wave_val = wave(num);
  let noise_mix = select(wave_val, mix(wave_val, rand(num), u.params[1][0]), u.params[1][0] != 0.0);
  let drip_val = select(0.0, drip(num), u.params[0][2] != 0.0);
  return noise_mix + drip_val;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var bar: i32 = i32(uv.x * (f32(i32(u.params[0][1]))));
  var scale: f32 = 1.0 + pos(bar) * u.params[0][0];
  var phase: f32 = u.progress * scale;
  var posY: f32 = uv.y / vec2f(1.0).y;
  var pFrom: vec2f = vec2f(uv.x, uv.y + mix(0.0, vec2f(1.0).y, phase)) / vec2f(1.0).xy;
  var pTo: vec2f = uv.xy / vec2f(1.0).xy;
  var fromCol: vec4f = getFromColor(pFrom);
  var toCol: vec4f = getToColor(pTo);

  // Finally, apply the color
  if (phase + posY < 1.0) {
    return fromCol;
  } else {
    return toCol;
  }
}
