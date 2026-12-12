// Ported from gl-transitions/ColourDistance.glsl
// Author: P-Seebauer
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
// u.params[0] = power (default: 5.0)

// ported by gre from https://gist.github.com/P-Seebauer/2a5fa2f77c883dd661f9

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var fTex: vec4f = getFromColor(p);
  var tTex: vec4f = getToColor(p);
  var m: f32 = step(distance(fTex, tTex), u.progress);
  return mix(
    mix(fTex, tTex, m),
    tTex,
    pow(u.progress, u.params[0][0])
  );
}
