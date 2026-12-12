// Ported from gl-transitions/luminance_melt.glsl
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
// u.params[0] = above (default: false)
// u.params[1] = direction (default: 1)
// u.params[2] = l_threshold (default: 0.8)

fn rand(co: vec2f) -> f32 {
  return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}

fn mod289_3(x: vec3f) -> vec3f {
  return x - floor(x * (1.0 / 289.0)) * 289.0;
}

fn mod289_2(x: vec2f) -> vec2f {
  return x - floor(x * (1.0 / 289.0)) * 289.0;
}

fn permute(x: vec3f) -> vec3f {
  return mod289_3(((x*34.0)+1.0)*x);
}

fn snoise(v: vec2f) -> f32 {
  const C: vec4f = vec4f(0.211324865405187,
                      0.366025403784439,
                     -0.577350269189626,
                      0.024390243902439);
  var i: vec2f = floor(v + dot(v, C.yy) );
  var x0: vec2f = v -   i + dot(i, C.xx);

  var i1: vec2f = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), (x0.x > x0.y));
  var x12: vec4f = vec4f(x0.x + C.x, x0.y + C.x, x0.x + C.z, x0.y + C.z);
  x12.x -= i1.x;
  x12.y -= i1.y;

  i = mod289_2(i);
  var p: vec3f = permute( permute( i.y + vec3f(0.0, i1.y, 1.0 ))
		+ i.x + vec3f(0.0, i1.x, 1.0 ));

  var m: vec3f = max(0.5 - vec3f(dot(x0,x0), dot(vec2f(x12.x, x12.y), vec2f(x12.x, x12.y)), dot(vec2f(x12.z, x12.w), vec2f(x12.z, x12.w))), vec3f(0.0));
  m = m*m ;
  m = m*m ;

  var x: vec3f = 2.0 * fract(p * C.www) - 1.0;
  var h: vec3f = abs(x) - 0.5;
  var ox: vec3f = floor(x + 0.5);
  var a0: vec3f = x - ox;

  m *= 1.79284291400159 - 0.85373472095314 * ( a0*a0 + h*h );

  var g: vec3f;
  g.x  = a0.x  * x0.x  + h.x  * x0.y;
  g.y = a0.y * x12.x + h.y * x12.w;
  g.z = a0.z * x12.z + h.z * x12.w;
  return 130.0 * dot(m, g);
}

fn luminance(color: vec4f) -> f32 {
  return color.r*0.299+color.g*0.587+color.b*0.114;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var center: vec2f = vec2f(1.0, select(0.0, 1.0, (u.params[0][1] > 0.5)));
  var p: vec2f = uv.xy / vec2f(1.0).xy;
  if (u.progress == 0.0) {
    return getFromColor(p);
  } else if (u.progress == 1.0) {
    return getToColor(p);
  } else {
    var x: f32 = u.progress;
    var dist: f32 = distance(center, p)- u.progress*exp(snoise(vec2f(p.x, 0.0)));
    var r: f32 = x - rand(vec2f(p.x, 0.1));
    var fromCol: vec4f = getFromColor(p);
    var toCol: vec4f = getToColor(p);
    var lum: f32 = luminance(fromCol);
    var threshold: f32 = u.progress * u.progress * u.progress;
    var m: f32;
    if ((u.params[0][0] > 0.5)) {
     m = select(0.0, 1.0, dist <= r && lum > u.params[0][2]);
    }
    else {
     m = select(0.0, 1.0, dist <= r && lum < u.params[0][2]);
    }
    return mix(fromCol, toCol, m);
  }
}
