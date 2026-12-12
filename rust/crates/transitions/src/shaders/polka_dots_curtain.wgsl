// Ported from gl-transitions/PolkaDotsCurtain.glsl
// Author: bobylito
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
// u.params[0..1] = center (default: vec2(0, 0))
// u.params[2] = dots (default: 20.0)

const SQRT_2: f32 = 1.414213562373;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var nextImage: bool = distance(fract(uv * u.params[0][2]), vec2f(0.5, 0.5)) < ( u.progress / distance(uv, vec2f(u.params[0][0], u.params[0][1])));
  return select(getFromColor(uv), getToColor(uv), nextImage);
}
