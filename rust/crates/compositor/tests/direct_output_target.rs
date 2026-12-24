use compositor::{Compositor, FrameDescriptor};
use gpu::{GpuContext, wgpu};

#[test]
fn direct_output_receives_the_requested_frame_and_rejects_wrong_shape() {
    let context = pollster::block_on(GpuContext::new()).expect("test GPU adapter");
    let mut compositor = Compositor::new(&context);
    let frame: FrameDescriptor = serde_json::from_str(
        r#"{"width":4,"height":4,"clear":{"color":[1,0,0,1]},"items":[],"time":0}"#,
    )
    .expect("frame");
    let wrong = context.create_render_texture(2, 4, "wrong-direct-target");
    assert!(
        compositor
            .encode_frame_into_texture(&context, &frame, &wrong)
            .is_err()
    );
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

#[test]
fn encode_frame_into_present_texture_renders_and_trim_preserves_media() {
    let context = pollster::block_on(GpuContext::new()).expect("test GPU adapter");
    let mut compositor = Compositor::new(&context);
    let media = context.create_render_texture(4, 4, "retained-media-texture");
    compositor.upsert_texture("clip-0".into(), media, 4, 4);

    let frame: FrameDescriptor = serde_json::from_str(
        r#"{"width":4,"height":4,"clear":{"color":[0,1,0,1]},"items":[],"time":0}"#,
    )
    .expect("frame");
    let target = context.create_render_texture(4, 4, "present-direct-target");
    let commands = compositor
        .encode_frame_into_present_texture(&context, &frame, &target)
        .expect("direct present encoding");
    context.queue().submit([commands]);
    let _ = context.device().poll(wgpu::PollType::Wait {
        submission_index: None,
        timeout: Some(std::time::Duration::from_secs(5)),
    });

    compositor.trim_transient_pools();
    assert!(
        compositor.reuse_texture("clip-0", 4, 4).is_some(),
        "trim_transient_pools must preserve uploaded media textures"
    );
}

#[test]
fn batched_compute_passes_preserve_uav_barriers_zero_init_and_mid_chain_readbacks() {
    use compositor::ProgramPassSubmission;
    use effects::{
        BindingDecl, BindingKind, EffectPass, PassOp, PassResourceDecl, PassStorageBinding,
        ReadbackFormat, ReadbackSpec, ResourceRef, ShaderSignature, ShaderStage, StorageValue,
    };

    let context = pollster::block_on(GpuContext::new()).expect("test GPU adapter");
    let mut compositor = Compositor::new(&context);
    let source = context.create_render_texture(4, 4, "compute-batch-source");
    compositor.upsert_texture("src".into(), source, 4, 4);

    let add_const_wgsl = r#"
@group(0) @binding(0) var<storage, read_write> dst: array<u32>;
@compute @workgroup_size(1)
fn main() {
    dst[0] = dst[0] + 7u;
}
"#;
    let mul_into_wgsl = r#"
@group(0) @binding(0) var<storage, read> src_buf: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst_buf: array<u32>;
@compute @workgroup_size(1)
fn main() {
    dst_buf[0] = src_buf[0] * 3u;
}
"#;
    let add_five_wgsl = r#"
@group(0) @binding(0) var<storage, read_write> buf: array<u32>;
@compute @workgroup_size(1)
fn main() {
    buf[0] = buf[0] + 5u;
}
"#;

    compositor
        .register_plugin_shader_program(
            &context,
            &ShaderSignature {
                id: "test-compute-add7".into(),
                stage: ShaderStage::Compute,
                wgsl_source: add_const_wgsl.into(),
                entry_point: Some("main".into()),
                bindings: vec![BindingDecl {
                    group: 0,
                    binding: 0,
                    kind: BindingKind::Storage {
                        read_only: false,
                        min_size: 16,
                    },
                }],
                with_aux: false,
                requires_storage: false,
            },
        )
        .expect("register add7");
    compositor
        .register_plugin_shader_program(
            &context,
            &ShaderSignature {
                id: "test-compute-mul3".into(),
                stage: ShaderStage::Compute,
                wgsl_source: mul_into_wgsl.into(),
                entry_point: Some("main".into()),
                bindings: vec![
                    BindingDecl {
                        group: 0,
                        binding: 0,
                        kind: BindingKind::Storage {
                            read_only: true,
                            min_size: 16,
                        },
                    },
                    BindingDecl {
                        group: 0,
                        binding: 1,
                        kind: BindingKind::Storage {
                            read_only: false,
                            min_size: 16,
                        },
                    },
                ],
                with_aux: false,
                requires_storage: false,
            },
        )
        .expect("register mul3");
    compositor
        .register_plugin_shader_program(
            &context,
            &ShaderSignature {
                id: "test-compute-add5".into(),
                stage: ShaderStage::Compute,
                wgsl_source: add_five_wgsl.into(),
                entry_point: Some("main".into()),
                bindings: vec![BindingDecl {
                    group: 0,
                    binding: 0,
                    kind: BindingKind::Storage {
                        read_only: false,
                        min_size: 16,
                    },
                }],
                with_aux: false,
                requires_storage: false,
            },
        )
        .expect("register add5");

    let pass0 = EffectPass {
        shader: "test-compute-add7".into(),
        op: PassOp::Compute,
        namespace: Some("batch".into()),
        dispatch: Some([1, 1, 1]),
        resources: vec![
            PassResourceDecl::Buffer {
                id: "a".into(),
                size_bytes: 16,
                persistent: false,
                zero_initialize: true,
                native_interop: false,
            },
            PassResourceDecl::Buffer {
                id: "b".into(),
                size_bytes: 16,
                persistent: false,
                zero_initialize: true,
                native_interop: false,
            },
        ],
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 0,
            buffer: StorageValue::Named { id: "a".into() },
        }],
        ..Default::default()
    };
    let pass1 = EffectPass {
        shader: "test-compute-mul3".into(),
        op: PassOp::Compute,
        namespace: Some("batch".into()),
        dispatch: Some([1, 1, 1]),
        storage: vec![
            PassStorageBinding {
                group: 0,
                binding: 0,
                buffer: StorageValue::Named { id: "a".into() },
            },
            PassStorageBinding {
                group: 0,
                binding: 1,
                buffer: StorageValue::Named { id: "b".into() },
            },
        ],
        readback: Some(ReadbackSpec {
            id: "mid".into(),
            source: ResourceRef::named("b"),
            format: ReadbackFormat::default(),
            offset: 0,
            size: Some(4),
            bytes_per_row: None,
        }),
        ..Default::default()
    };
    let pass2 = EffectPass {
        shader: "test-compute-add5".into(),
        op: PassOp::Compute,
        namespace: Some("batch".into()),
        dispatch: Some([1, 1, 1]),
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 0,
            buffer: StorageValue::Named { id: "b".into() },
        }],
        readback: Some(ReadbackSpec {
            id: "final".into(),
            source: ResourceRef::named("b"),
            format: ReadbackFormat::default(),
            offset: 0,
            size: Some(4),
            bytes_per_row: None,
        }),
        ..Default::default()
    };

    let submission = ProgramPassSubmission {
        instance_key: "batch-test".into(),
        frame_index: 1,
        time: 0.0,
        source_texture_id: "src".into(),
        source_width: 4,
        source_height: 4,
        aux_texture_id: None,
        passes: vec![pass0, pass1, pass2],
    };
    let results = compositor
        .run_program_passes(&context, &submission)
        .expect("batched compute passes");
    assert_eq!(results.len(), 2);
    let mid = u32::from_le_bytes(results[0].bytes[..4].try_into().expect("4 bytes"));
    let final_val = u32::from_le_bytes(results[1].bytes[..4].try_into().expect("4 bytes"));
    assert_eq!(
        mid, 21,
        "mid-chain readback must observe pass0->pass1 UAV result (0+7)*3 before pass2 runs"
    );
    assert_eq!(
        final_val, 26,
        "final readback must observe pass2 result 21+5 after the mid-chain batch split"
    );
}

