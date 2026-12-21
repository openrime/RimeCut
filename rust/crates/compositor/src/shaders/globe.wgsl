struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

struct GlobeUniforms {
    observer_quaternion: vec4f,
    view_rotation_col0: vec4f,
    view_rotation_col1: vec4f,
    view_rotation_col2: vec4f,
    camera_params: vec4f,
    resolution: vec4f,
    inspector_params: vec4f,
}

@group(0) @binding(0) var source_texture: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: GlobeUniforms;

const PI: f32 = 3.141592653589793;
const TWO_PI: f32 = 6.283185307179586;

fn bowl_residual(origin: vec3f, ray: vec3f, distance: f32) -> f32 {
    let point = origin + distance * ray;
    let outside = max(length(point.xz) - 4.0, 0.0);
    return point.y + 0.08 * outside * outside;
}

fn bowl_point(origin: vec3f, ray: vec3f, steps: u32) -> vec4f {
    var upper = 1.0;
    for (var i = 0u; i < 12u; i++) {
        if (bowl_residual(origin, ray, upper) >= 0.0) { break; }
        upper *= 2.0;
    }
    if (bowl_residual(origin, ray, upper) < 0.0) { return vec4f(0.0); }
    var lower = 0.0;
    for (var i = 0u; i < steps; i++) {
        let middle = (lower + upper) * 0.5;
        if (bowl_residual(origin, ray, middle) < 0.0) { lower = middle; }
        else { upper = middle; }
    }
    return vec4f(origin + ray * ((lower + upper) * 0.5), 1.0);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let xs = 2.0 * uv.x - 1.0;
    let ys = 2.0 * uv.y - 1.0;

    let zoom = select(1.0, clamp(uniforms.camera_params.w, 0.65, 1.5), uniforms.camera_params.w > 0.01);
    let base_radius = 0.88;
    let px = xs / (base_radius * zoom);
    let py = ys / (base_radius * zoom);
    var r_sq = px * px + py * py;
    var v_obs = vec3f(px, py, sqrt(max(0.0, 1.0 - r_sq)));
    var z_obs = v_obs.z;

    let inspector = uniforms.inspector_params.w > 0.5;
    if (inspector) {
        // The observer sees canonical +Z; preserve the existing Y-down ERP convention.
        let distance = uniforms.inspector_params.x;
        let tan_half_fov = tan(uniforms.inspector_params.y * 0.5);
        let screen_aspect = uniforms.resolution.x / max(uniforms.resolution.y, 1.0);
        let screen = vec2f(xs * screen_aspect, ys) * tan_half_fov;
        let ray = normalize(vec3f(screen, -1.0));
        let origin = vec3f(0.0, 0.0, distance);
        let b = dot(origin, ray);
        let discriminant = b * b - (distance * distance - 1.0);
        // The smaller root is the nearest external surface, never the far hemisphere.
        let hit_distance = -b - sqrt(max(discriminant, 0.0));
        v_obs = normalize(origin + hit_distance * ray);
        z_obs = clamp(dot(v_obs, -ray), 0.0, 1.0);
        // Projected tangent circle, including screen aspect, for silhouette antialiasing.
        r_sq = dot(screen, screen) * (distance * distance - 1.0);
    }

    let r = sqrt(max(r_sq, 1e-6));
    let pixel_width = max(fwidth(r), 0.002);
    let edge_aa = clamp((1.0 - r) / pixel_width, 0.0, 1.0);

    var q = uniforms.observer_quaternion;
    let q_len_sq = dot(q, q);
    if (q_len_sq > 1e-12) {
        q = q / sqrt(q_len_sq);
    } else {
        q = vec4f(1.0, 0.0, 0.0, 0.0);
    }

    let q_vec = q.yzw;
    let q_w = q.x;
    let t = 2.0 * cross(q_vec, v_obs);
    let v_can = v_obs + q_w * t + cross(q_vec, t);
    // Evaluate derivatives before the non-uniform silhouette return.
    let dx = dpdx(v_can);
    let dy = dpdy(v_can);

    if (edge_aa <= 0.0 || r_sq >= 1.0) {
        return vec4f(0.0, 0.0, 0.0, 0.0);
    }

    let lon = atan2(v_can.x, v_can.z);
    let lat = asin(clamp(v_can.y, -1.0, 1.0));

    let u_erp = fract(lon / TWO_PI + 0.5);
    let v_erp = clamp(lat / PI + 0.5, 0.0, 1.0);
    let erp_sample = textureSampleLevel(source_texture, source_sampler, vec2f(u_erp, v_erp), 0.0);
    var color = erp_sample.rgb;

    let lon_step = PI / 6.0;
    let lat_step = PI / 6.0;
    let lon_dist = abs(fract(lon / lon_step + 0.5) - 0.5) * lon_step;
    let lat_dist = abs(fract(lat / lat_step + 0.5) - 0.5) * lat_step;
    let grid_threshold = 0.015;
    if (!inspector && (lon_dist < grid_threshold || lat_dist < grid_threshold)) {
        color = mix(color, vec3f(1.0, 1.0, 1.0), 0.12);
    }
    if (!inspector && (abs(lat) < 0.02 || abs(lon) < 0.02)) {
        color = mix(color, vec3f(0.85, 0.9, 1.0), 0.18);
    }

    let front_angle = acos(clamp(v_can.z, -1.0, 1.0));
    let front_marker = abs(front_angle - 0.08) < 0.015 || front_angle < 0.025;
    if (!inspector && front_marker) {
        color = mix(color, vec3f(0.3, 0.85, 1.0), 0.35);
    }

    let rot_c0 = uniforms.view_rotation_col0.xyz;
    let rot_c1 = uniforms.view_rotation_col1.xyz;
    let rot_c2 = uniforms.view_rotation_col2.xyz;

    var coverage_direction = v_can;
    var bowl_visible = true;
    if (uniforms.resolution.z > 0.5) {
        let bowl_steps = select(24u, 16u, inspector);
        let point = bowl_point(vec3f(0.0, -1.5, 0.0), v_can, bowl_steps);
        let eye = vec3f(0.0, -2.5, uniforms.resolution.w);
        coverage_direction = normalize(point.xyz - eye);
        let visible_point = bowl_point(eye, coverage_direction, bowl_steps);
        bowl_visible = point.w > 0.5 && visible_point.w > 0.5
            && length(point.xyz - visible_point.xyz) < 0.002;
    }
    let v_cam_unnorm = vec3f(
        dot(rot_c0, coverage_direction),
        dot(rot_c1, coverage_direction),
        dot(rot_c2, coverage_direction)
    );
    let v_cam = normalize(v_cam_unnorm);

    let fov = uniforms.camera_params.x;
    let distortion = uniforms.camera_params.y;
    let aspect = max(uniforms.camera_params.z, 0.001);

    let full_coverage = uniforms.inspector_params.z > 0.5;
    var in_view = full_coverage;
    var u_cam = select(-1.0, 0.5, full_coverage);
    var v_cam_coord = select(-1.0, 0.5, full_coverage);

    let z = v_cam.z;
    // Full ERP coverage must bypass inverse output-camera math (including tan at 360 degrees).
    if (!full_coverage && uniforms.resolution.z > 0.5 && z > 0.0 && bowl_visible) {
        let effective_fov = min(fov, 150.0) + max(fov - 150.0, 0.0) * (2.0 / 3.0);
        let scale = tan(radians(effective_fov) * 0.5);
        u_cam = (v_cam.x / z / scale + 1.0) * 0.5;
        v_cam_coord = (v_cam.y / z / scale * aspect + 1.0) * 0.5;
        in_view = u_cam >= 0.0 && u_cam <= 1.0 && v_cam_coord >= 0.0 && v_cam_coord <= 1.0;
    } else if (!full_coverage && uniforms.resolution.z <= 0.5 && z + distortion > 0.0) {
        let scale = tan(radians(fov) * 0.5);
        let denominator = z + distortion;
        u_cam = (v_cam.x / denominator / (aspect * scale) + 1.0) * 0.5;
        v_cam_coord = (v_cam.y / denominator / scale + 1.0) * 0.5;
        in_view = u_cam >= 0.0 && u_cam <= 1.0 && v_cam_coord >= 0.0 && v_cam_coord <= 1.0;
    }

    var footprint_edge = false;
    if (in_view) {
        let dist_to_edge = min(min(u_cam, 1.0 - u_cam), min(v_cam_coord, 1.0 - v_cam_coord));
        if (dist_to_edge < 0.02) {
            footprint_edge = true;
            if (!inspector) {
                color = mix(color, vec3f(1.0, 0.85, 0.2), 0.85);
            }
        } else {
            color = color * 1.25 + vec3f(0.06, 0.06, 0.03);
        }
    } else {
        color = color * 0.72;
    }

    let light_dir = normalize(vec3f(0.3, -0.35, 0.88));
    let diffuse = max(dot(v_obs, light_dir), 0.0);
    let lighting = 0.72 + 0.28 * diffuse;
    color = color * lighting;

    let fresnel = pow(1.0 - z_obs, 3.0) * 0.15;
    color = color + vec3f(fresnel);

    if (inspector) {
        // Differentiate the direction, not atan2, so the +/-PI seam stays thin.
        let lon_scale = max(dot(v_can.xz, v_can.xz), 1e-6);
        let lon_pixel = max(length(vec2f(
            v_can.z * dx.x - v_can.x * dx.z,
            v_can.z * dy.x - v_can.x * dy.z
        )) / lon_scale, 1e-6);
        let lat_pixel = max(length(vec2f(dx.y, dy.y)) / sqrt(lon_scale), 1e-6);
        let grid_distance = min(lon_dist / lon_pixel, lat_dist / lat_pixel);
        let grid_coverage = 1.0 - smoothstep(0.5, 1.25, grid_distance);
        // abs(lon), rather than a great-circle plane, excludes the 180-degree meridian.
        let zero_distance = min(abs(lon) / lon_pixel, abs(lat) / lat_pixel);
        let zero_coverage = 1.0 - smoothstep(0.5, 1.25, zero_distance);
        // Share one coverage/alpha so intersections never accumulate opacity.
        let red_weight = clamp(zero_coverage / max(grid_coverage, 1e-6), 0.0, 1.0);
        color = mix(color, vec3f(1.0, 1.0 - red_weight, 0.0), 0.5 * grid_coverage);
        if (front_marker) {
            color = mix(color, vec3f(0.3, 0.85, 1.0), 0.35);
        }
        if (footprint_edge) {
            color = mix(color, vec3f(1.0, 0.85, 0.2), 0.85);
        }
    }

    return vec4f(color, edge_aa);
}
