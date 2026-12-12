struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) normal: vec3f,
}

struct HelmetUniforms {
    rotation: vec4f,
    config: vec4f, // zoom, texture size, unused, unused
    color: vec4f,
}

@group(0) @binding(0) var<uniform> uniforms: HelmetUniforms;

fn rotate(q: vec4f, v: vec3f) -> vec3f {
    let t = 2.0 * cross(q.yzw, v);
    return v + q.x * t + cross(q.yzw, t);
}

// Match motion.wgsl: body FRD +X forward, +Y right, +Z down.
fn screen_basis(v: vec3f) -> vec3f { return vec3f(v.y, -v.z, -v.x); }

@vertex
fn vertex_main(
    @location(0) position: vec3f,
    @location(1) normal: vec3f,
) -> VertexOutput {
    let body_position = rotate(uniforms.rotation, position);
    let screen_position = screen_basis(body_position);
    let scale = (0.67 / 1.5) * uniforms.config.x;
    var output: VertexOutput;
    output.position = vec4f(
        screen_position.x * scale,
        screen_position.y * scale,
        clamp((3.4 - screen_position.z) / 4.4, 0.0, 1.0),
        1.0,
    );
    output.normal = normalize(screen_basis(rotate(uniforms.rotation, normal)));
    return output;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let light = normalize(vec3f(-0.45, 0.7, 1.0));
    let diffuse = 0.32 + 0.68 * max(dot(input.normal, light), 0.0);
    return vec4f(uniforms.color.rgb * diffuse, uniforms.color.a);
}
