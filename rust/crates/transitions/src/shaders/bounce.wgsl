// Ported from gl-transitions/Bounce.glsl
// Author: Adrian Purser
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
// u.params[0] = bounces (default: 3.0)
// u.params[1..4] = shadow_colour (default: vec4(0.,0.,0.,.6))
// u.params[5] = shadow_height (default: 0.075)

const PI: f32 = 3.14159265358;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var time: f32 = u.progress;
  var stime: f32 = sin(time * PI / 2.0);
  var phase: f32 = time * PI * u.params[0][0];
  var y: f32 = (abs(cos(phase))) * (1.0 - stime);
  var d: f32 = uv.y - y;
  return mix(
    mix(
      getToColor(uv),
      vec4f(u.params[0][1], u.params[0][2], u.params[0][3], u.params[1][0]),
      step(d, u.params[1][1]) * (1.0- mix(
        ((d / u.params[1][1]) * vec4f(u.params[0][1], u.params[0][2], u.params[0][3], u.params[1][0]).a) + (1.0 - vec4f(u.params[0][1], u.params[0][2], u.params[0][3], u.params[1][0]).a),
        1.0,
        smoothstep(0.95, 1.0, u.progress) // fade-out the shadow at the end
      ))
    ),
    getFromColor(vec2f(uv.x, uv.y + (1.0 - y))),
    step(d, 0.0)
  );
}
