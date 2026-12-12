// Ported from gl-transitions/DirectionalScaled.glsl
// Author: Thibaut Foussard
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
// u.params[0..1] = direction (default: vec2(0.0, 1.0))
// u.params[2] = scale (default: .7)

// based on Directional transition by Gaëtan Renaudeau
// https://gl-transitions.com/editor/Directional

const PI: f32 = 3.14159265358979;

fn parabola(x: f32) -> f32 {
  var y: f32 = pow(sin(x * PI), 1.0);
  return y;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var easedProgress: f32 = pow(sin(u.progress  * PI / 2.0), 3.0);
  var p: vec2f = uv + easedProgress * sign(vec2f(u.params[0][0], u.params[0][1]));
  var f: vec2f = fract(p);
  
  var s: f32 = 1.0- (1.0- (1.0/ u.params[0][2])) * parabola(u.progress);
  f = (f - 0.5) * s  + 0.5;
  
  var mixer: f32 = step(0.0, p.y) * step(p.y, 1.0) * step(0.0, p.x) * step(p.x, 1.0);
  var col: vec4f = mix(getToColor(f), getFromColor(f), mixer);
  
  var border: f32 = step(0.0, f.x) * step(0.0, (1.0- f.x)) * step(0.0, f.y) * step(0.0, 1.0- f.y);
  col *= border;
  
  return col;
}
