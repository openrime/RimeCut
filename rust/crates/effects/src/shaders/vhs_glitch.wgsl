// Ported from ISF: VHS Glitch.fs
// Credit: David Lublin, original by Staffan Widegarn Åhlvik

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
// u.params[0] = analogDistort
// u.params[1] = autoScan
// u.params[2] = bleedAmount
// u.params[3] = bleedDistort
// u.params[4] = bleedRange
// u.params[5..8] = colorBleedC
// u.params[9..12] = colorBleedL
// u.params[13..16] = colorBleedR
// Note: params[16] max, some params overflow

fn glsl_mod(x: f32, y: f32) -> f32 {
    return x - y * floor(x / y);
}

const tau: f32 = 6.28318530718;

fn rand(co: vec3f) -> f32 {
	return abs(glsl_mod(sin(dot(co.xyz, vec3f(12.9898, 78.233, 45.5432))) * 43758.5453, 1.0));
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var autoScan = u.params[0][1] > 0.5;
	var scanFollow = u.params[1][0] > 0.5;
	var analogDistort = u.params[0][0];
	var xScanline = u.params[1][1];
	var xScanlineSize = u.params[1][3];
	var xScanline2 = u.params[1][2];
	var xScanlineSize2 = u.params[2][0];
	var yScanline = u.params[2][1];
	var yScanlineAmount = u.params[2][2];
	var bleedAmount = u.params[0][2];
	var bleedDistort = u.params[0][3];
	var bleedRange = u.params[2][3];
	var grainLevel = u.params[3][0];

	var actualXLine: f32 = 0.0;
	if (!autoScan) {
		actualXLine = xScanline;
	} else {
		actualXLine = glsl_mod(xScanline + ((1.0 + sin(0.34 * u.time)) / 2.0 + (1.0 + sin(u.time)) / 3.0 + (1.0 + cos(2.1 * u.time)) / 3.0 + (1.0 + cos(0.027 * u.time)) / 2.0) / 3.5, 1.0);
	}

	var actualXLineWidth: f32 = 0.0;
	if (!autoScan) {
		actualXLineWidth = xScanlineSize;
	} else {
		actualXLineWidth = xScanlineSize + ((1.0 + sin(1.2 * u.time)) / 2.0 + (1.0 + cos(3.91 * u.time)) / 3.0 + (1.0 + cos(0.014 * u.time)) / 2.0) / 3.5;
	}

	var loc: vec2f = input.tex_coord;
	var vhs: vec4f = textureSample(input_texture, input_sampler, loc);
	var dx: f32 = 1.0 + actualXLineWidth / 25.0 - abs(distance(loc.y, actualXLine));
	var dx2: f32 = 1.0 + xScanlineSize2 / 10.0 - abs(distance(loc.y, xScanline2));
	var dy: f32 = (1.0 - abs(distance(loc.y, yScanline)));
	if (autoScan) {
		dy = (1.0 - abs(distance(loc.y, glsl_mod(yScanline + u.time, 1.0))));
	}

	dy = select(2.0 * (1.0 - dy), 2.0 * dy, (dy > 0.5));

	var rX: f32 = 0.0;
	if (scanFollow) {
		rX = rand(vec3f(dy, actualXLine, analogDistort));
	} else {
		rX = rand(vec3f(dy, bleedAmount, analogDistort));
	}
	var xTime: f32 = select(2.0 * (1.0 - actualXLine), 2.0 * actualXLine, (actualXLine > 0.5));

	loc.x += yScanlineAmount * dy * 0.025 + analogDistort * rX / (u.resolution.x / 2.0);

	if (dx2 > 1.0 - xScanlineSize2 / 10.0) {
		var rX2: f32 = (dy * rand(vec3f(dy, dx2, dx + u.time)) + dx2) / 4.0;
		var distortAmount: f32 = analogDistort * (sin(rX * tau / dx2) + cos(rX * tau * 0.78 / dx2)) / 10.0;
		loc.x += (1.0 + distortAmount * sin(tau * (loc.x) / rX2) - 1.0) / 15.0;
	}
	if (dx > 1.0 - actualXLineWidth / 25.0) {
		loc.y = actualXLine;
	}

	loc.x = glsl_mod(loc.x, 1.0);
	loc.y = glsl_mod(loc.y, 1.0);

	var c: vec4f = textureSample(input_texture, input_sampler, loc);
	var x: f32 = (loc.x * 320.0) / 320.0;
	var y: f32 = (loc.y * 240.0) / 240.0;
	var bleed: f32 = 0.0;

	if (scanFollow) {
		c -= rand(vec3f(x, y, xTime)) * xTime / (5.0 - grainLevel);
	} else {
		c -= rand(vec3f(x, y, bleedAmount)) * (bleedAmount / 20.0) / (5.0 - grainLevel);
	}

	if (bleedAmount > 0.0) {
		bleed += textureSample(input_texture, input_sampler, loc + vec2f(0.01, 0.0)).r;
		bleed += textureSample(input_texture, input_sampler, loc + bleedRange * vec2f(0.02, 0.0)).r;
		bleed += textureSample(input_texture, input_sampler, loc + bleedRange * vec2f(0.01, 0.01)).r;
		bleed += textureSample(input_texture, input_sampler, loc + bleedRange * vec2f(-0.02, 0.02)).r;
		bleed += textureSample(input_texture, input_sampler, loc + bleedRange * vec2f(0.0, -0.03)).r;
		bleed /= 6.0;
		bleed *= bleedAmount;
	}

	if (bleed > 0.1) {
		var bleedFreq: f32 = 1.0;
		var bleedX: f32 = 0.0;
		if (autoScan) {
			bleedX = x + bleedDistort * (yScanlineAmount + (1.5 + cos(u.time / 13.0 + tau * (bleedDistort + (1.0 - loc.y)))) / 2.0) * sin((u.time / 9.0 + bleedDistort) * tau + loc.y * loc.y * tau * bleedFreq) / 8.0;
		} else {
			bleedX = x + (yScanlineAmount + (1.0 + sin(tau * (bleedDistort + loc.y))) / 2.0) * sin(bleedDistort * tau + loc.y * loc.y * tau * bleedFreq) / 10.0;
		}
		var colorBleed: vec4f = vec4f(0.0);
		if (bleedX < 0.5) {
			colorBleed = mix(vec4f(u.params[3][1], u.params[3][2], u.params[3][3], 1.0), vec4f(u.params[1][1], u.params[1][2], u.params[1][3], 1.0), 2.0 * bleedX);
		} else {
			colorBleed = mix(vec4f(u.params[3][1], u.params[3][2], u.params[3][3], 1.0), vec4f(u.params[1][1], u.params[1][2], u.params[1][3], 1.0), 2.0 - 2.0 * bleedX);
		}
		if (scanFollow) {
			c += bleed * max(xScanlineSize, xTime) * colorBleed;
		} else {
			c += bleed * colorBleed;
		}
	}
	return c;
}
