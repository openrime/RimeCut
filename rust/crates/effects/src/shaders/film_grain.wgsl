// Film Grain effect
// Credit: hand-written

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

// Params mapping (sorted alphabetically):
// u.params[0] = intensity
// u.params[1] = size

fn hash12(p: vec2f) -> f32 {
    var p3 = fract(vec3f(p.x, p.y, p.x) * 0.1031);
    p3 += dot(p3, vec3f(p3.y + 33.33, p3.z + 33.33, p3.x + 33.33));
    return fract((p3.x + p3.y) * p3.z);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.tex_coord;
    let intensity = u.params[0][0];
    let grain_size = max(u.params[0][1], 0.5);

    let color = textureSample(input_texture, input_sampler, uv);

    let pixel = input.position.xy;
    let grain_coord = floor(pixel / grain_size);
    let time_seed = floor(u.time * 24.0);
    let noise = hash12(grain_coord + vec2f(time_seed * 17.13, time_seed * 31.71));
    let grain = (noise - 0.5) * intensity;

    return vec4f(clamp(color.rgb + vec3f(grain), vec3f(0.0), vec3f(1.0)), color.a);
}
