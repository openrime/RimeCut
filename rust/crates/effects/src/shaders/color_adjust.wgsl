// RimeCut grading: exposure, brightness, contrast, hue, saturation.
//
// Params are alphabetically packed in five flat float slots:
//   [0] brightness  [1] contrast  [2] exposure  [3] hue
//   [4] saturation (u.params[1][0])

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

fn rotate_hue(rgb: vec3f, turns: f32) -> vec3f {
    let max_rgb = max(rgb.r, max(rgb.g, rgb.b));
    let min_rgb = min(rgb.r, min(rgb.g, rgb.b));
    let chroma = max_rgb - min_rgb;
    if (chroma == 0.0) {
        return rgb;
    }

    var hue: f32;
    if (rgb.r == max_rgb) {
        hue = (rgb.g - rgb.b) / chroma;
        if (rgb.g < rgb.b) {
            hue += 6.0;
        }
    } else if (rgb.g == max_rgb) {
        hue = (rgb.b - rgb.r) / chroma + 2.0;
    } else {
        hue = (rgb.r - rgb.g) / chroma + 4.0;
    }

    hue = fract(hue / 6.0 + turns);
    let sector = hue * 6.0;
    let secondary = chroma * (1.0 - abs(sector % 2.0 - 1.0));
    var rotated: vec3f;
    if (sector < 1.0) {
        rotated = vec3f(chroma, secondary, 0.0);
    } else if (sector < 2.0) {
        rotated = vec3f(secondary, chroma, 0.0);
    } else if (sector < 3.0) {
        rotated = vec3f(0.0, chroma, secondary);
    } else if (sector < 4.0) {
        rotated = vec3f(0.0, secondary, chroma);
    } else if (sector < 5.0) {
        rotated = vec3f(secondary, 0.0, chroma);
    } else {
        rotated = vec3f(chroma, 0.0, secondary);
    }
    return rotated + vec3f(min_rgb);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let source = textureSample(input_texture, input_sampler, input.tex_coord);
    let brightness = u.params[0][0];
    let contrast = u.params[0][1];
    let exposure = u.params[0][2];
    let hue = u.params[0][3];
    let saturation = u.params[1][0];

    var rgb = source.rgb * exp2(exposure);
    if (brightness != 0.0) {
        rgb += vec3f(brightness);
    }
    rgb = (rgb - vec3f(0.5)) * contrast + vec3f(0.5);

    if (hue != 0.0) {
        rgb = rotate_hue(rgb, hue);
    }

    let luma = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
    rgb = mix(vec3f(luma), rgb, saturation);
    return vec4f(rgb, source.a);
}
