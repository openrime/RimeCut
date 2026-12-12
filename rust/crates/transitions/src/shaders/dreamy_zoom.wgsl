// Ported from gl-transitions/DreamyZoom.glsl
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
// u.params[0] = rotation (default: 6)
// u.params[1] = scale (default: 1.2)

// Definitions --------
const DEG2RAD: f32 = 0.03926990816987241548078304229099; // 1/180*PI

// Transition parameters --------

// In degrees

// Multiplier

// The code proper --------

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  // Massage parameters
  var phase: f32 = select((u.progress - 0.5) * 2.0, u.progress * 2.0, u.progress < 0.5);
  var angleOffset: f32 = select(mix(-u.params[0][0] * DEG2RAD, 0.0, phase), mix(0.0, u.params[0][0] * DEG2RAD, phase), u.progress < 0.5);
  var newScale: f32 = select(mix(u.params[0][1], 1.0, phase), mix(1.0, u.params[0][1], phase), u.progress < 0.5);
  
  var center: vec2f = vec2f(0, 0);

  // Calculate the source point
  var assumedCenter: vec2f = vec2f(0.5, 0.5);
  var p: vec2f = (uv.xy - vec2f(0.5, 0.5)) / newScale * vec2f(u.ratio, 1.0);

  // This can probably be optimized (with distance())
  var angle: f32 = atan2(p.y, p.x) + angleOffset;
  var dist: f32 = distance(center, p);
  p.x = cos(angle) * dist / u.ratio + 0.5;
  p.y = sin(angle) * dist + 0.5;
  var c: vec4f = select(getToColor(p), getFromColor(p), u.progress < 0.5);

  // Finally, apply the color
  return c + select(mix(1.0, 0.0, phase), mix(0.0, 1.0, phase), u.progress < 0.5);
}
