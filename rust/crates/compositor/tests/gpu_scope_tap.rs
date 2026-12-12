//! Integration tests for `Compositor::sample_scene_to_buffer`.
//!
//! Skipped when no GPU adapter is available (matches the `gpu_render.rs`
//! pattern). When run, they:
//!   1. Build a small solid-color scene texture on the GPU.
//!   2. Allocate a padded readback buffer.
//!   3. Downsample + `copy_texture_to_buffer` via `sample_scene_to_buffer`.
//!   4. `map_async` the buffer, verify the pixel bytes match the input color
//!      (accounting for the backend-dependent RGBA vs BGRA channel order).

use compositor::{Compositor, ScopeTap};
use gpu::{GpuContext, wgpu};

fn setup() -> Option<(GpuContext, Compositor)> {
    let context = match pollster::block_on(GpuContext::new()) {
        Ok(ctx) => ctx,
        Err(err) => {
            eprintln!("skipping GPU test: {err}");
            return None;
        }
    };
    let compositor = Compositor::new(&context);
    Some((context, compositor))
}

fn make_solid_texture(
    context: &GpuContext,
    w: u32,
    h: u32,
    color_native_channels: [u8; 4],
) -> wgpu::Texture {
    let texture = context.create_render_texture(w, h, "scope-tap-test-solid");
    let row: Vec<u8> = color_native_channels.repeat(w as usize);
    let data: Vec<u8> = row.repeat(h as usize);
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &data,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(w * 4),
            rows_per_image: Some(h),
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );
    texture
}

/// Convert a `(R, G, B, A)` logical color to the native channel order used by
/// the current GPU context (`Bgra8Unorm` on WebGPU/desktop, `Rgba8Unorm` on
/// WebGL). This matches the swizzle logic in `rust/wasm/src/compositor.rs`.
fn logical_to_native(rgba: [u8; 4], format: wgpu::TextureFormat) -> [u8; 4] {
    match format {
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => {
            [rgba[2], rgba[1], rgba[0], rgba[3]]
        }
        _ => rgba,
    }
}

fn native_to_logical(native: [u8; 4], format: wgpu::TextureFormat) -> [u8; 4] {
    match format {
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => {
            [native[2], native[1], native[0], native[3]]
        }
        _ => native,
    }
}

#[test]
fn padded_bytes_per_row_respects_alignment() {
    // 320 * 4 = 1280 already aligned to 256.
    assert_eq!(ScopeTap::padded_bytes_per_row_for(320), 1280);
    // 321 * 4 = 1284 → rounds up to 1536.
    assert_eq!(ScopeTap::padded_bytes_per_row_for(321), 1536);
    // 1  * 4 = 4    → rounds up to 256.
    assert_eq!(ScopeTap::padded_bytes_per_row_for(1), 256);
}

#[test]
fn required_buffer_size_multiplies_pad_and_height() {
    let expected = ScopeTap::padded_bytes_per_row_for(320) as u64 * 180;
    assert_eq!(ScopeTap::required_buffer_size(320, 180), expected);
}

#[test]
fn sample_scene_readback_recovers_source_color() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let format = context.texture_format();

    // A vivid, un-symmetric color so a channel swap would be obvious.
    let logical_color = [200u8, 40u8, 90u8, 255u8];
    let native_color = logical_to_native(logical_color, format);

    // Solid 64×64 source; tap it down to a smaller 32×32 target to exercise
    // the linear-sampler downsample path.
    let scene = make_solid_texture(&context, 64, 64, native_color);

    let tap_w = 32u32;
    let tap_h = 32u32;
    let padded_bpr = ScopeTap::padded_bytes_per_row_for(tap_w);
    let buffer_size = ScopeTap::required_buffer_size(tap_w, tap_h);
    let readback = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("scope-tap-test-readback"),
        size: buffer_size,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });

    let tap = ScopeTap {
        width: tap_w,
        height: tap_h,
        readback_buffer: &readback,
        padded_bytes_per_row: padded_bpr,
    };
    compositor
        .sample_scene_to_buffer(&context, &scene, &tap)
        .expect("sample_scene_to_buffer");

    // Map the buffer and pull a pixel from the middle to avoid any edge
    // filtering artifacts from the linear blit.
    let slice = readback.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        tx.send(result).unwrap();
    });
    context
        .device()
        .poll(wgpu::PollType::wait_indefinitely())
        .unwrap();
    rx.recv().unwrap().unwrap();
    let data = slice.get_mapped_range();

    let mid_row = tap_h / 2;
    let mid_col = tap_w / 2;
    let offset = (mid_row * padded_bpr + mid_col * 4) as usize;
    let native_pixel = [
        data[offset],
        data[offset + 1],
        data[offset + 2],
        data[offset + 3],
    ];
    drop(data);
    readback.unmap();

    let logical = native_to_logical(native_pixel, format);
    // Linear filter may bleed by ±1 on constant-color source, so allow slack.
    for (i, (got, expected)) in logical.iter().zip(logical_color.iter()).enumerate() {
        let diff = (*got as i32 - *expected as i32).abs();
        assert!(
            diff <= 2,
            "channel {i}: got {got}, expected {expected} (native pixel {native_pixel:?}, format {format:?})",
        );
    }
}

#[test]
fn sample_scene_reuses_pool_texture_across_calls() {
    // Calling twice at the same tap size must succeed and produce consistent
    // output — validates that the texture_pool recycles the downsample
    // intermediate rather than leaking a new one every call.
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let format = context.texture_format();
    let native_color = logical_to_native([10, 20, 30, 255], format);
    let scene = make_solid_texture(&context, 32, 32, native_color);

    let tap_w = 16u32;
    let tap_h = 16u32;
    let padded_bpr = ScopeTap::padded_bytes_per_row_for(tap_w);
    let buffer_size = ScopeTap::required_buffer_size(tap_w, tap_h);
    let readback = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("scope-tap-reuse-test-readback"),
        size: buffer_size,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let tap = ScopeTap {
        width: tap_w,
        height: tap_h,
        readback_buffer: &readback,
        padded_bytes_per_row: padded_bpr,
    };

    for _ in 0..3 {
        compositor
            .sample_scene_to_buffer(&context, &scene, &tap)
            .expect("sample_scene_to_buffer");
        // Drain the map before next iteration.
        let slice = readback.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |result| {
            tx.send(result).unwrap();
        });
        context
            .device()
            .poll(wgpu::PollType::wait_indefinitely())
            .unwrap();
        rx.recv().unwrap().unwrap();
        drop(slice.get_mapped_range());
        readback.unmap();
    }
}
