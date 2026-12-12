// Ported from gl-transitions/burn0.glsl
// Author: liubailin2020@gmail.com
// License: MIT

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
// u.params[0..2] = burnColor (default: vec3(1.0, 0.5, 0.0))

fn random(st: vec2f) -> f32 {
    return fract(sin(dot(st.xy,
                         vec2f(12.9898,78.233)))*
        43758.5453123);
}

fn noise(st: vec2f) -> f32 {
    var i: vec2f = floor(st);
    var f: vec2f = fract(st);

    var a: f32 = random(i);
    var b: f32 = random(i + vec2f(1.0, 0.0));
    var c: f32 = random(i + vec2f(0.0, 1.0));
    var d: f32 = random(i + vec2f(1.0, 1.0));

    var uu: vec2f = f * f * (3.0 - 2.0 * f);

    return mix(a, b, uu.x) +
            (c - a)* uu.y * (1.0 - uu.x) +
            (d - b) * uu.x * uu.y;
}

const OCTAVES: i32 = 4;
fn fbm(st_in: vec2f) -> f32 {
    var st: vec2f = st_in;
    var value: f32 = 0.0;
    var amplitude: f32 = 0.5;
    for (var i: i32 = 0; i < OCTAVES; i++) {
        value += amplitude * noise(st);
        st *= 2.0;
        amplitude *= 0.5;
    }
    return value;
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    if (u.progress <= 0.0) { return getFromColor(uv); }
    if (u.progress >= 1.0) { return getToColor(uv); }
    var fromColor: vec4f = getFromColor(uv);
    var toColor: vec4f = getToColor(uv);
    var n: f32 = fbm(uv * 4.0);
    var l: f32 = smoothstep(u.progress, u.progress + 0.05, n);
    var edge: f32 = (1.0 - l) * l * 5.0;
    return mix(toColor, fromColor, l) + vec4f(vec3f(u.params[0][0], u.params[0][1], u.params[0][2]), 0.0) * edge;
}
