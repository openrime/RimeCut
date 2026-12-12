// Ported from ISF: Bad TV.fs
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
// u.params[0] = distortion1
// u.params[1] = distortion2
// u.params[2] = noiseLevel
// u.params[3] = scanLineIntensity
// u.params[4] = scanLineOffset
// u.params[5] = scanLineThickness
// u.params[6] = scroll
// u.params[7] = speed

const C_NOISE: vec4f = vec4f(0.211324865405187,0.366025403784439,-0.577350269189626,0.024390243902439);

fn mod289_3(x: vec3f) -> vec3f {
	return x - floor(x * (1.0 / 289.0)) * 289.0;
}

fn mod289_2(x: vec2f) -> vec2f {
	return x - floor(x * (1.0 / 289.0)) * 289.0;
}

fn permute(x: vec3f) -> vec3f {
	return mod289_3(((x*34.0)+1.0)*x);
}

fn snoise(v: vec2f) -> f32 {
	var i: vec2f = floor(v + dot(v, C_NOISE.yy) );
	var x0: vec2f = v - i + dot(i, C_NOISE.xx);

	var i1: vec2f = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), x0.x > x0.y);
	var x12: vec4f = vec4f(x0.x, x0.y, x0.x, x0.y) + C_NOISE.xxzz;
	var x12_xy: vec2f = vec2f(x12.x - i1.x, x12.y - i1.y);
	x12 = vec4f(x12_xy.x, x12_xy.y, x12.z, x12.w);

	i = mod289_2(i);
	var p: vec3f = permute( permute( i.y + vec3f(0.0, i1.y, 1.0 ))+ i.x + vec3f(0.0, i1.x, 1.0 ));

	var m: vec3f = max(vec3f(0.5) - vec3f(dot(x0,x0), dot(vec2f(x12.x,x12.y),vec2f(x12.x,x12.y)), dot(vec2f(x12.z,x12.w),vec2f(x12.z,x12.w))), vec3f(0.0));
	m = m*m ;
	m = m*m ;

	var x_val: vec3f = 2.0 * fract(p * C_NOISE.www) - 1.0;
	var h: vec3f = abs(x_val) - 0.5;
	var ox: vec3f = floor(x_val + 0.5);
	var a0: vec3f = x_val - ox;

	m *= 1.79284291400159 - 0.85373472095314 * ( a0*a0 + h*h );

	var g: vec3f = vec3f(0.0);
	g = vec3f(a0.x * x0.x + h.x * x0.y,
	          a0.y * x12.x + h.y * x12.z,
	          a0.z * x12.y + h.z * x12.w);
	return 130.0 * dot(m, g);
}

const tau: f32 = 6.28318530718;

fn pattern(pt: vec2f) -> vec2f {
	var s: f32 = 0.0;
	var c: f32 = 1.0;
	var tex: vec2f = pt * u.resolution;
	var point: vec2f = vec2f( c * tex.x - s * tex.y, s * tex.x + c * tex.y ) * (1.0/u.params[1][1]);
	var d: f32 = point.y;

	return vec2f(sin(d + u.params[1][0] * tau + cos(pt.x * tau)), cos(d + u.params[1][0] * tau + sin(pt.y * tau)));
}

fn rand_bt(co: vec2f) -> f32 {
    return fract(sin(dot(co.xy ,vec2f(12.9898,78.233))) * 43758.5453);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
	var p: vec2f = input.tex_coord;
	var ty: f32 = u.time*u.params[1][3];
	var yt: f32 = p.y - ty;

	var offset: f32 = snoise(vec2f(yt*3.0,0.0))*0.2;
	offset = pow( offset*u.params[0][0],3.0)/max(u.params[0][0],0.001);
	offset += snoise(vec2f(yt*50.0,0.0))*u.params[0][1]*0.001;
	var adjusted: vec2f = vec2f(fract(p.x + offset),fract(p.y-u.params[1][2]) );
	var result: vec4f = textureSample(input_texture, input_sampler, adjusted);
	var pat: vec2f = pattern(adjusted);
	var shift: vec3f = u.params[0][3] * vec3f(0.3 * pat.x, 0.59 * pat.y, 0.11) / 2.0;
	var result_rgb: vec3f = (1.0 + u.params[0][3] / 2.0) * result.rgb + shift + (rand_bt(adjusted * u.time) - 0.5) * u.params[0][2];
	result = vec4f(result_rgb, result.a);
	return result;
}
