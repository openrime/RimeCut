// Ported from gl-transitions/windowblinds.glsl
// Author: Fabien Benetou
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

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var t: f32 = u.progress;
  
  if (glsl_mod(floor(uv.y*100.0*u.progress),2.0)==0.0) {
    t*=2.0-0.5;
  }
  
  return mix(
    getFromColor(uv),
    getToColor(uv),
    mix(t, u.progress, smoothstep(0.8, 1.0, u.progress))
  );
}
