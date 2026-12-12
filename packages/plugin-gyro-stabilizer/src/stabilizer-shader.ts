import { STABILIZER_PROJECTION_WGSL } from "@rimecut/gyro-engine-wasm";

export const STABILIZER_SHADER_ID = "gyro-undistort-stabilize";

// packed_params layout (32 floats = 8 vec4):
// params[0] = vec4(inv_h[0], inv_h[1], inv_h[2], inv_h[3])
// params[1] = vec4(inv_h[4], inv_h[5], inv_h[6], inv_h[7])
// params[2] = vec4(inv_h[8], k0, k1, k2)
// params[3] = vec4(k3, fx, fy, cx)
// params[4] = vec4(cy, lens_correction_amount, fov, reserved)
// params[5] = vec4(output_width, output_height, reserved, reserved)
// params[6] = vec4(matrix_count, matrix_axis, preserve_fisheye, source_line_rs)
//
// `array<vec4f, 8>` 必须匹配 EffectUniformBuffer min_binding_size (144 bytes)。
export const STABILIZER_WGSL_SOURCE = /* wgsl */ `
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
@group(1) @binding(1) var<storage, read> matrices: array<f32>;

${STABILIZER_PROJECTION_WGSL}@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4<f32> {
    let vid_w = u.params[5].x;  // output_width (视频原始分辨率)
    let vid_h = u.params[5].y;  // output_height

    // Matrix lookup follows the physical sensor readout axis. Direction is
    // already encoded in the CPU-generated matrix order.
    let matrix_count = max(1u, u32(u.params[6].x));
    if (u.params[6].z > 0.5) {
        let size = vec2f(vid_w, vid_h);
        let last = size - 1.0;
        let pixel = fisheye_source_pixel(input.tex_coord * size - 0.5, matrix_count);
        if (!(all(pixel >= vec2f(-0.0001)) && all(pixel <= last + 0.0001))) {
            return vec4f(0.0, 0.0, 0.0, 1.0);
        }
        let uv = (clamp(pixel, vec2f(0.0), last) + 0.5) / size;
        return textureSampleLevel(input_texture, input_sampler, uv, 0.0);
    }
    let readout_coord = select(input.tex_coord.y, input.tex_coord.x, u.params[6].y > 0.5);
    let matrix_index = min(matrix_count-1u, u32(readout_coord*f32(matrix_count)));
    let out_pos = input.tex_coord * vec2<f32>(vid_w, vid_h);
    let source_px = flat_source_pixel(out_pos, matrix_index, matrix_count);

    if (source_px.x < -99998.0) {
        return vec4<f32>(0.0, 0.0, 0.0, 1.0);
    }

    // 源像素坐标 → UV [0,1]
    let uv = source_px / vec2<f32>(vid_w, vid_h);

    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
        return vec4<f32>(0.0, 0.0, 0.0, 1.0);
    }
    return textureSampleLevel(input_texture, input_sampler, uv, 0.0);
}
`;
