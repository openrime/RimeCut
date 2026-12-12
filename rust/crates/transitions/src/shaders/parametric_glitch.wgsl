// Ported from gl-transitions/parametric_glitch.glsl
// Author: Yoni Maltsman @friendlyspinach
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
// u.params[0] = ampx (default: 1.0)
// u.params[1] = ampy (default: 1.0)

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var fromColor: vec4f = getFromColor(uv);
  var toColor: vec4f = getToColor(uv);
  var r: f32 = fromColor.r;
  var g: f32 = fromColor.g;
  var b: f32 = fromColor.b;
  var sphere: f32 = r*r + g*g + b*b - 1.0; //3 to 1
  var spiralX: f32 = cos(sphere - uv.x/(u.progress + 0.01));
  var spiralY: f32 = sin(sphere - uv.y/(u.progress+0.01));
  var st: vec2f = uv;
  st.x = fract(u.params[0][0]*st.x*spiralX); //1 to 2
  st.y = fract(u.params[0][1]*st.y*spiralY);
  var diff: vec2f = uv - st;
  fromColor = getFromColor(uv + u.progress*diff);
  return mix(fromColor, toColor, u.progress);
}
