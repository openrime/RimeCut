// Ported from ISF: Pixellate.fs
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
// u.params[0] = cell_size
// u.params[1] = shape

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
// CALCULATE EDGES OF CURRENT CELL
	//	At 0.0 just do a pass-thru
	if (u.params[0][0] == 0.0)	{
		return textureSample(input_texture, input_sampler, input.tex_coord);
	}
		else	{
		// Position of current pixel
		var xy: vec2f =  vec2f(0.0); 
		xy.x = input.tex_coord[0];
		xy.y = input.tex_coord[1];

		// Left and right of tile
		var CellWidth: f32 = u.params[0][0];
		var CellHeight: f32 = u.params[0][0];
		if (i32(u.params[0][1])==0)	{
			CellHeight = u.params[0][0] * u.resolution.x / u.resolution.y;
		}

		var x1: f32 = floor(xy.x / CellWidth)*CellWidth;
		var x2: f32 = clamp((ceil(xy.x / CellWidth)*CellWidth), 0.0, 1.0);
		// Top and bottom of tile
		var y1: f32 = floor(xy.y / CellHeight)*CellHeight;
		var y2: f32 = clamp((ceil(xy.y / CellHeight)*CellHeight), 0.0, 1.0);

		// GET AVERAGE CELL COLOUR
		// Average left and right pixels
		var avgX: vec4f = (textureSample(input_texture, input_sampler, vec2f(x1, y1))+(textureSample(input_texture, input_sampler, vec2f(x2, y1)))) / 2.0;
		// Average top and bottom pixels
		var avgY: vec4f = (textureSample(input_texture, input_sampler, vec2f(x1, y1))+(textureSample(input_texture, input_sampler, vec2f(x1, y2)))) / 2.0;
		// Centre pixel
		var avgC: vec4f = textureSample(input_texture, input_sampler, vec2f(x1+(CellWidth/2.0), y2+(CellHeight/2.0)));	// Average the averages + centre
		var avgClr: vec4f = (avgX+avgY+avgC) / 3.0;

		return vec4f(avgClr);
	}
}
