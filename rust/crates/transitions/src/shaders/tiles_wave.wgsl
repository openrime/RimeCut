// Ported from gl-transitions/TilesWave.glsl
// Author: numb3r23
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
// u.params[0] = flipX (default: true)
// u.params[1] = flipY (default: false)
// u.params[2..3] = tileCount (default: ivec2(8, 8))

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var tileCountX: i32 = i32(u.params[0][2]);
  var tileCountY: i32 = i32(u.params[0][3]);
  var tileSize: vec2f = 1.0 / vec2f(f32(tileCountX), f32(tileCountY));
  var posInTile: vec2f = fract(uv * vec2f(f32(tileCountX), f32(tileCountY)));
  var tileNum: vec2f = floor(uv * vec2f(f32(tileCountX), f32(tileCountY)));
  var countTiles: f32 = f32(tileCountX * tileCountY);

  var offset: f32 = (tileNum.y + tileNum.x * f32(tileCountY)) / (sqrt(countTiles) * 2.0);
  var timeOffset: f32 = clamp((u.progress - offset) * countTiles, 0.0, 0.5);
  var sinTime: f32 = 1.0 - abs(cos(fract(timeOffset) * 3.1415926));

  var texC: vec2f = posInTile;

  // Compute result UV and whether to use early-out for both branches
  // without any texture samples inside conditionals.
  var resultUV: vec2f = uv;
  var useFrom: bool = true;
  var earlyOut: bool = false;

  if (sinTime <= 0.5) {
    useFrom = true;
    if ((u.params[0][0] > 0.5)) {
      if (texC.x < sinTime || texC.x > 1.0 - sinTime) {
        earlyOut = true;
      } else {
        texC.x = select(
          (texC.x - 0.5) * 0.5 / (0.5 - sinTime) + 0.5,
          (texC.x - sinTime) * 0.5 / (0.5 - sinTime),
          texC.x < 0.5
        );
      }
    }
    if (!earlyOut && (u.params[0][1] > 0.5)) {
      if (texC.y < sinTime || texC.y > 1.0 - sinTime) {
        earlyOut = true;
      } else {
        texC.y = select(
          (texC.y - 0.5) * 0.5 / (0.5 - sinTime) + 0.5,
          (texC.y - sinTime) * 0.5 / (0.5 - sinTime),
          texC.y < 0.5
        );
      }
    }
    if (!earlyOut) {
      resultUV = tileNum * tileSize + texC * tileSize;
    }
  } else {
    useFrom = false;
    if ((u.params[0][0] > 0.5)) {
      if (texC.x > sinTime || texC.x < 1.0 - sinTime) {
        earlyOut = true;
      } else {
        texC.x = select(
          (texC.x - 0.5) * 0.5 / (0.5 - sinTime) + 0.5,
          (texC.x - sinTime) * 0.5 / (0.5 - sinTime),
          texC.x < 0.5
        );
        texC.x = 1.0 - texC.x;
      }
    }
    if (!earlyOut && (u.params[0][1] > 0.5)) {
      if (texC.y > sinTime || texC.y < 1.0 - sinTime) {
        earlyOut = true;
      } else {
        texC.y = select(
          (texC.y - 0.5) * 0.5 / (0.5 - sinTime) + 0.5,
          (texC.y - sinTime) * 0.5 / (0.5 - sinTime),
          texC.y < 0.5
        );
        texC.y = 1.0 - texC.y;
      }
    }
    if (!earlyOut) {
      resultUV = tileNum * tileSize + texC * tileSize;
    }
  }

  // All texture samples outside non-uniform control flow
  let fromSample = getFromColor(resultUV);
  let toSample = getToColor(resultUV);

  if (useFrom) {
    return fromSample;
  } else {
    return toSample;
  }
}
