// Ported from gl-transitions/TopBottom.glsl
// Author: zhmy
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
const black: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);
const boundMin: vec2f = vec2f(0.0, 0.0);
const boundMax: vec2f = vec2f(1.0, 1.0);

fn inBounds(p: vec2f) -> bool {
    return all(boundMin < p) && all(p < boundMax);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
    var spfr: vec2f = vec2f(-1.0);
    var spto: vec2f = vec2f(-1.0);
    var size: f32 = mix(1.0, 3.0, u.progress*0.2);
    spto = (uv + vec2f(-0.5,-0.5))*vec2f(size,size)+vec2f(0.5,0.5);
    spfr = (uv + vec2f(0.0, 1.0 - u.progress));

    // Hoist all texture samples before non-uniform control flow
    var toSpfr: vec4f = getToColor(spfr);
    var fromSpto: vec4f = getFromColor(spto);

    if(inBounds(spfr)){
        return toSpfr;
    } else if(inBounds(spto)){
        return fromSpto * (1.0 - u.progress);
    } else{
        return black;
    }
}
