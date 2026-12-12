// Ported from gl-transitions/static_wipe.glsl
// Author: Ben Lucas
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
// u.params[0] = u_max_static_span (default: 0.5)
// u.params[1] = u_transitionUpToDown (default: true)

const PI: f32 = 3.14159265359;

fn rnd(st: vec2f) -> f32 {
    return fract(sin(dot(st.xy,
                         vec2f(10,70)))*
        12345.5453123);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  

  var span: f32 = u.params[0][0]*pow(sin(PI*u.progress),0.5);
  
  var transitionEdge: f32 = select(uv.y, 1.0-uv.y, (u.params[0][1] > 0.5));
  var mixRatio: f32 = 1.0 - step(u.progress, transitionEdge);

  var transitionMix: vec4f = mix(
    getFromColor(uv),
    getToColor(uv),
    mixRatio
  );
  
  var noiseEnvelope: f32 = smoothstep(u.progress-span, u.progress, transitionEdge) * (1.0 - smoothstep(u.progress, u.progress + span, transitionEdge));
  var noise: vec4f = vec4f(vec3f(rnd(uv*(1.0+u.progress))), 1.0);
  

  return mix(transitionMix, noise, noiseEnvelope);
}
