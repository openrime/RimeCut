// Ported from gl-transitions/SimpleZoom.glsl
// Author: 0gust1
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
// u.params[0] = zoom_quickness (default: 0.8)

fn zoom(uv: vec2f, amount: f32) -> vec2f {
  return 0.5 + ((uv - 0.5) * (1.0-amount));	
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var nQuick: f32 = clamp(u.params[0][0],0.2,1.0);
  return mix(
    getFromColor(zoom(uv, smoothstep(0.0, nQuick, u.progress))),
    getToColor(uv),
   smoothstep(nQuick-0.2, 1.0, u.progress)
  );
}
