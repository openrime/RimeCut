// Ported from gl-transitions/Swirl.glsl
// Author: Sergey Kosarevsky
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
// ( http://www.linderdaum.com )
// ported by gre from https://gist.github.com/corporateshark/cacfedb8cca0f5ce3f7c

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    var UV = input.uv;
	var Radius: f32 = 1.0;

	var T: f32 = u.progress;

	UV -= vec2f( 0.5, 0.5 );

	var Dist: f32 = length(UV);

	if ( Dist < Radius )
	{
		var Percent: f32 = (Radius - Dist) / Radius;
		var A: f32 = select(mix(1.0, 0.0, (T - 0.5) / 0.5), mix(0.0, 1.0, T / 0.5), T <= 0.5);
		var Theta: f32 = Percent * Percent * A * 8.0 * 3.14159;
		var S: f32 = sin( Theta );
		var C: f32 = cos( Theta );
		UV = vec2f( dot(UV, vec2f(C, -S)), dot(UV, vec2f(S, C)) );
	}
	UV += vec2f( 0.5, 0.5 );

	var C0: vec4f = getFromColor(UV);
	var C1: vec4f = getToColor(UV);

	return mix( C0, C1, T );
}
