// Ported from ISF: Solarize.fs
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
// u.params[0] = centerBrightness
// u.params[1] = colorize
// u.params[2] = inverse
// u.params[3] = powerCurve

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
	var inColor: vec4f = textureSample(input_texture, input_sampler, input.tex_coord);
	var hslColor_rgb: vec3f = rgb2hsv(inColor.rgb);
	var outH: f32 = hslColor_rgb.x;
	var outS: f32 = hslColor_rgb.y;
	var outB: f32 = hslColor_rgb.z;
	var outA: f32 = inColor.a;

	if (outB < u.params[0][0]) {
		outB = (1.0 - outB / u.params[0][0]) / u.params[0][0];
	} else {
		outB = (outB - u.params[0][0]) / u.params[0][0];
	}
	outB = pow(outB, u.params[0][3]);
	if (u.params[0][2] > 0.5) {
		outB = 1.0 - outB;
	}

	if (u.params[0][2] > 0.5) {
		outS = outS * (1.0 - hslColor_rgb.z) * u.params[0][1];
	} else {
		outS = outS * hslColor_rgb.z * u.params[0][1];
	}

	var out_rgb: vec3f = hsv2rgb(vec3f(outH, outS, outB));
	return vec4f(out_rgb, outA);
}
