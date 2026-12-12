// Ported from gl-transitions/RectangleCrop.glsl
// Author: martiniti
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
// u.params[0..3] = bgcolor (default: vec4(0.0, 0.0, 0.0, 1.0))

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  
  var s: f32 = pow(2.0 * abs(u.progress - 0.5), 3.0);
              
  var q: vec2f = uv.xy / vec2f(1.0).xy;
  
  // bottom-left
  var bl: vec2f = step(vec2f(1.0 - 2.0*abs(u.progress - 0.5)), q + 0.25);
  
  // top-right
  var tr: vec2f = step(vec2f(1.0 - 2.0*abs(u.progress - 0.5)), 1.25 - q);
  
  var dist: f32 = length(1.0 - bl.x * bl.y * tr.x * tr.y);
  
  return mix(
    select(getToColor(uv), getFromColor(uv), u.progress < 0.5),
    vec4f(u.params[0][0], u.params[0][1], u.params[0][2], u.params[0][3]),
    step(s, dist)
  );
  
}
