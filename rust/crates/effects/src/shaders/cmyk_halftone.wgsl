// Ported from ISF: CMYK Halftone.fs
// Credit: by zoidberg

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
// u.params[0] = gridSize
// u.params[1] = smoothing

const gridRot: vec4f = vec4f(15.0, 45.0, 0.0, 75.0);

fn RGBAtoCMYK(inColor: vec4f) -> vec4f {
	var ret: vec4f = vec4f(0.0);
	ret.w = 1.0 - max(max(inColor.x, inColor.y), inColor.z);
	ret.x = (1.0-inColor.x-ret.w)/(1.0-ret.w);
	ret.y = (1.0-inColor.y-ret.w)/(1.0-ret.w);
	ret.z = (1.0-inColor.z-ret.w)/(1.0-ret.w);
	return ret;
}
fn CMYKtoRGBA(inColor: vec4f) -> vec4f {
	var rgb: vec3f = (1.0-inColor.xyz)*(1.0-inColor.w);
	return vec4f(rgb, 1.0);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	//	a halftone is an overlapping series of grids of dots
	//	each grid of dots is rotated by a different amount
	//	the size of the dots determines the colors. the shape of the dot should never change (always be a dot with regular edges)
	
	var cmykAmounts: vec4f = vec4f(0.0);
	
	//	for each of the channels (i) of CMYK...
	for (var i: i32 = 0; i<4; i = i + 1)	{
		//	figure out the rotation of the grid in radians
		var rotRad: f32 = radians(gridRot[i]);
		//	the grids are rotated counter-clockwise- to find the nearest dot, take the fragment pixel loc, 
		//	rotate it clockwise, and split by the grid to find the center of the dot. then rotate this 
		//	coord counter-clockwise to yield the location of the center of the dot in pixel coords local to the render space
		var ccTrans: mat2x2f = mat2x2f(vec2f(cos(rotRad), sin(rotRad)), vec2f(-1.0*sin(rotRad), cos(rotRad)));
		var cTrans: mat2x2f = mat2x2f(vec2f(cos(rotRad), -1.0*sin(rotRad)), vec2f(sin(rotRad), cos(rotRad)));
		
		//	render loc -> grid loc -> grid dot loc -> grid dot loc in render coords -> pixel color under grid dot loc
		var gridFragLoc: vec2f = cTrans * input.position.xy;
		var gridDotLoc: vec2f = vec2f(floor(gridFragLoc.x/u.params[0][0])*u.params[0][0], floor(gridFragLoc.y/u.params[0][0])*u.params[0][0]);
		gridDotLoc = gridDotLoc + vec2f(u.params[0][0]/2.0);
		var renderDotLoc: vec2f = ccTrans * gridDotLoc;
		var renderDotImageColorRGB: vec4f = textureLoad(input_texture, vec2i(renderDotLoc), 0);
		var renderDotImageColorCMYK: vec4f = RGBAtoCMYK(renderDotImageColorRGB);
		
		var channelAmount: f32 = renderDotImageColorCMYK[i];
		var dotRadius: f32 = channelAmount * (u.params[0][0]/2.0);
		var fragDistanceToGridCenter: f32 = distance(input.position.xy, renderDotLoc);
		//	the amount of the channel depends on the distance to the center of the grid, the size of the dot, and u.params[1]
		var smoothDist: f32 = u.params[0][1] * (u.params[0][0]/6.0);
		cmykAmounts[i] += smoothstep(dotRadius, dotRadius-(dotRadius*u.params[0][1]), fragDistanceToGridCenter);
	}
	
	return CMYKtoRGBA(cmykAmounts);
}
