// Ported from gl-transitions/StereoViewer.glsl
// Author: Ted Schundler
// License: BSD 2 Clause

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
// u.params[0] = corner_radius (default: 0.22)
// u.params[1] = zoom (default: 0.88)

const black: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);
const c00: vec2f = vec2f(0.0, 0.0);
const c01: vec2f = vec2f(0.0, 1.0);
const c11: vec2f = vec2f(1.0, 1.0);
const c10: vec2f = vec2f(1.0, 0.0);

fn in_corner(p_in: vec2f, corner: vec2f, radius: vec2f) -> bool {
  var axis: vec2f = (c11 - corner) - corner;
  var p: vec2f = p_in - (corner + axis * radius);
  p *= axis / radius;
  return (p.x > 0.0 && p.y > -1.0) || (p.y > 0.0 && p.x > -1.0) || dot(p, p) < 1.0;
}

fn test_rounded_mask(p: vec2f, corner_size: vec2f) -> bool {
  return
      in_corner(p, c00, corner_size) &&
      in_corner(p, c01, corner_size) &&
      in_corner(p, c10, corner_size) &&
      in_corner(p, c11, corner_size);
}

fn screen(a: vec4f, b: vec4f) -> vec4f {
  return 1.0 - (1.0 - a) * (1.0 -b);
}

fn unscreen(c: vec4f) -> vec4f {
  return 1.0 - sqrt(1.0 - c);
}

fn sample_with_corners_from(p_in: vec2f, corner_size: vec2f) -> vec4f {
  var p: vec2f = (p_in - 0.5) / u.params[0][1] + 0.5;
  let sampled: vec4f = unscreen(getFromColor(p));
  if (!test_rounded_mask(p, corner_size)) {
    return black;
  }
  return sampled;
}

fn sample_with_corners_to(p_in: vec2f, corner_size: vec2f) -> vec4f {
  var p: vec2f = (p_in - 0.5) / u.params[0][1] + 0.5;
  let sampled: vec4f = unscreen(getToColor(p));
  if (!test_rounded_mask(p, corner_size)) {
    return black;
  }
  return sampled;
}

fn simple_sample_with_corners_from(p_in: vec2f, corner_size: vec2f, zoom_amt: f32) -> vec4f {
  var p: vec2f = (p_in - 0.5) / (1.0 - zoom_amt + u.params[0][1] * zoom_amt) + 0.5;
  let sampled: vec4f = getFromColor(p);
  if (!test_rounded_mask(p, corner_size)) {
    return black;
  }
  return sampled;
}

fn simple_sample_with_corners_to(p_in: vec2f, corner_size: vec2f, zoom_amt: f32) -> vec4f {
  var p: vec2f = (p_in - 0.5) / (1.0 - zoom_amt + u.params[0][1] * zoom_amt) + 0.5;
  let sampled: vec4f = getToColor(p);
  if (!test_rounded_mask(p, corner_size)) {
    return black;
  }
  return sampled;
}

fn rotate2d(angle: f32, ratio_val: f32) -> mat3x3f {
  var s: f32 = sin(angle);
  var c: f32 = cos(angle);
  return mat3x3f(
    c, s ,0.0,
    -s, c, 0.0,
    0.0, 0.0, 1.0);
}

fn translate2d(x: f32, y: f32) -> mat3x3f {
  return mat3x3f(
    1.0, 0.0, 0.0,
    0.0, 1.0, 0.0,
    -x, -y, 1.0);
}

fn scale2d(x: f32, y: f32) -> mat3x3f {
  return mat3x3f(
    x, 0.0, 0.0,
    0.0, y, 0.0,
    0.0, 0.0, 1.0);
}

fn get_cross_rotated(p3: vec3f, angle_in: f32, corner_size: vec2f, ratio_val: f32) -> vec4f {
  var angle: f32 = angle_in * angle_in;
  angle /= 2.4;

  var center_and_scale: mat3x3f = translate2d(-0.5, -0.5) * scale2d(1.0, ratio_val);
  var unscale_and_uncenter: mat3x3f = scale2d(1.0, 1.0/ratio_val) * translate2d(0.5,0.5);
  var slide_left: mat3x3f = translate2d(-2.0,0.0);
  var slide_right: mat3x3f = translate2d(2.0,0.0);
  var rot: mat3x3f = rotate2d(angle, ratio_val);

  var op_a: mat3x3f = center_and_scale * slide_right * rot * slide_left * unscale_and_uncenter;
  var op_b: mat3x3f = center_and_scale * slide_left * rot * slide_right * unscale_and_uncenter;

  var a: vec4f = sample_with_corners_from((op_a * p3).xy, corner_size);
  var b: vec4f = sample_with_corners_from((op_b * p3).xy, corner_size);

  return screen(a, b);
}

fn get_cross_masked(p3: vec3f, angle_in: f32, corner_size: vec2f, ratio_val: f32) -> vec4f {
  var angle: f32 = 1.0 - angle_in;
  angle = angle * angle;
  angle /= 2.4;

  var center_and_scale: mat3x3f = translate2d(-0.5, -0.5) * scale2d(1.0, ratio_val);
  var unscale_and_uncenter: mat3x3f = scale2d(1.0 / u.params[0][1], 1.0 / (u.params[0][1] * ratio_val)) * translate2d(0.5,0.5);
  var slide_left: mat3x3f = translate2d(-2.0,0.0);
  var slide_right: mat3x3f = translate2d(2.0,0.0);
  var rot: mat3x3f = rotate2d(angle, ratio_val);

  var op_a: mat3x3f = center_and_scale * slide_right * rot * slide_left * unscale_and_uncenter;
  var op_b: mat3x3f = center_and_scale * slide_left * rot * slide_right * unscale_and_uncenter;

  var mask_a: bool = test_rounded_mask((op_a * p3).xy, corner_size);
  var mask_b: bool = test_rounded_mask((op_b * p3).xy, corner_size);

  var img: vec4f = sample_with_corners_to(p3.xy, corner_size);
  if (mask_a || mask_b) {
    return screen(select(black, img, mask_a), select(black, img, mask_b));
  } else {
    return black;
  }
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var a: f32;
  var p: vec2f = uv.xy/vec2f(1.0).xy;
  var p3: vec3f = vec3f(p.xy, 1.0);

  var corner_size: vec2f = vec2f(u.params[0][0] / u.ratio, u.params[0][0]);

  if (u.progress <= 0.0) {
    return getFromColor(p);
  } else if (u.progress < 0.1) {
    a = u.progress / 0.1;
    return  simple_sample_with_corners_from(p, corner_size * a, a);
  } else if (u.progress < 0.48) {
    a = (u.progress - 0.1)/0.38;
    return get_cross_rotated(p3, a, corner_size, u.ratio);
  } else if (u.progress < 0.9) {
    return get_cross_masked(p3, (u.progress - 0.52)/0.38, corner_size, u.ratio);
  } else if (u.progress < 1.0) {
    a = (1.0 - u.progress) / 0.1;
    return simple_sample_with_corners_to(p, corner_size * a, a);
  } else {
    return getToColor(p);
  }
}
