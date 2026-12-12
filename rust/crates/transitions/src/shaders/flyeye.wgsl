// Ported from gl-transitions/flyeye.glsl
// Author: gre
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
// u.params[0] = colorSeparation (default: 0.3)
// u.params[1] = size (default: 0.04)
// u.params[2] = zoom (default: 50.0)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var inv: f32 = 1.0- u.progress;
  var disp: vec2f = u.params[0][1]*vec2f(cos(u.params[0][2]*p.x), sin(u.params[0][2]*p.y));
  var texTo: vec4f = getToColor(p + inv*disp);
  var texFrom: vec4f = vec4f(
    getFromColor(p + u.progress*disp*(1.0 - u.params[0][0])).r,
    getFromColor(p + u.progress*disp).g,
    getFromColor(p + u.progress*disp*(1.0 + u.params[0][0])).b,
    1.0);
  return texTo*u.progress + texFrom*inv;
}
