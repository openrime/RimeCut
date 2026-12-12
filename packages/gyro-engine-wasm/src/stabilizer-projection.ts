// Shared pixel-to-source projection used by flat stabilization.
export const STABILIZER_PROJECTION_WGSL = /* wgsl */ `fn fisheye_radius(theta: f32, k: vec4f) -> f32 {
    let t = theta * theta;
    return theta * (1.0 + t * (k.x + t * (k.y + t * (k.z + t * k.w))));
}

fn rotate_ray(ray: vec3f, index: u32) -> vec3f {
    let i = index * 9u;
    return vec3f(
        dot(ray, vec3f(matrices[i], matrices[i+1u], matrices[i+2u])),
        dot(ray, vec3f(matrices[i+3u], matrices[i+4u], matrices[i+5u])),
        dot(ray, vec3f(matrices[i+6u], matrices[i+7u], matrices[i+8u]))
    );
}

fn fisheye_virtual_ray(pixel: vec2f, f: vec2f, c: vec2f, k: vec4f) -> vec3f {
    let p = u.params[4].z * (pixel - c) / f;
    let radius = length(p);
    if (radius < 1e-8) { return vec3f(0.0, 0.0, 1.0); }
    if (radius > fisheye_radius(1.57079632679, k)) { return vec3f(0.0); }
    var theta = min(radius, 1.57079632679);
    for (var i = 0u; i < 8u; i++) {
        let t = theta * theta;
        let derivative = 1.0 + t * (3.0*k.x + t*(5.0*k.y + t*(7.0*k.z + t*9.0*k.w)));
        let delta = (fisheye_radius(theta, k) - radius) / derivative;
        theta -= delta;
        if (abs(delta) < 1e-7) { break; }
    }
    return vec3f(p * (sin(theta) / radius), cos(theta));
}

fn fisheye_project(ray: vec3f, f: vec2f, c: vec2f, k: vec4f) -> vec2f {
    if (ray.z <= 0.0) { return vec2f(-99999.0); }
    let radial = length(ray.xy);
    if (radial < 1e-8) { return c; }
    return c + f * ray.xy * (fisheye_radius(atan2(radial, ray.z), k) / radial);
}

fn fisheye_source_pixel(pixel: vec2f, matrix_count: u32) -> vec2f {
    let f = vec2f(u.params[3].y, u.params[3].z);
    let c = vec2f(u.params[3].w, u.params[4].x);
    let k = vec4f(u.params[2].y, u.params[2].z, u.params[2].w, u.params[3].x);
    let ray = fisheye_virtual_ray(pixel, f, c, k);
    if (dot(ray, ray) == 0.0) { return vec2f(-99999.0); }
    var source = fisheye_project(rotate_ray(ray, 0u), f, c, k);
    if (matrix_count <= 1u) { return source; }

    // Slot zero is the center. The remaining slots follow source pixel order.
    let last = matrix_count - 2u;
    let horizontal = u.params[6].y > 0.5;
    for (var step = 0u; step < 4u; step++) {
        let row = clamp(select(source.y, source.x, horizontal), 0.0, f32(last));
        let lower = u32(floor(row));
        let upper = min(lower+1u, last);
        let rotated = mix(rotate_ray(ray, lower+1u), rotate_ray(ray, upper+1u), fract(row));
        source = fisheye_project(rotated, f, c, k);
    }
    return source;
}

// The output interpolates between the source lens and a rectilinear camera.
// Recover the output ray before applying the source camera's calibration.
fn partial_lens_ray(p: vec2f, k: vec4f, correction: f32) -> vec3f {
    let radius = length(p);
    if (radius < 1e-8) { return vec3f(0.0, 0.0, 1.0); }
    var lower = 0.0;
    var upper = 1.5706963;
    if (radius > mix(fisheye_radius(upper, k), tan(upper), correction)) { return vec3f(0.0); }
    var theta = min(atan(radius), upper);
    for (var i = 0u; i < 12u; i++) {
        let tangent = tan(theta);
        let residual = mix(fisheye_radius(theta, k), tangent, correction) - radius;
        let t = theta * theta;
        let lens_slope = 1.0 + t * (3.0*k.x + t*(5.0*k.y + t*(7.0*k.z + t*9.0*k.w)));
        let slope = mix(lens_slope, 1.0 + tangent * tangent, correction);
        if (abs(residual) <= 2e-6 && slope > 0.0) {
            return vec3f(p * (tangent / radius), 1.0);
        }
        if (residual > 0.0) { upper = theta; } else { lower = theta; }
        let next = theta - residual / slope;
        theta = select((lower + upper) * 0.5, next, slope > 0.0 && next > lower && next < upper);
    }
    return vec3f(0.0);
}

fn flat_source_pixel(pos: vec2f, matrix_index: u32, matrix_count: u32) -> vec2f {
    let f = vec2f(u.params[3].y, u.params[3].z);
    let c = vec2f(u.params[3].w, u.params[4].x);
    let k = vec4f(u.params[2].y, u.params[2].z, u.params[2].w, u.params[3].x);
    let calibrated = any(k != vec4f(0.0));
    let correction = clamp(u.params[4].y, 0.0, 1.0);
    var pixel = vec3f(pos, 1.0);
    if (calibrated && correction < 1.0) {
        let output_center = u.params[5].xy * 0.5;
        let output_focal = f / u.params[4].z;
        let ray = partial_lens_ray((pos - output_center) / output_focal, k, correction);
        if (ray.z == 0.0) { return vec2f(-99999.0); }
        pixel = vec3f(ray.xy * output_focal + output_center, 1.0);
    }
    var source = flat_project(rotate_ray(pixel, matrix_index), f, c, k, calibrated);
    if (u.params[6].w == 0.0) { return source; }

    // The warped source pixel determines when its sensor line was read.
    let last = matrix_count - 1u;
    let horizontal = u.params[6].y > 0.5;
    for (var step = 0u; step < 8u; step++) {
        if (source.x < -99998.0) { return source; }
        let coord = select(source.y, source.x, horizontal);
        let line = clamp(coord - 0.5, 0.0, f32(last));
        let lower = u32(floor(line));
        let upper = min(lower + 1u, last);
        let ray = mix(rotate_ray(pixel, lower), rotate_ray(pixel, upper), fract(line));
        source = flat_project(ray, f, c, k, calibrated);
        if (abs(select(source.y, source.x, horizontal) - coord) <= 0.001) {
            return source;
        }
    }
    return vec2f(-99999.0);
}

fn flat_project(ray: vec3f, f: vec2f, c: vec2f, k: vec4f, calibrated: bool) -> vec2f {
    if (calibrated) { return fisheye_project(ray, f, c, k); }
    if (ray.z <= 0.0) { return vec2f(-99999.0); }
    return c + f * ray.xy / ray.z;
}

`;

