//! Real adapter contract tests; readback exists only in this test boundary.
use compositor::scope_gpu::*;
use gpu::{GpuContext, wgpu};

fn context() -> Option<GpuContext> {
    match pollster::block_on(GpuContext::new()) {
        Ok(c) => Some(c),
        Err(e) => {
            eprintln!("SKIP: GPU scope adapter unavailable: {e}");
            None
        }
    }
}
fn texture(c: &GpuContext, w: u32, h: u32) -> wgpu::Texture {
    c.device().create_texture(&wgpu::TextureDescriptor {
        label: Some("scope-contract"),
        size: wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC
            | wgpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    })
}
fn render(
    c: &GpuContext,
    p: &mut ScopeGpuPipeline,
    input: &wgpu::Texture,
    data: &[u8],
    mask: u32,
) -> Vec<u8> {
    c.queue().write_texture(
        input.as_image_copy(),
        data,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(input.width() * 4),
            rows_per_image: None,
        },
        input.size(),
    );
    let out = texture(c, SCOPE_ATLAS_WIDTH, SCOPE_SIZE);
    let buffer = c.device().create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: (SCOPE_ATLAS_WIDTH * SCOPE_SIZE * 4) as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = c.device().create_command_encoder(&Default::default());
    p.encode(
        c,
        &mut enc,
        input,
        &out.create_view(&Default::default()),
        mask,
    )
    .unwrap();
    enc.copy_texture_to_buffer(
        out.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(SCOPE_ATLAS_WIDTH * 4),
                rows_per_image: None,
            },
        },
        out.size(),
    );
    c.queue().submit(Some(enc.finish()));
    let (tx, rx) = std::sync::mpsc::channel();
    buffer
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |r| tx.send(r).unwrap());
    c.device()
        .poll(wgpu::PollType::wait_indefinitely())
        .unwrap();
    rx.recv().unwrap().unwrap();
    let bytes = buffer.slice(..).get_mapped_range().to_vec();
    buffer.unmap();
    bytes
}
fn pixel(bytes: &[u8], x: u32, y: u32) -> [u8; 4] {
    bytes[((y * SCOPE_ATLAS_WIDTH + x) * 4) as usize..][..4]
        .try_into()
        .unwrap()
}
#[test]
fn shader_validation() {
    for src in [
        include_str!("../src/shaders/scope_compute.wgsl"),
        include_str!("../src/shaders/scope_render.wgsl"),
    ] {
        let m = naga::front::wgsl::parse_str(src).unwrap();
        naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::all(),
        )
        .validate(&m)
        .unwrap();
    }
}
#[test]
fn endpoints_mask_alpha_and_frame_reset() {
    let Some(c) = context() else { return };
    let mut p = ScopeGpuPipeline::new(&c).unwrap();
    let input = texture(&c, 320, 4);
    let black = render(&c, &mut p, &input, &[0, 0, 0, 0].repeat(1280), SCOPE_ALL);
    assert!(pixel(&black, 360, 319)[0] > 240, "black at bottom");
    assert!(pixel(&black, 360, 0)[0] < 100, "no white trace");
    let white = render(
        &c,
        &mut p,
        &input,
        &[255, 255, 255, 0].repeat(1280),
        SCOPE_ALL,
    );
    assert!(
        pixel(&white, 360, 0)[0] > 240,
        "white at top, alpha ignored"
    );
    assert!(pixel(&white, 360, 319)[0] < 100, "bins cleared");
    for (x, ch) in [(40, 0), (140, 1), (250, 2)] {
        // These columns merge three base bins; another column merges four.
        let expected = (255.0_f32 * (3.0_f32 / 4.0).sqrt()).round() as i32;
        assert!((i32::from(pixel(&white, x, 0)[ch]) - expected).abs() <= 1);
    }
    let masked = render(
        &c,
        &mut p,
        &input,
        &[255, 0, 0, 255].repeat(1280),
        SCOPE_OVERLAY,
    );
    assert_eq!(pixel(&masked, 40, 40), [0, 0, 0, 255]);
    assert_eq!(pixel(&masked, 800, 160), [0, 0, 0, 255]);
    let mut enc = c.device().create_command_encoder(&Default::default());
    assert!(
        p.encode(
            &c,
            &mut enc,
            &texture(&c, 321, 1),
            &texture(&c, 960, 320).create_view(&Default::default()),
            SCOPE_ALL
        )
        .is_err()
    );
    assert!(
        p.encode(
            &c,
            &mut enc,
            &input,
            &texture(&c, 960, 320).create_view(&Default::default()),
            8
        )
        .is_err()
    );
}
#[test]
fn vectorscope_bt601_and_spatial_parade_edges() {
    let Some(c) = context() else { return };
    let mut p = ScopeGpuPipeline::new(&c).unwrap();
    let input = texture(&c, 320, 1);
    // Non-extreme colors remain within circular mask; exact integer CPU oracle.
    for [r, g, b] in [[180, 70, 40], [40, 160, 80], [60, 50, 190], [128, 128, 128]] {
        let bytes = render(
            &c,
            &mut p,
            &input,
            &[r as u8, g as u8, b as u8, 255].repeat(320),
            SCOPE_ALL,
        );
        let cb = (((-5529 * r - 10855 * g + 16384 * b + 16384) >> 15) + 128).clamp(0, 255);
        let cr = (((16384 * r - 13717 * g - 2664 * b + 16384) >> 15) + 128).clamp(0, 255);
        let x = (160.0 + (cb - 128) as f32 * 150.0 / 128.0).round() as u32;
        let y = (160.0 - (cr - 128) as f32 * 150.0 / 128.0).round() as u32;
        assert!(
            pixel(&bytes, 640 + x, y)[1] > 220,
            "BT601 dot {r},{g},{b} at {x},{y}"
        );
    }
    let mut data = [0, 0, 0, 255].repeat(320);
    data[319 * 4] = 255;
    let bytes = render(&c, &mut p, &input, &data, SCOPE_PARADE);
    assert!(
        (i32::from(pixel(&bytes, 105, 0)[0]) - 128).abs() <= 1,
        "last source x maps to last red column"
    );
    assert!(pixel(&bytes, 104, 0)[0] < 100, "no horizontal leakage");
}

#[test]
fn bounded_hotspot_and_small_input() {
    let Some(c) = context() else { return };
    let mut p = ScopeGpuPipeline::new(&c).unwrap();
    let large = texture(&c, 320, 320);
    let bytes = render(
        &c,
        &mut p,
        &large,
        &[128, 128, 128, 1].repeat(102400),
        SCOPE_ALL,
    );
    assert_eq!(
        pixel(&bytes, 800, 160)[1],
        255,
        "102400 atomic contributions at neutral"
    );
    let small = texture(&c, 1, 1);
    let bytes = render(&c, &mut p, &small, &[255, 0, 0, 0], SCOPE_ALL);
    assert_eq!(
        pixel(&bytes, 320, 0)[0],
        255,
        "one-pixel input, red top at source x zero"
    );
    let bytes = render(&c, &mut p, &small, &[255, 255, 255, 255], 0);
    assert!(
        bytes.chunks_exact(4).all(|p| p == [0, 0, 0, 255]),
        "mask zero overwrites whole atlas"
    );
}
