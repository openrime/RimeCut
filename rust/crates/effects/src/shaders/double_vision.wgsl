// Ported from ISF: Double Vision.fs
// Credit: by VIDVOX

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
// u.params[0] = hShift
// u.params[1] = mixAmount1
// u.params[2] = mixAmount2
// u.params[3] = vShift

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var loc: vec2f = input.tex_coord;
	var shift: vec2f = vec2f(u.params[0][0], u.params[0][3]);

	//	zoom slightly so that there aren't out of range pixels
	var zoomAmount: f32 = 1.0 + 2.0 * max(u.params[0][0], u.params[0][3]);
	var modifiedCenter: vec2f = vec2f(0.5,0.5);
	loc.x = (loc.x - modifiedCenter.x)*(1.0/zoomAmount) + modifiedCenter.x;
	loc.y = (loc.y - modifiedCenter.y)*(1.0/zoomAmount) + modifiedCenter.y;
	
	var color: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var colorL: vec4f = textureSample(input_texture, input_sampler, clamp(loc - shift,vec2f(0.0),vec2f(1.0)));
	var colorR: vec4f = textureSample(input_texture, input_sampler, clamp(loc + shift,vec2f(0.0),vec2f(1.0)));
	
	var outColor: vec4f = mix(min(colorL, colorR), max(colorL, colorR), u.params[0][1]);
	outColor =  mix(min(outColor, color), max(outColor, color), u.params[0][2]);
	
	return outColor;
}