fn readback_target(context: &GpuContext, target: &wgpu::Texture, w: u32, h: u32) -> Vec<u8> {
    let stride = ((w * 4) + 255) & !255;
    let readback = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("direct-parity-readback"),
        size: u64::from(stride) * u64::from(h),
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
                bytes_per_row: Some(stride),
                rows_per_image: Some(h),
            },
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit([copy.finish()]);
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
    let mut pixels = Vec::with_capacity((w * h * 4) as usize);
    for row in 0..h {
        let start = (row * stride) as usize;
        pixels.extend_from_slice(&mapped[start..start + (w * 4) as usize]);
    }
    pixels
}

#[test]
fn single_opaque_video_layer_program_pass_matches_general_path_including_opaque_alpha() {
    let context = pollster::block_on(GpuContext::new()).expect("test GPU adapter");
    let mut compositor = Compositor::new(&context);

    // Upload a 4x4 video texture with alpha=0 to verify `force_opaque` parity.
    let src = context.create_render_texture(4, 4, "video-src");
    let src_bytes = [64u8, 128, 192, 0].repeat(4 * 4);
    context.queue().write_texture(
        src.as_image_copy(),
        &src_bytes,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(16),
            rows_per_image: Some(4),
        },
        wgpu::Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 1,
        },
    );
    compositor.upsert_texture("video:clip:frame".into(), src, 4, 4);

    // Register a declarative fragment shader mimicking panorama-direct:
    // left half returns RGB with alpha=1, right half returns vec4f(0.0) (out-of-FOV).
    let wgsl = r#"
struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}
struct EffectUniforms {
    resolution: vec2f,
    time: f32,
    _pad: f32,
    params: array<vec4f, 4>,
}
@group(0) @binding(0) var input_tex: texture_2d<f32>;
@group(0) @binding(1) var input_sam: sampler;
@group(1) @binding(0) var<uniform> u: EffectUniforms;

@fragment
fn fragment_main(in: VertexOutput) -> @location(0) vec4f {
    if (in.tex_coord.x > 0.5) {
        return vec4f(0.0, 0.0, 0.0, 0.0);
    }
    let c = textureSampleLevel(input_tex, input_sam, in.tex_coord, 0.0);
    return vec4f(c.rgb, 1.0);
}
"#;
    let sig: effects::ShaderSignature = serde_json::from_value(serde_json::json!({
        "id": "test-pano-direct",
        "wgslSource": wgsl,
        "stage": "fragment",
        "bindings": [
            { "group": 0, "binding": 0, "kind": "texture" },
            { "group": 0, "binding": 1, "kind": "sampler" },
            { "group": 1, "binding": 0, "kind": "uniform" }
        ]
    }))
    .expect("shader signature");
    compositor
        .register_plugin_shader_program(&context, &sig)
        .expect("register program");

    let fast_frame: FrameDescriptor = serde_json::from_value(serde_json::json!({
        "width": 4,
        "height": 4,
        "clear": { "color": [0.2, 0.4, 0.6, 1.0] },
        "time": 0.0,
        "items": [{
            "type": "layer",
            "textureId": "video:clip:frame",
            "transform": {
                "centerX": 2.0,
                "centerY": 2.0,
                "width": 4.0,
                "height": 4.0,
                "rotationDegrees": 0.0,
                "flipX": false,
                "flipY": false
            },
            "opacity": 1.0,
            "blendMode": "normal",
            "preTransformPasses": [{
                "shader": "test-pano-direct",
                "textures": [{ "group": 0, "binding": 0, "texture": { "kind": "frame-source" } }]
            }]
        }]
    }))
    .expect("fast frame");

    // Same frame rendered via the general HDR path (triggered by an extra zero-opacity layer).
    let ref_frame: FrameDescriptor = serde_json::from_value(serde_json::json!({
        "width": 4,
        "height": 4,
        "clear": { "color": [0.2, 0.4, 0.6, 1.0] },
        "time": 0.0,
        "items": [
            fast_frame.items[0].clone(),
            {
                "type": "layer",
                "textureId": "video:clip:frame",
                "transform": {
                    "centerX": 2.0,
                    "centerY": 2.0,
                    "width": 4.0,
                    "height": 4.0,
                    "rotationDegrees": 0.0,
                    "flipX": false,
                    "flipY": false
                },
                "opacity": 0.0,
                "blendMode": "normal"
            }
        ]
    }))
    .expect("reference frame");

    let fast_target = context.create_render_texture(4, 4, "fast-target");
    let ref_target = context.create_render_texture(4, 4, "ref-target");
    let fast_cmds = compositor
        .encode_frame_into_present_texture(&context, &fast_frame, &fast_target)
        .expect("fast direct present encode");
    context.queue().submit([fast_cmds]);
    let ref_cmds = compositor
        .encode_frame_into_texture(&context, &ref_frame, &ref_target)
        .expect("ref encode");
    context.queue().submit([ref_cmds]);

    let fast_pixels = readback_target(&context, &fast_target, 4, 4);
    let ref_pixels = readback_target(&context, &ref_target, 4, 4);
    assert_eq!(fast_pixels, ref_pixels);
    // Out-of-FOV right-half pixels must have alpha=255 (opaque black), matching force_opaque.
    for row in 0..4 {
        let right_pixel = &fast_pixels[(row * 4 + 3) * 4..(row * 4 + 4) * 4];
        assert_eq!(right_pixel, [0, 0, 0, 255]);
    }
}
