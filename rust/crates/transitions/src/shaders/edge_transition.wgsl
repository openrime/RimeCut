// Ported from gl-transitions/EdgeTransition.glsl
// Author: Woohyun Kim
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
// u.params[0] = edge_brightness (default: 8.0)
// u.params[1] = edge_thickness (default: 0.001)

fn detectEdgeColor(c0: vec3f, c1: vec3f, c2: vec3f, c3: vec3f, c4: vec3f, c5: vec3f, c6: vec3f, c7: vec3f, c8: vec3f) -> vec4f {
  var dx: vec3f = 2.0 * abs(c7-c1) + abs(c2 - c6) + abs(c8 - c0);
	var dy: vec3f = 2.0 * abs(c3-c5) + abs(c6 - c8) + abs(c0 - c2);
  var delta: f32 = length(0.25 * (dx + dy) * 0.5);
	return vec4f(clamp(u.params[0][0] * delta, 0.0, 1.0) * c4, 1.0);
}

fn getFromEdgeColor(uv: vec2f) -> vec4f {
	var c0: vec3f = getFromColor(uv + u.params[0][1] * vec2f(-1, -1)).rgb;
	var c1: vec3f = getFromColor(uv + u.params[0][1] * vec2f(-1, 0)).rgb;
	var c2: vec3f = getFromColor(uv + u.params[0][1] * vec2f(-1, 1)).rgb;
	var c3: vec3f = getFromColor(uv + u.params[0][1] * vec2f(0, -1)).rgb;
	var c4: vec3f = getFromColor(uv + u.params[0][1] * vec2f(0, 0)).rgb;
	var c5: vec3f = getFromColor(uv + u.params[0][1] * vec2f(0, 1)).rgb;
	var c6: vec3f = getFromColor(uv + u.params[0][1] * vec2f(1, -1)).rgb;
	var c7: vec3f = getFromColor(uv + u.params[0][1] * vec2f(1, 0)).rgb;
	var c8: vec3f = getFromColor(uv + u.params[0][1] * vec2f(1, 1)).rgb;
	return detectEdgeColor(c0, c1, c2, c3, c4, c5, c6, c7, c8);
}

fn getToEdgeColor(uv: vec2f) -> vec4f {
	var c0: vec3f = getToColor(uv + u.params[0][1] * vec2f(-1, -1)).rgb;
	var c1: vec3f = getToColor(uv + u.params[0][1] * vec2f(-1, 0)).rgb;
	var c2: vec3f = getToColor(uv + u.params[0][1] * vec2f(-1, 1)).rgb;
	var c3: vec3f = getToColor(uv + u.params[0][1] * vec2f(0, -1)).rgb;
	var c4: vec3f = getToColor(uv + u.params[0][1] * vec2f(0, 0)).rgb;
	var c5: vec3f = getToColor(uv + u.params[0][1] * vec2f(0, 1)).rgb;
	var c6: vec3f = getToColor(uv + u.params[0][1] * vec2f(1, -1)).rgb;
	var c7: vec3f = getToColor(uv + u.params[0][1] * vec2f(1, 0)).rgb;
	var c8: vec3f = getToColor(uv + u.params[0][1] * vec2f(1, 1)).rgb;
	return detectEdgeColor(c0, c1, c2, c3, c4, c5, c6, c7, c8);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let uv = input.uv;
  var start: vec4f = mix(getFromColor(uv), getFromEdgeColor(uv), clamp(2.0 * u.progress, 0.0, 1.0));
  var end_col: vec4f = mix(getToEdgeColor(uv), getToColor(uv), clamp(2.0 * (u.progress - 0.5), 0.0, 1.0));
  return mix(
    start,
    end_col,
    u.progress
  );
}
