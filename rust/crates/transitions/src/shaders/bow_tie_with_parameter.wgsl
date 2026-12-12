// Ported from gl-transitions/BowTieWithParameter.glsl
// Author: KMojek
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
// u.params[0] = adjust (default: 0.5)
// u.params[1] = reverse (default: false)

fn check(p1: vec2f, p2: vec2f, p3: vec2f) -> f32 {
  return (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
}

fn pointInTriangle(pt: vec2f, p1: vec2f, p2: vec2f, p3: vec2f) -> bool {

    var b1: bool = check(pt, p1, p2) < 0.0;
    var b2: bool = check(pt, p2, p3) < 0.0;
    var b3: bool = check(pt, p3, p1) < 0.0;
    return b1 == b2 && b2 == b3;
}

const height: f32 = 0.5;

fn transition_firstHalf(uv: vec2f, prog: f32) -> vec4f {
  // Hoist all texture samples outside non-uniform control flow
  let fromC = getFromColor(uv);
  let toC = getToColor(uv);

  if ( uv.y < 0.5 )
  {
    var botLeft: vec2f = vec2f( -0.0, prog-height );
    var botRight: vec2f = vec2f( 1.0, prog-height );
    var tip: vec2f = vec2f( u.params[0][0], prog );
    if ( pointInTriangle( uv, botLeft, botRight, tip ) ) {
        return toC;
    }
    }
  else
  {
    var topLeft: vec2f = vec2f( -0.0, 1.0-prog+height );
    var topRight: vec2f = vec2f( 1.0, 1.0-prog+height );
    var tip: vec2f = vec2f( u.params[0][0], 1.0-prog );
    if ( pointInTriangle( uv, topLeft, topRight, tip ) ) {
      return toC;
    }
  }
  return fromC;
}

fn transition_secondHalf(uv: vec2f, prog: f32) -> vec4f {
  // Hoist all texture samples outside non-uniform control flow
  let fromC = getFromColor(uv);
  let toC = getToColor(uv);

  if ( uv.x > u.params[0][0] )
  {
    var top: vec2f = vec2f( prog + height,  1.0);
    var bot: vec2f = vec2f( prog + height, -0.0);
    var tip: vec2f = vec2f( mix( u.params[0][0], 1.0, 2.0 * (prog - 0.5) ), 0.5 );
    if ( pointInTriangle( uv, top, bot, tip) ) {
      return fromC;
    }
  }
  else
  {
    var top: vec2f = vec2f( 1.0-prog - height,  1.0);
    var bot: vec2f = vec2f( 1.0-prog - height, -0.0);
    var tip: vec2f = vec2f( mix( u.params[0][0], 0.0, 2.0 * (prog - 0.5)  ), 0.5 );
    if ( pointInTriangle( uv, top, bot, tip) ) {
      return fromC;
    }
  }
  return toC;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  if ( (u.params[0][1] > 0.5) ) {
    return select(transition_firstHalf( uv, 1.0-u.progress ), transition_secondHalf( uv, 1.0-u.progress ), ( u.progress < 0.5 ));
  } else {
    return select(transition_secondHalf( uv, u.progress ), transition_firstHalf( uv, u.progress ), ( u.progress < 0.5 ));
  }
}
