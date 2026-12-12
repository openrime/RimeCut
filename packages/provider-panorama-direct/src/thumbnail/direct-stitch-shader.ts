/**
 * Direct-stitch WGSL kernel: two square fisheye textures → 2:1 equirect.
 *
 * No calibration data. Hardcoded assumptions:
 *   - Front lens looks along +Z, rear lens looks along -Z (back-to-back).
 *   - Equidistant fisheye: disc centred in the input, radius = min(w, h) / 2.
 *   - Fov = `DEFAULT_FOV_DEG`, uniform for all consumer double-fisheye
 *     cameras (Insta360 / DJI / GoPro).
 * Output size is decided by whatever `OffscreenCanvas` the host binds as
 * the color attachment (`2H × H`, where `H = ctx.frameHeight`). The
 * fragment shader reads interpolated `uv ∈ [0,1]²` from the vertex shader
 * and never touches the render target's pixel dimensions.
 *
 * See `docs/rimecut-feature-dev-timeline-thumb-panorama-design.md` §4.4.
 */

/** GPU input square side (px). Both fisheye inputs are downsampled here. */
export const INPUT_SQUARE_PX = 256;

/**
 * Consumer double-fisheye field-of-view. 200° covers the [185°, 210°]
 * range with a small 5–10° overlap around the seam that `smoothstep`
 * softens. Not per-device — if a specific camera reveals a bad seam in
 * QA, add a `Record<sourceDevice, fovDeg>` lookup + one line in the
 * sampler (design doc §10 Q3).
 */
export const DEFAULT_FOV_DEG = 200;

/**
 * Half-width of the seam-blend zone around the equator, in radians.
 * 0.06 rad ≈ 3.4°. Larger softens the seam but muddies detail; smaller
 * shows the seam as a hard line.
 */
export const BLEND_HALF_WIDTH_RAD = 0.06;

export const DIRECT_STITCH_WGSL_SOURCE = /* wgsl */ `
struct StitchUniforms {
  /// Front hemisphere fisheye field-of-view (radians).
  fov_rad: f32,
  /// Half-width of the seam blend zone (radians).
  blend_half_width_rad: f32,
  _pad0: f32,
  _pad1: f32,
};

@group(0) @binding(0) var front_tex: texture_2d<f32>;
@group(0) @binding(1) var front_smp: sampler;
@group(0) @binding(2) var rear_tex:  texture_2d<f32>;
@group(0) @binding(3) var rear_smp:  sampler;
@group(0) @binding(4) var<uniform> u: StitchUniforms;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

// Fullscreen triangle (3 vertices, no vertex buffer). Covers NDC [-1,1]²
// and interpolates uv over [0,1]² — matches the render-target size
// exactly regardless of the target's actual pixel dimensions.
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let x = f32((i << 1u) & 2u) * 2.0 - 1.0;   // -1, 3, -1
  let y = f32(i & 2u) * 2.0 - 1.0;           // -1, -1, 3
  var out: VsOut;
  out.pos = vec4f(x, y, 0.0, 1.0);
  // y flipped so uv.y=0 is top (north pole in equirect layout).
  out.uv = vec2f((x + 1.0) * 0.5, 1.0 - (y + 1.0) * 0.5);
  return out;
}

const PI: f32 = 3.14159265;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
  let uv = in.uv;

  // Equirect UV → (longitude, latitude).
  //   u ∈ [0,1]  →  lon ∈ [-π, π]
  //   v ∈ [0,1]  →  lat ∈ [ π/2, -π/2]
  let lon = (uv.x - 0.5) * 2.0 * PI;
  let lat = (0.5 - uv.y) * PI;

  let cos_lat = cos(lat);
  // World direction: +Z is where the front lens looks, -Z the rear.
  let dir = vec3f(cos_lat * sin(lon), sin(lat), cos_lat * cos(lon));

  // Angle from the chosen lens's optical axis. Front axis = +Z, rear =
  // -Z, so |dir.z| collapses both hemispheres onto the same disc math.
  let axis_dot = abs(dir.z);
  let theta = acos(axis_dot);
  // Normalized radius on the disc: equidistant projection, disc covers
  // (fov/2) radians from centre out to r=1.
  let r_norm = clamp(theta / (u.fov_rad * 0.5), 0.0, 1.0);

  // Azimuth in the lens plane. Rear mirrors x to match physical
  // back-to-back mounting orientation (the rear image is captured
  // flipped when the cameras face away from each other).
  let phi_front = atan2(dir.y,  dir.x);
  let phi_rear  = atan2(dir.y, -dir.x);

  // Disc → texture UV. disc_center = (0.5, 0.5), disc_radius = 0.5.
  // y flipped so image-space +y goes down while world-space +y is up.
  let uv_front = vec2f(0.5 + 0.5 * r_norm * cos(phi_front),
                       0.5 - 0.5 * r_norm * sin(phi_front));
  let uv_rear  = vec2f(0.5 + 0.5 * r_norm * cos(phi_rear),
                       0.5 - 0.5 * r_norm * sin(phi_rear));

  let front_rgb = textureSample(front_tex, front_smp, uv_front).rgb;
  let rear_rgb  = textureSample(rear_tex,  rear_smp,  uv_rear ).rgb;

  // Blend around the equator. dir.z > 0 is the front hemisphere.
  let t = smoothstep(-u.blend_half_width_rad,
                      u.blend_half_width_rad, dir.z);
  let rgb = mix(rear_rgb, front_rgb, t);

  return vec4f(rgb, 1.0);
}
`;
