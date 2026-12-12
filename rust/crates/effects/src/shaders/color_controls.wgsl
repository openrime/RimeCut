// Ported from ISF: Color Controls.fs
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
// u.params[0] = bright
// u.params[1] = contrast
// u.params[2] = hue
// u.params[3] = saturation

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

fn rgb2hsv(c: vec3f) -> vec3f {
	var K: vec4f = vec4f(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
	var p: vec4f = select(vec4f(c.bg, K.wz), vec4f(c.gb, K.xy), c.b < c.g);
	var q: vec4f = select(vec4f(p.xyw, c.r), vec4f(c.r, p.yzx), p.x < c.r);

	var d: f32 = q.x - min(q.w, q.y);
	var e: f32 = 1.0e-10;
	return vec3f(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

fn hsv2rgb(c: vec3f) -> vec3f {
	var K: vec4f = vec4f(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
	var p: vec3f = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
	return c.z * mix(K.xxx, clamp(p - K.xxx, vec3f(0.0), vec3f(1.0)), c.y);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var tmpColorA: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var tmpColorB: vec4f = vec4f(0.0);
	tmpColorB = tmpColorA + vec4f(u.params[0][0], u.params[0][0], u.params[0][0], 0.0);
	var rgb_contrast: vec3f = ((vec3f(2.0) * (tmpColorB.rgb - vec3f(0.5))) * vec3f(u.params[0][1]) / vec3f(2.0)) + vec3f(0.5);
	var a_contrast: f32 = ((2.0 * (tmpColorB.a - 0.5)) * abs(u.params[0][1]) / 2.0) + 0.5;
	tmpColorA = vec4f(rgb_contrast, a_contrast);

	var hsv: vec3f = rgb2hsv(clamp(tmpColorA.rgb, vec3f(0.0), vec3f(1.0)));
	tmpColorB = vec4f(hsv, tmpColorA.a);

	var hue: f32 = glsl_mod((tmpColorB.x + u.params[0][2]), 1.0);
	var sat: f32 = tmpColorB.y * u.params[0][3];
	tmpColorB = vec4f(hue, sat, tmpColorB.z, tmpColorB.w);

	var rgb_out: vec3f = hsv2rgb(clamp(tmpColorB.xyz, vec3f(0.0), vec3f(1.0)));
	tmpColorA = vec4f(rgb_out, tmpColorB.a);

	return clamp(tmpColorA, vec4f(0.0), vec4f(1.0));
}
