// Ported from Lygia: color/tonemap/reinhard.glsl
// Credit: Erik Reinhard et al.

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
// u.params[0] = exposure

fn tonemapReinhard(v: vec3f) -> vec3f {
    return v / (1.0 + dot(v, vec3f(0.2126, 0.7152, 0.0722)));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let color = textureSample(input_texture, input_sampler, input.tex_coord);
    let exposure = u.params[0][0];
    let exposed = color.rgb * pow(2.0, exposure);
    return vec4f(tonemapReinhard(exposed), color.a);
}
