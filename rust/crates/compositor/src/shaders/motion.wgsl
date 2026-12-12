struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

struct MotionUniforms {
    rotation: vec4f,
    config: vec4f, // zoom, texture size, labels, cube hub
    show_axes: vec4f,
    axis_colors: array<vec4f, 3>,
    output_direction: vec4f, // world reference already inverse-observer rotated; w enables it
}

@group(0) @binding(0) var<uniform> uniforms: MotionUniforms;

struct Hit {
    distance: f32,
    normal: vec3f,
}

const FAR: f32 = 10000.0;

fn miss() -> Hit {
    return Hit(FAR, vec3f(0.0, 0.0, 1.0));
}

fn nearer(a: Hit, b: Hit) -> Hit {
    if (b.distance > 0.0 && b.distance < a.distance) { return b; }
    return a;
}

fn rotate(q: vec4f, v: vec3f) -> vec3f {
    let t = 2.0 * cross(q.yzw, v);
    return v + q.x * t + cross(q.yzw, t);
}

// Body FRD and local NED: +X forward (away), +Y right, +Z down.
// Screen/camera coordinates are right/up/toward; these maps are inverses.
fn screen_basis(v: vec3f) -> vec3f { return vec3f(v.y, -v.z, -v.x); }
fn observer_basis(v: vec3f) -> vec3f { return vec3f(-v.z, v.x, -v.y); }

fn sphere_hit(origin: vec3f, ray: vec3f) -> Hit {
    let b = dot(origin, ray);
    let disc = b * b - dot(origin, origin) + 0.15 * 0.15;
    if (disc < 0.0) { return miss(); }
    let t = -b - sqrt(disc);
    if (t <= 0.0) { return miss(); }
    return Hit(t, normalize(origin + t * ray));
}

fn cube_hit(origin: vec3f, ray: vec3f) -> Hit {
    let safe_ray = select(vec3f(1e-8), ray, abs(ray) > vec3f(1e-8));
    let t0 = (-vec3f(0.13) - origin) / safe_ray;
    let t1 = (vec3f(0.13) - origin) / safe_ray;
    let near = min(t0, t1);
    let far = max(t0, t1);
    let t = max(near.x, max(near.y, near.z));
    if (t <= 0.0 || t > min(far.x, min(far.y, far.z))) { return miss(); }
    let p = origin + t * ray;
    let a = abs(p);
    var normal = vec3f(sign(p.x), 0.0, 0.0);
    if (a.y > a.x && a.y >= a.z) { normal = vec3f(0.0, sign(p.y), 0.0); }
    if (a.z > a.x && a.z > a.y) { normal = vec3f(0.0, 0.0, sign(p.z)); }
    return Hit(t, normal);
}

fn disk_hit(origin: vec3f, ray: vec3f, axis: vec3f, height: f32, radius: f32, normal_sign: f32) -> Hit {
    let along = dot(ray, axis);
    if (abs(along) < 1e-7) { return miss(); }
    let t = (height - dot(origin, axis)) / along;
    let radial = origin + t * ray - height * axis;
    if (t <= 0.0 || dot(radial, radial) > radius * radius) { return miss(); }
    return Hit(t, axis * normal_sign);
}

// Exact ray intersections with a finite cylinder and capped cone. Nearest hit
// wins across all axes and hub, so foreshortening and occlusion are genuinely 3D.
fn arrow_hit(origin: vec3f, ray: vec3f, axis: vec3f) -> Hit {
    let h0 = dot(origin, axis);
    let hd = dot(ray, axis);
    let radial_origin = origin - h0 * axis;
    let radial_ray = ray - hd * axis;
    let a = dot(radial_ray, radial_ray);
    let b = dot(radial_origin, radial_ray);
    let c = dot(radial_origin, radial_origin) - 0.035 * 0.035;
    var hit = miss();
    let disc = b * b - a * c;
    if (a > 1e-8 && disc >= 0.0) {
        let root = sqrt(disc);
        let roots = vec2f((-b - root) / a, (-b + root) / a);
        for (var i = 0u; i < 2u; i += 1u) {
            let t = roots[i];
            let h = h0 + t * hd;
            if (t > 0.0 && h >= 0.0 && h <= 0.78) {
                hit = nearer(hit, Hit(t, normalize(radial_origin + t * radial_ray)));
            }
        }
    }
    hit = nearer(hit, disk_hit(origin, ray, axis, 0.0, 0.035, -1.0));
    // Cone base h=.74, radius=.12; apex h=1.04.
    let slope_sq = 0.16;
    let tip_offset = 1.04 - h0;
    let ca = a - slope_sq * hd * hd;
    let cb = b + slope_sq * tip_offset * hd;
    let cc = dot(radial_origin, radial_origin) - slope_sq * tip_offset * tip_offset;
    let cone_disc = cb * cb - ca * cc;
    var cone_roots = vec2f(FAR);
    if (abs(ca) > 1e-8 && cone_disc >= 0.0) {
        let root = sqrt(cone_disc);
        cone_roots = vec2f((-cb - root) / ca, (-cb + root) / ca);
    } else if (abs(ca) <= 1e-8 && abs(cb) > 1e-8) {
        cone_roots = vec2f(-cc / (2.0 * cb));
    }
    for (var i = 0u; i < 2u; i += 1u) {
        let t = cone_roots[i];
        let h = h0 + t * hd;
        if (t > 0.0 && t < FAR && h >= 0.74 && h <= 1.04) {
            let normal = radial_origin + t * radial_ray + slope_sq * (1.04 - h) * axis;
            let safe_normal = select(axis, normal, dot(normal, normal) > 1e-12);
            hit = nearer(hit, Hit(t, normalize(safe_normal)));
        }
    }
    hit = nearer(hit, disk_hit(origin, ray, axis, 0.74, 0.12, -1.0));
    return hit;
}

