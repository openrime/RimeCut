// Ported from gl-transitions/fadegrayscale.glsl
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
// u.params[0] = intensity (default: 0.3; // if 0.0, the image directly turn grayscale, if 0.9, the grayscale transition phase is very important)

fn grayscale(color: vec3f) -> vec3f {
  return vec3f(0.2126*color.r + 0.7152*color.g + 0.0722*color.b);
}
 
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var fc: vec4f = getFromColor(uv);
  var tc: vec4f = getToColor(uv);
  return mix(
    mix(vec4f(grayscale(fc.rgb), 1.0), fc, smoothstep(1.0-u.params[0][0], 0.0, u.progress)),
    mix(vec4f(grayscale(tc.rgb), 1.0), tc, smoothstep(    u.params[0][0], 1.0, u.progress)),
    u.progress);
}
