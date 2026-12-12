// Ported from gl-transitions/Radial.glsl
// Author: Xaychru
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
// u.params[0] = smoothness (default: 1.0)

// ported by gre from https://gist.github.com/Xaychru/ce1d48f0ce00bb379750

const PI: f32 = 3.141592653589;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let p = input.uv;
  var rp: vec2f = p*2.0-1.0;
  return mix(
    getToColor(p),
    getFromColor(p),
    smoothstep(0.0, u.params[0][0], atan2(rp.y, rp.x) - (u.progress-0.5) * PI * 2.5)
  );
}
