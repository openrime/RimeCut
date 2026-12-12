// Ported from gl-transitions/FilmBurn.glsl
// Author: Anastasia Dunbar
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
// u.params[0] = Seed (default: 2.31)

fn sigmoid(x: f32, a: f32) -> f32 {
    var b: f32 = pow(x*2.0,a)/2.0;
    if (x > 0.5) {
        b = 1.0-pow(2.0-(x*2.0),a)/2.0;
    }
	return b;
}
fn rand_f(co: f32) -> f32 {
    return fract(sin((co*24.9898)+u.params[0][0])*43758.5453);
}
fn rand(co: vec2f) -> f32 {
    return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}
fn apow(a: f32, b: f32) -> f32 { return pow(abs(a),b)*sign(b); }
fn pow3(a: vec3f, b: vec3f) -> vec3f { return vec3f(apow(a.r,b.r),apow(a.g,b.g),apow(a.b,b.b)); }
fn smooth_mix(a: f32, b: f32, c: f32) -> f32 { return mix(a,b,sigmoid(c,2.0)); }
fn random(co_in: vec2f, shft: f32) -> f32 {
    var co: vec2f = co_in + 10.0;
    return smooth_mix(fract(sin(dot(co.xy ,vec2f(12.9898+(floor(shft)*0.5),78.233+u.params[0][0]))) * 43758.5453),fract(sin(dot(co.xy ,vec2f(12.9898+(floor(shft+1.0)*0.5),78.233+u.params[0][0]))) * 43758.5453),fract(shft));
}
fn smooth_random(co: vec2f, shft: f32) -> f32 {
	return smooth_mix(smooth_mix(random(floor(co),shft),random(floor(co+vec2f(1.0,0.0)),shft),fract(co.x)),smooth_mix(random(floor(co+vec2f(0.0,1.0)),shft),random(floor(co+vec2f(1.0,1.0)),shft),fract(co.x)),fract(co.y));
}
fn texture(p: vec2f) -> vec4f {
    return mix(getFromColor(p), getToColor(p), sigmoid(u.progress,10.0));
}
const pi: f32 = 3.14159265358979323;
@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var p = input.uv;
  var f: vec3f = vec3f(0.0);
  for (var i: f32 = 0.0; i < 13.0; i += 1.0) {
    f += sin(((p.x*rand_f(i)*6.0)+(u.progress*8.0))+rand_f(i+1.43))*sin(((p.y*rand_f(i+4.4)*6.0)+(u.progress*6.0))+rand_f(i+2.4));
    f += 1.0-clamp(length(p-vec2f(smooth_random(vec2f(u.progress*1.3),i+1.0),smooth_random(vec2f(u.progress*0.5),i+6.25)))*mix(20.0,70.0,rand_f(i)), 0.0, 1.0);
  }
  f += 4.0;
  f /= 11.0;
  f = pow3(f*vec3f(1.0,0.7,0.6),vec3f(1.0,2.0-sin(u.progress*pi),1.3));
  f *= sin(u.progress*pi);
  
  p -= 0.5;
  p *= 1.0+(smooth_random(vec2f(u.progress*5.0),6.3)*sin(u.progress*pi)*0.05);
  p += 0.5;
  
  var blurred_image: vec4f = vec4f(0.0);
  var bluramount: f32 = sin(u.progress*pi)*0.03;
  const repeats: f32 = 50.0;
  for (var i: f32 = 0.0; i < repeats; i += 1.0) {
      var q: vec2f = vec2f(cos(degrees((i/repeats)*360.0)),sin(degrees((i/repeats)*360.0))) *  (rand(vec2f(i,p.x+p.y))+bluramount); 
      var uv2: vec2f = p+(q*bluramount);
      blurred_image += texture(uv2);
  }
  blurred_image /= repeats;
  
  return blurred_image+vec4f(f,0.0);
}
