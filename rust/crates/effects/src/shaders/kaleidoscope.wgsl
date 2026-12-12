// Ported from ISF: Kaleidoscope.fs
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
// u.params[0] = angle
// u.params[1..2] = center
// u.params[3] = sides
// u.params[4] = slidex
// u.params[5] = slidey

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn glsl_mod2(x: vec2f, y: vec2f) -> vec2f {
    return x - y * floor(x / y);
}

fn glsl_mod3(x: vec3f, y: vec3f) -> vec3f {
    return x - y * floor(x / y);
}

const tau: f32 = 6.28318530718;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
  // normalize to the vec2f(u.params[1], u.params[2])
	var loc: vec2f = u.resolution * vec2f(input.tex_coord[0],input.tex_coord[1]);
	var r: f32 = distance(vec2f(u.params[0][1], u.params[0][2])*u.resolution, loc);
	var a: f32 = atan2((loc.y-vec2f(u.params[0][1], u.params[0][2]).y*u.resolution.y),(loc.x-vec2f(u.params[0][1], u.params[0][2]).x*u.resolution.x));
	
	// kaleidoscope
	a = glsl_mod(a, tau/u.params[0][3]);
	a = abs(a - tau/u.params[0][3]/2.0);
	
	loc.x = r * cos(a + tau * u.params[0][0]);
	loc.y = r * sin(a + tau * u.params[0][0]);
	
	loc = (vec2f(u.params[0][1], u.params[0][2])*u.resolution + loc) / u.resolution;
	
	loc.x = glsl_mod(loc.x + u.params[1][0], 1.0);
	loc.y = glsl_mod(loc.y + u.params[1][1], 1.0);

	// sample the image
	if (loc.x < 0.0)	{
		loc.x = glsl_mod(abs(loc.x), 1.0);
	}
	if (loc.y < 0.0)	{
		loc.y = glsl_mod(abs(loc.y),1.0);
	}
	if (loc.x > 1.0)	{
		loc.x = glsl_mod(abs(1.0-loc.x),1.0);
	}
	if(loc.y > 1.0)	{
		loc.y = glsl_mod(abs(1.0-loc.y),1.0);	
	}
	return textureSample(input_texture, input_sampler, loc);;
}
