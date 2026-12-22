//! Range handling in the native YUV→RGBA conversion.
//!
//! The native decode path converts NV12/P010 planes with its own shader,
//! while the Web path hands `VideoFrame` to the browser, which applies the
//! frame's colour space. Those two must agree, otherwise the same media looks
//! different depending on the selected codec backend.
//!
//! Broadcast video is limited range: luma occupies [16, 235] and chroma
//! [16, 240] rather than the full [0, 255]. A converter that samples Y
//! directly maps a black frame (Y=16) to RGB≈16 instead of 0, lifting blacks
//! and compressing contrast across the whole image.

use gpu::{GpuContext, YuvConverter, wgpu};

/// Converts a flat NV12 frame and returns the first pixel's RGB.
fn convert_flat(context: &GpuContext, luma: u8, chroma: u8) -> [u8; 3] {
    const SIZE: u32 = 2;
    let y = plane(
        context,
        "yuv-range-y",
        SIZE,
        SIZE,
        wgpu::TextureFormat::R8Unorm,
        &[luma; 4],
    );
    let uv = plane(
        context,
        "yuv-range-uv",
        SIZE / 2,
        SIZE / 2,
        wgpu::TextureFormat::Rg8Unorm,
        &[chroma, chroma],
    );
    let converter = YuvConverter::new(context);
    let output = converter.convert(context, &y, &uv, SIZE, SIZE);
    read_first_pixel(context, &output)
}

fn plane(
    context: &GpuContext,
    label: &'static str,
    width: u32,
    height: u32,
    format: wgpu::TextureFormat,
    data: &[u8],
) -> wgpu::Texture {
    let texture = context.device().create_texture(&wgpu::TextureDescriptor {
        label: Some(label),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    let bytes_per_pixel = format.block_copy_size(None).expect("sized format");
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        data,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(width * bytes_per_pixel),
            rows_per_image: Some(height),
        },
        wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    texture
}

fn read_first_pixel(context: &GpuContext, texture: &wgpu::Texture) -> [u8; 3] {
    let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("yuv-range-readback"),
        size: 256,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("yuv-range-readback"),
        });
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(256),
                rows_per_image: Some(1),
            },
        },
        wgpu::Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit(Some(encoder.finish()));
    let slice = buffer.slice(..);
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    context
        .device()
        .poll(wgpu::PollType::wait_indefinitely())
        .expect("device poll");
    receiver.recv().expect("channel").expect("map");
    let mapped = slice.get_mapped_range();
    // The context's texture format is BGRA on native targets.
    let pixel = if context.texture_format() == wgpu::TextureFormat::Bgra8Unorm {
        [mapped[2], mapped[1], mapped[0]]
    } else {
        [mapped[0], mapped[1], mapped[2]]
    };
    drop(mapped);
    buffer.unmap();
    pixel
}

#[test]
fn limited_range_black_converts_to_black() {
    let Ok(context) = pollster::block_on(GpuContext::new()) else {
        eprintln!("skipped: no GPU adapter");
        return;
    };
    // Limited-range black: Y=16, chroma neutral at 128.
    let rgb = convert_flat(&context, 16, 128);
    println!("[yuv-range] limited black Y=16 -> rgb={rgb:?}");
    assert!(
        rgb[0] <= 1 && rgb[1] <= 1 && rgb[2] <= 1,
        "limited-range black must convert to black, got {rgb:?}; the converter \
         samples Y directly without the limited->full mapping, so decoded \
         blacks are lifted and the native path does not match WebCodecs"
    );
}

#[test]
fn limited_range_white_converts_to_white() {
    let Ok(context) = pollster::block_on(GpuContext::new()) else {
        eprintln!("skipped: no GPU adapter");
        return;
    };
    // Limited-range white: Y=235, chroma neutral.
    let rgb = convert_flat(&context, 235, 128);
    println!("[yuv-range] limited white Y=235 -> rgb={rgb:?}");
    assert!(
        rgb[0] >= 254 && rgb[1] >= 254 && rgb[2] >= 254,
        "limited-range white must convert to white, got {rgb:?}"
    );
}

#[test]
fn native_context_converts_limited_range_with_lazy_yuv_pipeline() {
    let Ok(context) = pollster::block_on(GpuContext::new_native()) else {
        eprintln!("skipped: no GPU adapter");
        return;
    };
    let black = convert_flat(&context, 16, 128);
    let white = convert_flat(&context, 235, 128);
    assert!(
        black[0] <= 1 && black[1] <= 1 && black[2] <= 1,
        "native context must convert limited black, got {black:?}"
    );
    assert!(
        white[0] >= 254 && white[1] >= 254 && white[2] >= 254,
        "native context must convert limited white, got {white:?}"
    );
}
