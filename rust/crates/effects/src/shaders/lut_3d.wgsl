// Cube LUTs use integer texture loads and explicit interpolation so RGBA32Float
// does not require the optional float-filtering feature.
struct EffectUniforms {
    resolution: vec2f,
    time: f32,
    _pad: f32,
    params: array<vec4f, 8>,
}

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

@group(0) @binding(0) var input_texture: texture_2d<f32>;
@group(0) @binding(1) var input_sampler: sampler;
@group(1) @binding(0) var<uniform> u: EffectUniforms;
@group(2) @binding(0) var lut_table: texture_3d<f32>;
@group(3) @binding(0) var lut_shaper: texture_2d<f32>;

fn shaper_channel(value: f32, channel: u32) -> f32 {
    let size = i32(u.params[2].x);
    let position = clamp(value, 0.0, 1.0) * f32(size - 1);
    let lower = i32(floor(position));
    let upper = min(lower + 1, size - 1);
    let fraction = position - f32(lower);
    let low_value = textureLoad(lut_shaper, vec2i(lower, 0), 0).rgb[channel];
    let high_value = textureLoad(lut_shaper, vec2i(upper, 0), 0).rgb[channel];
    return mix(low_value, high_value, fraction);
}

fn sample_cube(coordinate: vec3f) -> vec3f {
    let dimensions = textureDimensions(lut_table);
    let position = clamp(coordinate, vec3f(0.0), vec3f(1.0)) * vec3f(dimensions - vec3<u32>(1u));
    let lower = vec3i(floor(position));
    let upper = min(lower + vec3i(1), vec3i(dimensions) - vec3i(1));
    let fraction = position - vec3f(lower);

    let c00 = mix(
        textureLoad(lut_table, vec3i(lower.x, lower.y, lower.z), 0).rgb,
        textureLoad(lut_table, vec3i(upper.x, lower.y, lower.z), 0).rgb,
        fraction.x,
    );
    let c10 = mix(
        textureLoad(lut_table, vec3i(lower.x, upper.y, lower.z), 0).rgb,
        textureLoad(lut_table, vec3i(upper.x, upper.y, lower.z), 0).rgb,
        fraction.x,
    );
    let c01 = mix(
        textureLoad(lut_table, vec3i(lower.x, lower.y, upper.z), 0).rgb,
        textureLoad(lut_table, vec3i(upper.x, lower.y, upper.z), 0).rgb,
        fraction.x,
    );
    let c11 = mix(
        textureLoad(lut_table, vec3i(lower.x, upper.y, upper.z), 0).rgb,
        textureLoad(lut_table, vec3i(upper.x, upper.y, upper.z), 0).rgb,
        fraction.x,
    );
    return mix(mix(c00, c10, fraction.y), mix(c01, c11, fraction.y), fraction.z);
}


@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let color = textureSample(input_texture, input_sampler, input.tex_coord);
    let domain_min = u.params[0].yzw;
    let domain_max = u.params[1].xyz;
    var coordinate = (color.rgb - domain_min) / (domain_max - domain_min);
    if (u.params[2].x > 1.0) {
        coordinate = vec3f(
            shaper_channel(coordinate.r, 0u),
            shaper_channel(coordinate.g, 1u),
            shaper_channel(coordinate.b, 2u),
        );
    }
    let graded = sample_cube(coordinate);
    return vec4f(mix(color.rgb, graded, u.params[0].x), color.a);
}
