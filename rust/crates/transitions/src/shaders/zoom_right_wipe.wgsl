// Ported from gl-transitions/ZoomRigthWipe.glsl
// Author: Handk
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
  if(amount<0.5) {
    return 0.5 + ((uv - 0.5) * (1.0-amount));
  } else {
    return 0.5 + ((uv - 0.5) * (amount));
  }
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var nQuick: f32 = clamp(u.params[0][0],0.0,0.5);
  if(u.progress<0.5){
    var c: vec4f = mix(
      getFromColor(zoom(uv, smoothstep(0.0, nQuick, u.progress))),
      getToColor(uv),
     step(0.5, u.progress)
    );
    
    return c;
  }
  else{
    var p: vec2f =uv.xy/vec2f(1.0).xy;
    var d: vec4f =getFromColor(p);
    var e: vec4f =getToColor(p);
    var f: vec4f = mix(d, e, step(0.0+p.x,(u.progress-0.5)*2.0));
    
    return f;
  }
}
