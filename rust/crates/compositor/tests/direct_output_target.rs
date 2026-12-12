use compositor::{Compositor, FrameDescriptor};
use gpu::{wgpu, GpuContext};

#[test]
fn direct_output_receives_the_requested_frame_and_rejects_wrong_shape() {
    let context = pollster::block_on(GpuContext::new()).expect("test GPU adapter");
    let mut compositor = Compositor::new(&context);
    let frame: FrameDescriptor = serde_json::from_str(
        r#"{"width":4,"height":4,"clear":{"color":[1,0,0,1]},"items":[],"time":0}"#,
    )
    .expect("frame");
    let wrong = context.create_render_texture(2, 4, "wrong-direct-target");
    assert!(compositor
        .encode_frame_into_texture(&context, &frame, &wrong)
        .is_err());
    let target = context.create_render_texture(4, 4, "retained-direct-target");
    let commands = compositor
        .encode_frame_into_texture(&context, &frame, &target)
        .expect("direct encoding");
    let readback = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("direct-target-test-readback"),
        size: 256,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut copy = context.device().create_command_encoder(&Default::default());
    copy.copy_texture_to_buffer(
        target.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(256),
                rows_per_image: None,
            },
        },
        wgpu::Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit([commands, copy.finish()]);
    let slice = readback.slice(..);
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    context
        .device()
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(std::time::Duration::from_secs(5)),
        })
        .expect("GPU completion");
    receiver
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("map callback")
        .expect("map");
    let mapped = slice.get_mapped_range();
    let pixel = &mapped[..4];
    if context.texture_format() == wgpu::TextureFormat::Bgra8Unorm {
        assert_eq!(pixel, [0, 0, 255, 255]);
    } else {
        assert_eq!(pixel, [255, 0, 0, 255]);
    }
}

#[test]
fn padded_direct_output_preserves_the_canvas_viewport_and_clears_padding() {
    let context = pollster::block_on(GpuContext::new()).expect("test GPU adapter");
    let mut compositor = Compositor::new(&context);
    let frame: FrameDescriptor = serde_json::from_str(
        r#"{"width":3,"height":3,"clear":{"color":[1,0,0,1]},"items":[],"time":0}"#,
    )
    .expect("frame");
    let target = context.create_render_texture(4, 4, "padded-direct-target");
    let commands = compositor
        .encode_frame_into_texture(&context, &frame, &target)
        .expect("padded direct encoding");
    let readback = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("padded-target-test-readback"),
        size: 4 * 256,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut copy = context.device().create_command_encoder(&Default::default());
    copy.copy_texture_to_buffer(
        target.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(256),
                rows_per_image: None,
            },
        },
        wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit([commands, copy.finish()]);
    let slice = readback.slice(..);
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    context
        .device()
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(std::time::Duration::from_secs(5)),
        })
        .expect("GPU completion");
    receiver
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("map callback")
        .expect("map");
    let mapped = slice.get_mapped_range();
    let red = if context.texture_format() == wgpu::TextureFormat::Bgra8Unorm {
        [0, 0, 255, 255]
    } else {
        [255, 0, 0, 255]
    };
    for y in 0..4 {
        for x in 0..4 {
            let offset = y * 256 + x * 4;
            assert_eq!(
                &mapped[offset..offset + 4],
                if x < 3 && y < 3 { &red } else { &[0, 0, 0, 0] },
                "pixel {x},{y}"
            );
        }
    }
}
