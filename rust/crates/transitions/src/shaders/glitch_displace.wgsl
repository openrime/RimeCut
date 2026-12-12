// Ported from gl-transitions/GlitchDisplace.glsl
// Author: Matt DesLauriers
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

fn random(co: vec2f) -> f32 {
    var a: f32 = 12.9898;
    var b: f32 = 78.233;
    var c: f32 = 43758.5453;
    var dt: f32 = dot(co.xy ,vec2f(a,b));
    var sn: f32 = glsl_mod(dt,3.14);
    return fract(sin(sn) * c);
}

fn voronoi(x: vec2f) -> f32 {
    var p: vec2f = floor( x );
    var f: vec2f = fract( x );
    var res: f32 = 8.0;
    for (var j: f32 = -1.0; j<=1.0; j += 1.0) {
    for (var i: f32 = -1.0; i<=1.0; i += 1.0) {
        var b: vec2f = vec2f( i, j );
        var r: vec2f = b - f + random( p + b );
        var d: f32 = dot( r, r );
        res = min( res, d );
    }
    }
    return sqrt( res );
}

fn displace(tex: vec4f, texCoord: vec2f, dotDepth: f32, textureDepth: f32, strength: f32) -> vec2f {
    var b: f32 = voronoi(0.003 * texCoord + 2.0);
    var g: f32 = voronoi(0.2 * texCoord);
    var r: f32 = voronoi(texCoord - 1.0);
    var dt: vec4f = tex * 1.0;
    var dis: vec4f = dt * dotDepth + 1.0 - tex * textureDepth;

    dis.x = dis.x - 1.0 + textureDepth*dotDepth;
    dis.y = dis.y - 1.0 + textureDepth*dotDepth;
    dis.x *= strength;
    dis.y *= strength;
    var res_uv: vec2f = texCoord ;
    res_uv.x = res_uv.x + dis.x - 0.0;
    res_uv.y = res_uv.y + dis.y;
    return res_uv;
}

fn ease1(t: f32) -> f32 {
  if (t == 0.0 || t == 1.0) { return t; }
  if (t < 0.5) {
    return 0.5 * pow(2.0, (20.0 * t) - 10.0);
  }
  return -0.5 * pow(2.0, 10.0 - (t * 20.0)) + 1.0;
}

fn ease2(t: f32) -> f32 {
  if (t == 1.0) { return t; }
  return 1.0 - pow(2.0, -10.0 * t);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var p: vec2f = uv.xy / vec2f(1.0).xy;
  var color1: vec4f = getFromColor(p);
  var color2: vec4f = getToColor(p);
  var disp: vec2f = displace(color1, p, 0.33, 0.7, 1.0-ease1(u.progress));
  var disp2: vec2f = displace(color2, p, 0.33, 0.5, ease2(u.progress));
  var dColor1: vec4f = getToColor(disp);
  var dColor2: vec4f = getFromColor(disp2);
  var val: f32 = ease1(u.progress);
  var gray: vec3f = vec3f(dot(min(dColor2, dColor1).rgb, vec3f(0.299, 0.587, 0.114)));
  dColor2 = vec4f(gray, 1.0);
  dColor2 *= 2.0;
  color1 = mix(color1, dColor2, smoothstep(0.0, 0.5, u.progress));
  color2 = mix(color2, dColor1, smoothstep(1.0, 0.5, u.progress));
  return mix(color1, color2, val);
}