export function packStabilizerParams(
	frameData: Float32Array | readonly number[],
): number[] {
	if (frameData.length < 25) {
		return Array(32).fill(0);
	}

	const fx = frameData[4];
	const fy = frameData[5];
	const cx = frameData[6];
	const cy = frameData[7];
	const k0 = frameData[8];
	const k1 = frameData[9];
	const k2 = frameData[10];
	const k3 = frameData[11];
	const fov = frameData[12];
	const lensCorrectionAmount = frameData[14];
	const matrixAxis = frameData[13] & 1;
	const preserveFisheye = (frameData[13] & 2) !== 0;
	const sourceLineRs = (frameData[13] & 4) !== 0;
	const matrixCount = frameData[15];

	// inv_h 矩阵 9 个元素
	const m = frameData.slice(16, 25);

	// 32 floats = 8 vec4，与 EffectUniformBuffer.params 完全对齐
	return [
		m[0],
		m[1],
		m[2],
		m[3], // params[0]: inv_h[0..3]
		m[4],
		m[5],
		m[6],
		m[7], // params[1]: inv_h[4..7]
		m[8],
		k0,
		k1,
		k2, // params[2]: inv_h[8], k0..k2
		k3,
		fx,
		fy,
		cx, // params[3]: k3, fx, fy, cx
		cy,
		lensCorrectionAmount,
		fov,
		0.0, // params[4]: cy, lens_correction, fov, _
		frameData[2],
		frameData[3],
		0.0,
		0.0, // params[5]: output_width, output_height, _, _
		matrixCount,
		matrixAxis,
		preserveFisheye ? 1.0 : 0.0,
		sourceLineRs ? 1.0 : 0.0, // params[6]: matrix lookup
		0.0,
		0.0,
		0.0,
		0.0, // params[7]: reserved
	];
}
