@group(0) @binding(0) var uploaded: texture_2d<f32>;

@vertex
fn vertex_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let vertices = array(vec2f(-1., -1.), vec2f(3., -1.), vec2f(-1., 3.));
    return vec4f(vertices[index], 0., 1.);
}

@fragment
fn fragment_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let rgba = textureLoad(uploaded, vec2i(position.xy), 0);
    let srgb = clamp(rgba.rgb, vec3f(0.), vec3f(1.));
    let linear = select(
        srgb / 12.92,
        pow((srgb + 0.055) / 1.055, vec3f(2.4)),
        srgb > vec3f(0.04045),
    );
    return vec4f(pow(linear, vec3f(1. / 2.2)), rgba.a);
}