fn segment_distance(p: vec2f, a: vec2f, b: vec2f) -> f32 {
    let edge = b - a;
    return length(p - a - edge * clamp(dot(p - a, edge) / dot(edge, edge), 0.0, 1.0));
}

fn letter_distance(p: vec2f, index: u32) -> f32 {
    if (index == 0u) { // X
        return min(segment_distance(p, vec2f(-0.06, -0.08), vec2f(0.06, 0.08)),
            segment_distance(p, vec2f(-0.06, 0.08), vec2f(0.06, -0.08)));
    }
    if (index == 1u) { // Y
        return min(segment_distance(p, vec2f(0.0, 0.0), vec2f(0.0, -0.08)),
            min(segment_distance(p, vec2f(-0.06, 0.08), vec2f(0.0, 0.0)),
                segment_distance(p, vec2f(0.06, 0.08), vec2f(0.0, 0.0))));
    }
    // Z
    return min(segment_distance(p, vec2f(-0.06, 0.08), vec2f(0.06, 0.08)),
        min(segment_distance(p, vec2f(0.06, 0.08), vec2f(-0.06, -0.08)),
            segment_distance(p, vec2f(-0.06, -0.08), vec2f(0.06, -0.08))));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let camera_origin = vec3f(0.0, 0.0, 3.4);
    let screen = vec2f(input.tex_coord.x * 2.0 - 1.0, 1.0 - input.tex_coord.y * 2.0);
    let camera_ray = normalize(vec3f(screen * 1.5 / uniforms.config.x, -3.4));
    let q = uniforms.rotation;
    let inverse_q = vec4f(q.x, -q.yzw);
    let origin = rotate(inverse_q, observer_basis(camera_origin));
    let ray = rotate(inverse_q, observer_basis(camera_ray));
    var hit = miss();
    if (uniforms.config.w < 0.5) {
        hit = sphere_hit(origin, ray);
    } else if (uniforms.config.w < 1.5) {
        hit = cube_hit(origin, ray);
    }
    var color = vec4f(0.72, 0.77, 0.84, 1.0);
    let axes = array<vec3f, 3>(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
    for (var i = 0u; i < 3u; i += 1u) {
        if (uniforms.show_axes[i] > 0.5 && uniforms.axis_colors[i].a > 0.0) {
            let axis_hit = arrow_hit(origin, ray, axes[i]);
            if (axis_hit.distance < hit.distance) {
                hit = axis_hit;
                color = uniforms.axis_colors[i];
            }
        }
    }
    var normal = screen_basis(rotate(q, hit.normal));
    if (uniforms.output_direction.w > 0.5) {
        let reference = arrow_hit(camera_origin, camera_ray, screen_basis(uniforms.output_direction.xyz));
        if (reference.distance < hit.distance) {
            hit = reference;
            normal = hit.normal;
            color = vec4f(1.0, 0.82, 0.25, 1.0);
        }
    }
    let light = normalize(vec3f(-0.4, 0.65, 1.0));
    let diffuse = 0.38 + 0.62 * max(dot(normal, light), 0.0);
    var result = vec4f(color.rgb * diffuse, color.a);
    if (hit.distance == FAR) { result = vec4f(0.0); }
    if (uniforms.config.z > 0.5) {
        for (var i = 0u; i < 3u; i += 1u) {
            if (uniforms.show_axes[i] > 0.5 && uniforms.axis_colors[i].a > 0.0) {
                let center = screen_basis(rotate(q, axes[i] * 1.19));
                let t = (center.z - camera_origin.z) / camera_ray.z;
                if (t > 0.0 && t < hit.distance) {
                    let p = (camera_origin + t * camera_ray - center).xy;
                    let width = 3.0 / (uniforms.config.y * uniforms.config.x);
                    let alpha = 1.0 - smoothstep(0.012 - width, 0.012 + width, letter_distance(p, i));
                    if (alpha > 0.0) {
                        result = vec4f(uniforms.axis_colors[i].rgb, alpha * uniforms.axis_colors[i].a);
                        hit.distance = t;
                    }
                }
            }
        }
    }
    return result;
}
