// Ported from gl-transitions/StaticFade.glsl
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
// u.params[0] = n_noise_pixels (default: 200.0)
// u.params[1] = static_luminosity (default: 0.8)

fn rnd(st: vec2f) -> f32 {
    return fract(sin(dot(st.xy,
                         vec2f(10.5302340293,70.23492931)))*
        12345.5453123);
}

fn staticNoise(st: vec2f, offset: f32, luminosity: f32) -> vec4f {
  var staticR: f32 = luminosity * rnd(st * vec2f(offset * 2.0, offset * 3.0));
  var staticG: f32 = luminosity * rnd(st * vec2f(offset * 3.0, offset * 5.0));
  var staticB: f32 = luminosity * rnd(st * vec2f(offset * 5.0, offset * 7.0));
  return vec4f(staticR, staticG, staticB, 1.0);
}

fn staticIntensity(t: f32) -> f32 {
  var transitionProgress: f32 = abs(2.0*(t-0.5));
  var transformedThreshold: f32 = 1.2*(1.0 - transitionProgress)-0.1;
  return min(1.0, transformedThreshold);
}
  
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;

  var baseMix: f32 = step(0.5, u.progress);
  var transitionMix: vec4f = mix(
    getFromColor(uv),
    getToColor(uv),
    baseMix
  );
  
  var uvStatic: vec2f = floor(uv * u.params[0][0])/u.params[0][0];
  
  var staticColor: vec4f = staticNoise(uvStatic, u.progress, u.params[0][1]);

  var staticThresh: f32 = staticIntensity(u.progress);
  var staticMix: f32 = step(rnd(uvStatic), staticThresh);

  return mix(transitionMix, staticColor, staticMix);
}
