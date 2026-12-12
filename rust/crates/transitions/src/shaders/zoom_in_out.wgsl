// Ported from gl-transitions/zoomInOut.glsl
// Author: OllyOllyOlly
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
fn zoom(uv: vec2f, amount: f32) -> vec2f {
  return 0.5 + ((uv - 0.5) * (1.0 - amount));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var zoomFrom: f32 = smoothstep(0.0, 1.0, u.progress * 2.0);
  var zoomTo: f32 = smoothstep(0.0, 1.0, (1.0 - u.progress) * 2.0);
  var crossfade: f32 = smoothstep(0.4, 0.6, u.progress);
  return mix(
    getFromColor(zoom(uv, zoomFrom)),
    getToColor(zoom(uv, zoomTo)),
    crossfade
  );
}
