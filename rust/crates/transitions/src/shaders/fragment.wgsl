// Ported from gl-transitions/fragment.glsl
// Author: lbl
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
const POINTS: i32 = 10;

fn random(par: vec2f) -> f32 {
    return fract(sin(dot(par.xy, vec2f(12.9898, 78.233))) * 43758.5453);
}

fn random2(par: vec2f) -> vec2f {
    var rand: f32 = random(par);
    return vec2f(rand, random(par + rand));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    if (u.progress <= 0.0) { return getFromColor(uv); }
    if (u.progress >= 1.0) { return getToColor(uv); }

    const duration: f32 = 8.0;
    var time: f32 = u.progress * duration;
    var point: array<vec2f, 10>;
    for (var i: i32 = 0; i < POINTS; i++) {
        point[i] = random2(vec2f(f32(i)));
    }

    var col: vec4f = getToColor(uv);

    // Pre-compute all U coordinates and pre-sample textures
    // to avoid textureSample in non-uniform control flow
    var U_coords: array<vec2f, 10>;
    var U_samples: array<vec4f, 10>;
    for (var i: i32 = 0; i < POINTS; i++) {
        var dir: vec2f = normalize(random2(vec2f(f32(i), f32(i) + 11.0)));
        var v: f32 = (1.0 + random(dir) * 0.5) * 0.2;
        var ofst: vec2f = dir * clamp(time - 0.5, 0.0, duration) * v;
        U_coords[i] = uv - ofst;
        U_samples[i] = getFromColor(U_coords[i]);
    }

    for (var i: i32 = 0; i < POINTS; i++) {
        var U: vec2f = U_coords[i];

        if (U.x < 0.0 || U.x > 1.0 || U.y < 0.0 || U.y > 1.0) { continue; }

        var dist_i: f32 = distance(U, point[i]);
        var closest: bool = true;
        for (var j: i32 = 0; j < POINTS; j++) {
            if (distance(U, point[j]) < dist_i) {
                closest = false;
                break;
            }
        }

        if (closest) {
            col = U_samples[i];
            break;
        }
    }
    return col;
}
