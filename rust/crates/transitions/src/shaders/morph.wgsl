// Ported from gl-transitions/morph.glsl
// Author: paniq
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
// u.params[0] = strength (default: 0.1)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var ca: vec4f = getFromColor(p);
  var cb: vec4f = getToColor(p);
  
  var oa: vec2f = (((ca.rg+ca.b)*0.5)*2.0-1.0);
  var ob: vec2f = (((cb.rg+cb.b)*0.5)*2.0-1.0);
  var oc: vec2f = mix(oa,ob,0.5)*u.params[0][0];
  
  var w0: f32 = u.progress;
  var w1: f32 = 1.0-w0;
  return mix(getFromColor(p+oc*w0), getToColor(p-oc*w1), u.progress);
}
