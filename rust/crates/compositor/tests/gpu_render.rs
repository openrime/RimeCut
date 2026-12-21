use compositor::{
    BlendMode, CanvasClearDescriptor, Compositor, CompositorError, FrameDescriptor,
    FrameItemDescriptor, LayerDescriptor, QuadTransformDescriptor, TransitionDescriptor,
};
use effects::{ApplyEffectsOptions, EffectPass, EffectPipeline};
use gpu::{GpuContext, wgpu};
use std::collections::HashMap;

#[test]
fn cube_lut_preserves_hdr_between_effects_and_releases_assets() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let mut effects = effects::EffectPipeline::new(&context);
    let cube = format!("LUT_3D_SIZE 2\n{}", "2 -1 0.5\n".repeat(8));
    effects
        .register_lut3d_asset(&context, "cube", cube.as_bytes())
        .expect("register cube");
    let recover_shader = r#"
        struct VertexOutput { @builtin(position) position: vec4f, @location(0) tex_coord: vec2f }
        @group(0) @binding(0) var input_texture: texture_2d<f32>;
        @group(0) @binding(1) var input_sampler: sampler;
        @fragment fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
            let color = textureSample(input_texture, input_sampler, input.tex_coord);
            return vec4f((color.rgb + vec3f(0.0, 2.0, 0.0)) * 0.25, color.a);
        }
    "#;
    effects.register_shader(&context, "recover-hdr", recover_shader);
    let source = make_solid_texture(
        &context,
        1,
        1,
        to_rgba([64, 96, 128, 128], context.texture_format()),
    );
    let mut lut: EffectPass = serde_json::from_value(serde_json::json!({
        "shader": "effect-lut-3d", "lut3dAssetId": "cube", "packedParams": [0.0]
    }))
    .expect("LUT pass");
    let recover: EffectPass = serde_json::from_value(serde_json::json!({
        "shader": "recover-hdr"
    }))
    .expect("recovery pass");
    for (intensity, expected) in [(0.0, [64, 96, 128, 128]), (1.0, [128, 64, 32, 128])] {
        lut.packed_params = Some(vec![intensity]);
        let passes = if intensity == 0.0 {
            vec![lut.clone()]
        } else {
            vec![lut.clone(), recover.clone()]
        };
        effects.begin_frame();
        let output = effects
            .apply(
                &context,
                effects::ApplyEffectsOptions {
                    source: &source,
                    aux_textures: &[],
                    aux_textures_2: &[],
                    aux_storage_buffers: &[],
                    width: 1,
                    height: 1,
                    passes: &passes,
                    time: 0.0,
                },
            )
            .expect("apply cube");
        let sdr = context.create_render_texture(1, 1, "cube-sdr-output");
        let view = sdr.create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = context
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        context.encode_texture_blit_to_view(&mut encoder, &output, &view, "cube-sdr-blit");
        context.queue().submit([encoder.finish()]);
        let pixel = to_rgba(read_pixel(&context, &sdr, 0, 0), context.texture_format());
        for (actual, expected) in pixel.into_iter().zip(expected) {
            assert!(
                actual.abs_diff(expected) <= 1,
                "pixel {pixel:?}, expected channel {expected}"
            );
        }
    }
    compositor
        .register_lut3d_asset(&context, "cube", cube.as_bytes())
        .expect("compositor cube");
    compositor
        .register_plugin_shader_program(
            &context,
            &effects::ShaderSignature::fragment("recover-hdr", recover_shader),
        )
        .expect("compositor shader");
    let compositor_source = make_solid_texture(&context, 1, 1, [0, 0, 0, 255]);
    compositor.upsert_texture("source".into(), compositor_source, 1, 1);
    let frame = make_frame(
        1,
        1,
        [0.0; 4],
        vec![
            FrameItemDescriptor::Layer(LayerDescriptor {
                texture_id: "source".into(),
                transform: full_canvas_transform(1, 1),
                opacity: 1.0,
                blend_mode: BlendMode::Normal,
                effect_pass_groups: vec![vec![lut.clone()]],
                masks: Vec::new(),
                pre_transform_passes: vec![],
                globe: None,
                motion: None,
            }),
            FrameItemDescriptor::SceneEffect {
                effect_pass_groups: vec![vec![recover]],
                masks: Vec::new(),
            },
        ],
    );
    let output = compositor
        .render_frame_to_texture(&context, &frame)
        .expect("composite HDR before SDR boundary");
    let pixel = to_rgba(
        read_pixel(&context, &output, 0, 0),
        context.texture_format(),
    );
    for (actual, expected) in pixel.into_iter().zip([128, 64, 32, 255]) {
        assert!(
            actual.abs_diff(expected) <= 1,
            "compositor pixel {pixel:?}, expected channel {expected}"
        );
    }
    effects.release_lut3d_asset("cube");
    effects.begin_frame();
    assert!(matches!(
        effects.apply(
            &context,
            effects::ApplyEffectsOptions {
                source: &source,
                aux_textures: &[],
                aux_textures_2: &[],
                aux_storage_buffers: &[],
                width: 1,
                height: 1,
                passes: &[lut],
                time: 0.0,
            }
        ),
        Err(effects::EffectsError::MissingLut3dAsset { .. })
    ));
}

#[test]
fn transition_respects_endpoint_vertical_flip() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let source_a = context.create_render_texture(1, 2, "transition-source-a");
    let source_b = context.create_render_texture(1, 2, "transition-source-b");
    let data = match context.texture_format() {
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => {
            vec![0, 0, 255, 255, 255, 0, 0, 255]
        }
        _ => vec![255, 0, 0, 255, 0, 0, 255, 255],
    };
    for texture in [&source_a, &source_b] {
        context.queue().write_texture(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &data,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(2),
            },
            wgpu::Extent3d {
                width: 1,
                height: 2,
                depth_or_array_layers: 1,
            },
        );
    }
    let mut layer_a = LayerDescriptor {
        texture_id: "a".into(),
        transform: full_canvas_transform(1, 2),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };
    layer_a.transform.flip_y = true;
    let layer_b = LayerDescriptor {
        texture_id: "b".into(),
        transform: full_canvas_transform(1, 2),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };
    compositor.upsert_texture("a".into(), source_a, 1, 2);
    compositor.upsert_texture("b".into(), source_b, 1, 2);
    let output = compositor
        .render_frame_to_texture(
            &context,
            &make_frame(
                1,
                2,
                [0.0, 0.0, 0.0, 1.0],
                vec![FrameItemDescriptor::Transition(TransitionDescriptor {
                    layer_a,
                    layer_b,
                    shader: "transition-fade".into(),
                    progress: 0.0,
                    uniforms: HashMap::new(),
                })],
            ),
        )
        .expect("transition render failed");
    let top = to_rgba(
        read_pixel(&context, &output, 0, 0),
        context.texture_format(),
    );
    let bottom = to_rgba(
        read_pixel(&context, &output, 0, 1),
        context.texture_format(),
    );
    assert_eq!(
        top,
        [0, 0, 255, 255],
        "flipped bottom row must render on top"
    );
    assert_eq!(
        bottom,
        [255, 0, 0, 255],
        "flipped top row must render on bottom"
    );
}
fn setup() -> Option<(GpuContext, Compositor)> {
    let context = match pollster::block_on(GpuContext::new()) {
        Ok(ctx) => ctx,
        Err(_) => {
            eprintln!("skipping GPU test: no adapter available");
            return None;
        }
    };
    let compositor = Compositor::new(&context);
    Some((context, compositor))
}

#[test]
fn missing_texture_render_and_program_pass_keep_the_same_error_semantics() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let layer = LayerDescriptor {
        texture_id: "missing-source".into(),
        transform: full_canvas_transform(2, 2),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };
    let frame = make_frame(
        2,
        2,
        [0.0, 0.0, 0.0, 1.0],
        vec![FrameItemDescriptor::Layer(layer)],
    );
    let render_error = match compositor.render_frame_to_texture(&context, &frame) {
        Ok(_) => panic!("missing source unexpectedly rendered"),
        Err(error) => error.diagnostic(),
    };
    let submission = compositor::ProgramPassSubmission {
        instance_key: "test".into(),
        frame_index: 1,
        source_texture_id: "missing-source".into(),
        source_width: 2,
        source_height: 2,
        aux_texture_id: None,
        time: 0.0,
        passes: vec![],
    };
    let pass_error = match compositor.run_program_passes(&context, &submission) {
        Ok(_) => panic!("missing source unexpectedly submitted"),
        Err(error) => error.diagnostic(),
    };
    assert_eq!(render_error.code, "missing-texture");
    assert_eq!(pass_error.code, render_error.code);
    assert_eq!(pass_error.texture_id, render_error.texture_id);
    assert!(!pass_error.retryable);
}

#[test]
fn texture_snapshot_tracks_store_release_and_is_bounded() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    for id in ["first", "second", "third"] {
        compositor.upsert_texture(
            id.into(),
            make_solid_texture(&context, 2, 3, [0, 0, 0, 255]),
            2,
            3,
        );
    }
    let entries = compositor.texture_snapshot(2);
    assert_eq!(entries.len(), 2);
    assert!(
        entries
            .iter()
            .all(|entry| entry.width == 2 && entry.height == 3)
    );
    compositor.release_texture("second");
    let entries = compositor.texture_snapshot(128);
    assert_eq!(entries.len(), 2);
    assert!(!entries.iter().any(|entry| entry.texture_id == "second"));
    assert!(compositor.texture_snapshot(0).is_empty());
}

#[test]
fn draw_uniform_slots_keep_layer_mask_and_blend_parameters_independent() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    for (id, color) in [
        ("red", [255, 0, 0, 255]),
        ("green", [0, 255, 0, 255]),
        ("opaque", [0, 0, 0, 255]),
        ("transparent", [0, 0, 0, 0]),
    ] {
        let texture = make_solid_texture(&context, 1, 1, to_rgba(color, context.texture_format()));
        compositor.upsert_texture(id.into(), texture, 1, 1);
    }
    for index in 0..4 {
        let swap = index % 2 != 0;
        let opacity = if index < 2 { 0.5 } else { 1.0 };
        let layer = |id: &str, x: f32, opacity, blend_mode, mask_id: &str, inverted| {
            FrameItemDescriptor::Layer(LayerDescriptor {
                texture_id: id.into(),
                transform: QuadTransformDescriptor {
                    center_x: x,
                    ..full_canvas_transform(8, 4)
                },
                opacity,
                blend_mode,
                effect_pass_groups: vec![],
                masks: vec![compositor::LayerMaskDescriptor {
                    texture_id: mask_id.into(),
                    inverted,
                    feather: 0.0,
                }],
                pre_transform_passes: vec![],
                globe: None,
                motion: None,
            })
        };
        let red_x = if swap { 12.0 } else { 4.0 };
        let green_x = 16.0 - red_x;
        let frame = make_frame(
            16,
            4,
            [0.5, 0.5, 0.5, 1.0],
            vec![
                layer("red", red_x, 1.0, BlendMode::Multiply, "opaque", false),
                layer(
                    "green",
                    green_x,
                    opacity,
                    BlendMode::Screen,
                    "transparent",
                    true,
                ),
            ],
        );
        let output = compositor
            .render_frame_to_texture(&context, &frame)
            .expect("render independent draw parameters");
        for (x, expected) in [
            (red_x as u32, [128, 0, 0, 255]),
            (
                green_x as u32,
                [128, if opacity == 1.0 { 255 } else { 191 }, 128, 255],
            ),
        ] {
            let actual = to_rgba(
                read_pixel(&context, &output, x, 2),
                context.texture_format(),
            );
            for (channel, wanted) in actual.into_iter().zip(expected) {
                assert!(
                    channel.abs_diff(wanted) <= 2,
                    "frame {index}, x={x}: {actual:?} != {expected:?}"
                );
            }
        }
    }
}

#[test]
fn overlapping_masks_use_max_coverage_instead_of_intersection_or_alpha_addition() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let layer = make_solid_texture(
        &context,
        1,
        1,
        to_rgba([0, 255, 0, 255], context.texture_format()),
    );
    let half_mask = make_solid_texture(
        &context,
        1,
        1,
        to_rgba([255, 255, 255, 128], context.texture_format()),
    );
    compositor.upsert_texture("green".into(), layer, 1, 1);
    compositor.upsert_texture("mask-a".into(), half_mask.clone(), 1, 1);
    compositor.upsert_texture("mask-b".into(), half_mask, 1, 1);
    let frame = make_frame(
        4,
        4,
        [0.0, 0.0, 0.0, 1.0],
        vec![FrameItemDescriptor::Layer(LayerDescriptor {
            texture_id: "green".into(),
            transform: full_canvas_transform(4, 4),
            opacity: 1.0,
            blend_mode: BlendMode::Normal,
            effect_pass_groups: vec![],
            masks: vec![
                compositor::LayerMaskDescriptor {
                    texture_id: "mask-a".into(),
                    feather: 0.0,
                    inverted: false,
                },
                compositor::LayerMaskDescriptor {
                    texture_id: "mask-b".into(),
                    feather: 0.0,
                    inverted: false,
                },
            ],
            pre_transform_passes: vec![],
            globe: None,
            motion: None,
        })],
    );
    let output = compositor
        .render_frame_to_texture(&context, &frame)
        .expect("render the union of two masks");
    let actual = to_rgba(
        read_pixel(&context, &output, 2, 2),
        context.texture_format(),
    );
    assert!(
        actual[1].abs_diff(128) <= 3,
        "overlapping 50% masks must remain 50% coverage after max union, got {actual:?}"
    );
}

fn make_solid_texture(context: &GpuContext, w: u32, h: u32, color: [u8; 4]) -> wgpu::Texture {
    let texture = context.create_render_texture(w, h, "test-solid-texture");
    let row: Vec<u8> = color.repeat(w as usize);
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
            bytes_per_row: Some(4 * w),
            rows_per_image: None,
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );
    texture
}

fn read_pixel(context: &GpuContext, texture: &wgpu::Texture, x: u32, y: u32) -> [u8; 4] {
    if texture.format() == wgpu::TextureFormat::Rgba16Float {
        let sdr =
            context.create_render_texture(texture.width(), texture.height(), "test-sdr-readback");
        let view = sdr.create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = context
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        context.encode_texture_blit_to_view(&mut encoder, texture, &view, "test-sdr-readback");
        context.queue().submit([encoder.finish()]);
        return read_pixel(context, &sdr, x, y);
    }
    let bytes_per_row = 256u32;
    let staging = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("test-readback"),
        size: (bytes_per_row * 1) as u64,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test-readback-encoder"),
        });
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: 0,
            origin: wgpu::Origin3d { x, y, z: 0 },
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &staging,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(bytes_per_row),
                rows_per_image: None,
            },
        },
        wgpu::Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit([encoder.finish()]);
    let slice = staging.slice(..4);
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
    let pixel: [u8; 4] = [data[0], data[1], data[2], data[3]];
    drop(data);
    staging.unmap();
    pixel
}

fn to_rgba(pixel: [u8; 4], format: wgpu::TextureFormat) -> [u8; 4] {
    match format {
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => {
            [pixel[2], pixel[1], pixel[0], pixel[3]]
        }
        _ => pixel,
    }
}

fn full_canvas_transform(w: u32, h: u32) -> QuadTransformDescriptor {
    QuadTransformDescriptor {
        center_x: w as f32 / 2.0,
        center_y: h as f32 / 2.0,
        width: w as f32,
        height: h as f32,
        rotation_degrees: 0.0,
        flip_x: false,
        flip_y: false,
    }
}

fn make_frame(w: u32, h: u32, clear: [f32; 4], items: Vec<FrameItemDescriptor>) -> FrameDescriptor {
    FrameDescriptor {
        width: w,
        height: h,
        clear: CanvasClearDescriptor { color: clear },
        items,
        time: 0.0,
        frame_index: 0,
    }
}

#[test]
fn clear_only() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let frame = make_frame(4, 4, [1.0, 0.0, 0.0, 1.0], vec![]);
    let output = compositor
        .render_frame_to_texture(&context, &frame)
        .expect("render failed");
    let rgba = to_rgba(
        read_pixel(&context, &output, 0, 0),
        context.texture_format(),
    );
    assert_eq!(rgba[0], 255, "red channel");
    assert_eq!(rgba[1], 0, "green channel");
    assert_eq!(rgba[2], 0, "blue channel");
    assert_eq!(rgba[3], 255, "alpha channel");
}

#[test]
fn single_layer_opaque() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let w = 4u32;
    let h = 4u32;
    let green = match context.texture_format() {
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => [0, 255, 0, 255],
        _ => [0, 255, 0, 255],
    };
    let source = make_solid_texture(&context, w, h, green);
    compositor.upsert_texture("green".into(), source, w, h);
    let frame = make_frame(
        w,
        h,
        [0.0, 0.0, 0.0, 1.0],
        vec![FrameItemDescriptor::Layer(LayerDescriptor {
            texture_id: "green".into(),
            transform: full_canvas_transform(w, h),
            opacity: 1.0,
            blend_mode: BlendMode::Normal,
            effect_pass_groups: vec![],
            masks: Vec::new(),
            pre_transform_passes: vec![],
            globe: None,
            motion: None,
        })],
    );
    let output = compositor
        .render_frame_to_texture(&context, &frame)
        .expect("render failed");
    let rgba = to_rgba(
        read_pixel(&context, &output, 1, 1),
        context.texture_format(),
    );
    assert_eq!(rgba[1], 255, "green channel should be max");
    assert!(
        rgba[0] < 10,
        "red channel should be near zero, got {}",
        rgba[0]
    );
    assert!(
        rgba[2] < 10,
        "blue channel should be near zero, got {}",
        rgba[2]
    );
}

#[test]
fn color_adjust_hue_preserves_secondary_channels_and_negative_wrap() {
    let Some((context, _)) = setup() else {
        return;
    };
    let mut effects = EffectPipeline::new(&context);
    // Fixed HSV color-wheel samples exercise every sector, including negative
    // turns wrapping into sectors 3–5, without duplicating the shader formula.
    let cases = [
        ([255, 0, 0, 128], 0.25 / 6.0, [255, 64, 0, 128]),
        ([255, 0, 0, 128], 1.25 / 6.0, [191, 255, 0, 128]),
        ([255, 0, 0, 128], 2.25 / 6.0, [0, 255, 64, 128]),
        ([255, 0, 0, 128], -2.75 / 6.0, [0, 191, 255, 128]),
        ([255, 0, 0, 128], -1.75 / 6.0, [64, 0, 255, 128]),
        ([255, 0, 0, 128], -0.75 / 6.0, [255, 0, 191, 128]),
        ([210, 131, 132, 128], 0.17, [209, 210, 131, 128]),
        ([210, 131, 132, 128], 0.0, [210, 131, 132, 128]),
        ([97, 97, 97, 128], -0.17, [97, 97, 97, 128]),
    ];
    for (source_rgba, turns, expected) in cases {
        let source = make_solid_texture(
            &context,
            1,
            1,
            to_rgba(source_rgba, context.texture_format()),
        );
        let passes = [EffectPass {
            shader: "effect-color-adjust".into(),
            uniforms: HashMap::new(),
            packed_params: Some(vec![0.0, 1.0, 0.0, turns, 1.0]),
            aux_texture_id: None,
            lut3d_asset_id: None,
            bindings: HashMap::new(),
            capture_id: None,
            capture_only: false,
            ..Default::default()
        }];
        effects.begin_frame();
        let output = effects
            .apply(
                &context,
                ApplyEffectsOptions {
                    source: &source,
                    aux_textures: &[],
                    aux_textures_2: &[],
                    aux_storage_buffers: &[],
                    width: 1,
                    height: 1,
                    passes: &passes,
                    time: 0.0,
                },
            )
            .expect("color adjust render failed");
        let actual = to_rgba(
            read_pixel(&context, &output, 0, 0),
            context.texture_format(),
        );
        for channel in 0..4 {
            assert!(
                actual[channel].abs_diff(expected[channel]) <= 1,
                "source {source_rgba:?}, hue {turns}: expected {expected:?}, got {actual:?}"
            );
        }
    }
}

#[test]
fn captures_marked_pre_transform_output_without_replacing_layer_source() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let w = 4u32;
    let h = 4u32;
    let source = make_solid_texture(&context, w, h, [0, 255, 0, 255]);
    compositor.upsert_texture("green".into(), source, w, h);
    let frame = make_frame(
        w,
        h,
        [0.0, 0.0, 0.0, 1.0],
        vec![FrameItemDescriptor::Layer(LayerDescriptor {
            texture_id: "green".into(),
            transform: full_canvas_transform(w, h),
            opacity: 1.0,
            blend_mode: BlendMode::Normal,
            effect_pass_groups: vec![],
            masks: Vec::new(),
            pre_transform_passes: vec![EffectPass {
                shader: "effect-color-invert".into(),
                uniforms: HashMap::new(),
                packed_params: None,
                aux_texture_id: None,
                lut3d_asset_id: None,
                bindings: HashMap::new(),
                capture_id: Some("test/intermediate".into()),
                capture_only: true,
                ..Default::default()
            }],
            globe: None,
            motion: None,
        })],
    );
    let output = compositor
        .render_frame_to_texture(&context, &frame)
        .expect("render failed");
    let captured = compositor
        .output_tap_texture("test/intermediate")
        .expect("marked pre-transform output should be retained");
    let rgba = to_rgba(
        read_pixel(&context, captured, 1, 1),
        context.texture_format(),
    );
    assert!(rgba[0] > 245, "inverted red should be max: {rgba:?}");
    assert!(rgba[1] < 10, "inverted green should be zero: {rgba:?}");
    let output_rgba = to_rgba(
        read_pixel(&context, &output, 1, 1),
        context.texture_format(),
    );
    assert!(
        output_rgba[0] < 10,
        "source red should stay zero: {output_rgba:?}"
    );
    assert!(
        output_rgba[1] > 245,
        "source green should stay max: {output_rgba:?}"
    );
    assert!(
        output_rgba[2] < 10,
        "source blue should stay zero: {output_rgba:?}"
    );
    assert!(rgba[2] > 245, "inverted blue should be max: {rgba:?}");
}

#[test]
fn invalid_plugin_shader_returns_error_instead_of_panicking() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };

    let error = compositor
        .register_plugin_shader_program(
            &context,
            &effects::ShaderSignature::fragment("invalid-plugin-shader", "not valid wgsl"),
        )
        .expect_err("invalid shader registration should fail");

    assert!(matches!(error, CompositorError::PluginShader(_)));
}

#[test]
fn globe_rejects_nested_globe() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let w = 512u32;
    let h = 512u32;
    let source = make_solid_texture(&context, 512, 256, [0, 255, 0, 255]);
    compositor.upsert_texture("source-tex".into(), source, 512, 256);

    let nested_inner = LayerDescriptor {
        texture_id: "source-tex".into(),
        transform: full_canvas_transform(w, h),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };

    let nested_outer = LayerDescriptor {
        texture_id: "source-tex".into(),
        transform: full_canvas_transform(w, h),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: Some(compositor::GlobeDescriptor {
            source: Box::new(nested_inner),
            source_key: "nested-inner-key".into(),
            source_tap: None,
            source_scope: None,
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            view_rotation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            fov: 90.0,
            distortion: 0.0,
            aspect: 1.0,
            zoom: 1.0,
            avm: false,
            avm_eye_z: -4.0,
            inspector: None,
        }),
        motion: None,
    };

    let invalid_globe_layer = LayerDescriptor {
        texture_id: "globe-tex".into(),
        transform: full_canvas_transform(w, h),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: Some(compositor::GlobeDescriptor {
            source: Box::new(nested_outer),
            source_key: "nested-outer-key".into(),
            source_tap: None,
            source_scope: None,
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            view_rotation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            fov: 90.0,
            distortion: 0.0,
            aspect: 1.0,
            zoom: 1.0,
            avm: false,
            avm_eye_z: -4.0,
            inspector: None,
        }),
        motion: None,
    };

    let frame = make_frame(
        w,
        h,
        [0.0, 0.0, 0.0, 0.0],
        vec![FrameItemDescriptor::Layer(invalid_globe_layer)],
    );
    let result = compositor.render_frame_to_texture(&context, &frame);
    assert!(matches!(
        result,
        Err(CompositorError::NestedGlobeNotAllowed)
    ));
}

#[test]
fn globe_renders_sphere_and_clears_cache_at_boundary() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let w = 512u32;
    let h = 512u32;
    let source = make_solid_texture(&context, 512, 256, [0, 255, 0, 255]);
    compositor.upsert_texture("pano-erp".into(), source, 512, 256);

    let source_layer = LayerDescriptor {
        texture_id: "pano-erp".into(),
        transform: full_canvas_transform(512, 256),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };

    let globe_layer = LayerDescriptor {
        texture_id: "globe-layer-1".into(),
        transform: full_canvas_transform(w, h),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: Some(compositor::GlobeDescriptor {
            source: Box::new(source_layer),
            source_key: "pts-100-config-a".into(),
            source_tap: None,
            source_scope: None,
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            view_rotation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            fov: 90.0,
            distortion: 0.0,
            aspect: 1.0,
            zoom: 1.0,
            avm: false,
            avm_eye_z: -4.0,
            inspector: None,
        }),
        motion: None,
    };

    let frame = make_frame(
        w,
        h,
        [0.0, 0.0, 0.0, 0.0],
        vec![FrameItemDescriptor::Layer(globe_layer)],
    );

    let output = compositor
        .render_frame_to_texture(&context, &frame)
        .expect("globe render should succeed");

    // Same-frame cache should retain the 512x256 ERP texture under its sourceKey
    assert!(
        compositor
            .globe_cached_texture("pts-100-config-a")
            .is_some(),
        "globe sourceKey ERP texture should be cached within same frame"
    );

    // Center of sphere (256, 256): inside sphere disk, non-zero alpha, green color
    let center_rgba = to_rgba(
        read_pixel(&context, &output, 256, 256),
        context.texture_format(),
    );
    assert!(
        center_rgba[3] > 200,
        "center pixel alpha should be high (solid sphere disk)"
    );
    assert!(
        center_rgba[1] > 100,
        "center pixel should sample green source ERP"
    );

    // Corner (10, 10): outside sphere disk, transparent alpha = 0
    let corner_rgba = to_rgba(
        read_pixel(&context, &output, 10, 10),
        context.texture_format(),
    );
    assert_eq!(
        corner_rgba[3], 0,
        "corner outside sphere should be completely transparent"
    );

    // Frame boundary clear: next frame clears cache
    let next_frame = make_frame(w, h, [0.0, 0.0, 0.0, 0.0], vec![]);
    let _ = compositor.render_frame_to_texture(&context, &next_frame);
    assert!(
        compositor
            .globe_cached_texture("pts-100-config-a")
            .is_none(),
        "globe cache must be cleared across frame boundaries"
    );
}

#[test]
fn globe_analytic_inverse_camera_matches_output_camera() {
    use compositor::output_camera::OutputCamera;
    let camera = OutputCamera {
        erp: false,
        avm: false,
        avm_distance: 4.0,
        fov: 150.0,
        distortion: 0.5,
        aspect: 16.0 / 9.0,
    };
    // Center of view: direction [0.0, 0.0, 1.0] -> point [0.5, 0.5]
    let pt = camera.point([0.0, 0.0, 1.0]).expect("center point");
    assert!((pt[0] - 0.5).abs() < 1e-6);
    assert!((pt[1] - 0.5).abs() < 1e-6);

    // Direction at FOV > 180 (e.g. 200 deg stereographic):
    let wide_camera = OutputCamera {
        erp: false,
        avm: false,
        avm_distance: 4.0,
        fov: 200.0,
        distortion: 1.0,
        aspect: 1.0,
    };
    // Behind camera along -Z has point None if antipodal, but near edge (>180 wrapped ray):
    // A ray at angle 95 deg from +Z: z = cos(95 deg) < 0
    let theta = 95.0_f64.to_radians();
    let d = [theta.sin(), 0.0, theta.cos()];
    let pt_wide = wide_camera.point(d).expect("wide FOV wraps past 90 deg");
    assert!(pt_wide[0] >= 0.0 && pt_wide[0] <= 1.0);
}

fn inspector_layer(texture_id: &str, w: u32, h: u32, distance: f32) -> LayerDescriptor {
    let source = LayerDescriptor {
        texture_id: texture_id.into(),
        transform: full_canvas_transform(2048, 1024),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };
    LayerDescriptor {
        texture_id: "inspector-output".into(),
        transform: full_canvas_transform(w, h),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: Some(compositor::GlobeDescriptor {
            source: Box::new(source),
            source_key: "shared-pts".into(),
            source_tap: None,
            source_scope: None,
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            view_rotation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            fov: 60.0,
            distortion: 0.5,
            aspect: 4.0 / 3.0,
            zoom: 1.0,
            avm: false,
            avm_eye_z: -4.0,
            inspector: Some(compositor::GlobeInspectorDescriptor {
                distance,
                vertical_fov: 45.0,
                width: w,
                height: h,
                full_coverage: true,
            }),
        }),
        motion: None,
    }
}

#[test]
fn inspector_grid_distinguishes_zero_axes_at_half_opacity() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let source = make_solid_texture(&context, 4, 2, [0, 0, 0, 255]);
    compositor.upsert_texture("grid-source".into(), source, 4, 2);
    for size in [129, 257, 385] {
        for (lon, lat, red) in [
            (0.0_f32, 15.0_f32, true),
            (15.0, 0.0, true),
            (0.0, 30.0, true),
            (30.0, 15.0, false),
            (15.0, 30.0, false),
            (180.0, 15.0, false),
        ] {
            let mut layer = inspector_layer("grid-source", size, size, 3.0);
            let (sy, cy) = (lon.to_radians() * 0.5).sin_cos();
            let (sp, cp) = (lat.to_radians() * 0.5).sin_cos();
            layer.globe.as_mut().unwrap().observer_quaternion =
                [cy * cp, -cy * sp, sy * cp, sy * sp];
            let frame = make_frame(
                size,
                size,
                [0.0; 4],
                vec![FrameItemDescriptor::Layer(layer)],
            );
            let output = compositor
                .render_frame_to_texture(&context, &frame)
                .unwrap();
            let pixel = |x, y| {
                to_rgba(
                    read_pixel(&context, &output, x, y),
                    context.texture_format(),
                )
            };
            let middle = size / 2;
            let center = pixel(middle, middle);
            assert_eq!(center[3], 255, "grid overlays opaque media");
            assert!(
                (125..=140).contains(&center[0]),
                "50% red at {lon}/{lat}, {size}: {center:?}"
            );
            if red {
                assert!(center[1] < 12, "zero axes are red: {center:?}");
            } else {
                assert!(
                    (125..=140).contains(&center[1]),
                    "other lines are yellow: {center:?}"
                );
            }
            assert!(center[2] < 12, "50% blue attenuation: {center:?}");
            // Move diagonally off either axis, including their intersections.
            let off_line = pixel(middle + 3, middle + 3);
            assert!(
                off_line[0] < 30,
                "thin line at {lon}/{lat}, {size}: {off_line:?}"
            );
        }
    }
}

#[test]
fn inspector_perspective_nearest_surface_orientation_and_distance() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    // Green front hemisphere with a red-to-blue latitude gradient. The far root
    // would sample the black back hemisphere; a Y mirror swaps red and blue.
    let (sw, sh) = (256u32, 128u32);
    let source = context.create_render_texture(sw, sh, "inspector-gradient");
    let mut pixels = Vec::with_capacity((sw * sh * 4) as usize);
    for y in 0..sh {
        for x in 0..sw {
            let rgba = if (sw / 4..3 * sw / 4).contains(&x) {
                [
                    (255 * (sh - 1 - y) / (sh - 1)) as u8,
                    180,
                    (255 * y / (sh - 1)) as u8,
                    255,
                ]
            } else {
                [0, 0, 0, 255]
            };
            let native = to_rgba(rgba, context.texture_format());
            pixels.extend_from_slice(&native);
        }
    }
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &source,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &pixels,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(sw * 4),
            rows_per_image: None,
        },
        wgpu::Extent3d {
            width: sw,
            height: sh,
            depth_or_array_layers: 1,
        },
    );
    compositor.upsert_texture("inspector-gradient".into(), source, sw, sh);
    let (w, h) = (320, 240);
    let layer = inspector_layer("inspector-gradient", w, h, 3.0);
    let mut frame = make_frame(w, h, [0.0; 4], vec![FrameItemDescriptor::Layer(layer)]);
    let near = compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();
    let pixel = |texture: &wgpu::Texture, x, y| {
        to_rgba(
            read_pixel(&context, texture, x, y),
            context.texture_format(),
        )
    };
    // Sample off the orientation grid to isolate source orientation and shading.
    let center = pixel(&near, w / 2 + 12, h / 2 + 12);
    assert!(
        center[3] > 240 && center[1] > 150,
        "nearest +Z front: {center:?}"
    );
    for (x, y) in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)] {
        assert_eq!(pixel(&near, x, y)[3], 0, "transparent sphere miss");
    }
    let top = pixel(&near, 175, 55);
    let bottom = pixel(&near, 175, 185);
    assert!(
        top[0] > top[2] + 20,
        "Y-down top samples upper ERP: {top:?}"
    );
    assert!(
        bottom[2] > bottom[0] + 20,
        "Y-down bottom samples lower ERP: {bottom:?}"
    );
    // Analytic projected radius = h/(2*tan(vfov/2)*sqrt(d*d-1)).
    let radius = h as f32 / (2.0 * (22.5_f32.to_radians()).tan() * (8.0_f32).sqrt());
    for (x, y) in [(w / 2 + 80, h / 2), (w / 2, h / 2 + 80)] {
        assert!(
            pixel(&near, x, y)[3] > 240,
            "screen aspect preserves a circle"
        );
    }
    assert!(pixel(&near, w / 2 + (radius + 4.0) as u32, h / 2)[3] < 5);
    let FrameItemDescriptor::Layer(layer) = &mut frame.items[0] else {
        unreachable!()
    };
    layer
        .globe
        .as_mut()
        .unwrap()
        .inspector
        .as_mut()
        .unwrap()
        .distance = 5.0;
    let far = compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();
    assert_eq!(
        pixel(&far, w / 2 + 80, h / 2)[3],
        0,
        "distance changes diameter"
    );
    assert!(pixel(&far, w / 2 + 40, h / 2)[3] > 240);
    let FrameItemDescriptor::Layer(layer) = &mut frame.items[0] else {
        unreachable!()
    };
    layer.globe.as_mut().unwrap().observer_quaternion = [0.0, 0.0, 1.0, 0.0];
    let orbited = compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();
    let back = pixel(&orbited, w / 2 + 12, h / 2 + 12);
    assert!(
        back[1] + 80 < center[1],
        "WXYZ orbit samples back hemisphere: {back:?}"
    );
}

#[test]
fn inspector_footprint_matches_output_camera_center_and_corners_and_full_erp() {
    use compositor::output_camera::OutputCamera;
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let source = make_solid_texture(
        &context,
        512,
        256,
        to_rgba([0, 150, 0, 255], context.texture_format()),
    );
    compositor.upsert_texture("footprint-source".into(), source, 512, 256);
    let (w, h) = (640, 480);
    let mut layer = inspector_layer("footprint-source", w, h, 3.0);
    layer
        .globe
        .as_mut()
        .unwrap()
        .inspector
        .as_mut()
        .unwrap()
        .full_coverage = false;
    let mut frame = make_frame(w, h, [0.0; 4], vec![FrameItemDescriptor::Layer(layer)]);
    let output = compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();
    let camera = OutputCamera {
        erp: false,
        avm: false,
        avm_distance: 4.0,
        fov: 60.0,
        distortion: 0.5,
        aspect: 4.0 / 3.0,
    };
    let screen_point = |u, v| {
        let [x, y, z] = camera.direction(u, v).unwrap();
        let scale = h as f64 / (2.0 * 22.5_f64.to_radians().tan() * (3.0 - z));
        (
            (w as f64 / 2.0 + x * scale).floor() as u32,
            (h as f64 / 2.0 + y * scale).floor() as u32,
        )
    };
    // Keep the coverage probe away from the grid and forward marker.
    let center = to_rgba(
        read_pixel(&context, &output, w / 2 + 25, h / 2 + 20),
        context.texture_format(),
    );
    assert!(center[3] > 240 && center[1] > 160);
    for (u, v) in [(0.01, 0.01), (0.99, 0.01), (0.01, 0.99), (0.99, 0.99)] {
        let (x, y) = screen_point(u, v);
        let corner = to_rgba(
            read_pixel(&context, &output, x, y),
            context.texture_format(),
        );
        assert!(
            corner[3] > 240 && corner[0] > 140 && corner[2] < 100,
            "inverse camera footprint corner ({u},{v}) must be yellow: {corner:?}"
        );
    }
    // This ray is visible on the globe but beyond the H=60/e=0.5 footprint.
    let sample = (w / 2 + 195, h / 2 + 25);
    let outside = to_rgba(
        read_pixel(&context, &output, sample.0, sample.1),
        context.texture_format(),
    );
    let FrameItemDescriptor::Layer(layer) = &mut frame.items[0] else {
        unreachable!()
    };
    let globe = layer.globe.as_mut().unwrap();
    globe.fov = 360.0;
    globe.inspector.as_mut().unwrap().full_coverage = true;
    let erp = compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();
    let covered = to_rgba(
        read_pixel(&context, &erp, sample.0, sample.1),
        context.texture_format(),
    );
    assert!(
        covered[3] > 240 && covered[1] > outside[1] + 35,
        "ERP full coverage bypasses finite FOV gate: outside={outside:?}, covered={covered:?}"
    );
}

#[test]
fn inspector_cache_distinguishes_erp_dimensions_and_source_identity() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    for (id, color) in [
        ("source-a", [0, 200, 0, 255]),
        ("source-b", [200, 0, 0, 255]),
    ] {
        let source = make_solid_texture(&context, 32, 16, to_rgba(color, context.texture_format()));
        compositor.upsert_texture(id.into(), source, 32, 16);
    }
    let inspector = inspector_layer("source-a", 128, 96, 3.0);
    let mut gauge = inspector.clone();
    gauge.globe.as_mut().unwrap().inspector = None;
    let second_source = inspector_layer("source-b", 128, 96, 3.0);
    let frame = make_frame(
        128,
        96,
        [0.0; 4],
        vec![
            FrameItemDescriptor::Layer(gauge.clone()),
            FrameItemDescriptor::Layer(inspector.clone()),
            FrameItemDescriptor::Layer(second_source.clone()),
        ],
    );
    compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();
    let gauge_erp = compositor
        .globe_cached_texture_for(gauge.globe.as_ref().unwrap())
        .unwrap();
    let inspector_erp = compositor
        .globe_cached_texture_for(inspector.globe.as_ref().unwrap())
        .unwrap();
    let second_erp = compositor
        .globe_cached_texture_for(second_source.globe.as_ref().unwrap())
        .unwrap();
    assert_eq!((gauge_erp.width(), gauge_erp.height()), (512, 256));
    assert_eq!((inspector_erp.width(), inspector_erp.height()), (384, 192));
    assert_ne!(gauge_erp, inspector_erp);
    assert_ne!(inspector_erp, second_erp);
    let a = to_rgba(
        read_pixel(&context, inspector_erp, 192, 96),
        context.texture_format(),
    );
    let b = to_rgba(
        read_pixel(&context, second_erp, 192, 96),
        context.texture_format(),
    );
    assert!(a[1] > 180 && a[0] < 10, "first source remains green: {a:?}");
    assert!(b[0] > 180 && b[1] < 10, "second source remains red: {b:?}");
}

#[test]
fn inspector_reuses_erp_for_orbit_until_its_scope_is_released() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let source = make_solid_texture(&context, 32, 16, [200, 0, 0, 255]);
    compositor.upsert_texture("source".into(), source, 32, 16);
    let mut layer = inspector_layer("source", 128, 96, 3.0);
    let globe = layer.globe.as_mut().unwrap();
    globe.source_scope = Some("inspector:1".into());
    globe.source.pre_transform_passes.push(EffectPass {
        shader: "effect-color-invert".into(),
        capture_id: Some("test/nested-erp".into()),
        ..Default::default()
    });
    let mut frame = make_frame(128, 96, [0.0; 4], vec![FrameItemDescriptor::Layer(layer)]);
    compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();
    assert!(compositor.output_tap_texture("test/nested-erp").is_none());

    compositor.release_texture("source");
    let FrameItemDescriptor::Layer(layer) = &mut frame.items[0] else {
        unreachable!()
    };
    layer.globe.as_mut().unwrap().observer_quaternion = [0.0, 1.0, 0.0, 0.0];
    compositor.reset_program_resources("another-surface");
    compositor
        .render_frame_to_texture(&context, &frame)
        .unwrap();

    compositor.reset_program_resources("inspector:1");
    assert!(matches!(
        compositor.render_frame_to_texture(&context, &frame),
        Err(compositor::CompositorError::MissingTexture { .. })
    ));
}

#[test]
fn independent_frame_preserves_main_non_persistent_program_resources_and_sweeps_own_transients() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let source = make_solid_texture(
        &context,
        16,
        8,
        to_rgba([40, 180, 90, 255], context.texture_format()),
    );
    compositor.upsert_texture("main-source".into(), source, 16, 8);

    let main_pass: EffectPass = serde_json::from_value(serde_json::json!({
        "shader": "effect-color-invert",
        "op": "clear",
        "namespace": "adaptive:main",
        "resources": [
            { "kind": "texture", "id": "transient-tex", "width": 16, "height": 8, "format": "rgba8unorm", "persistent": false },
            { "kind": "buffer", "id": "transient-buf", "sizeBytes": 64, "persistent": false }
        ],
        "clear": { "target": { "kind": "texture", "id": "transient-tex" }, "color": [0.0, 0.0, 0.0, 1.0] }
    }))
    .expect("main transient pass");
    let main_layer = LayerDescriptor {
        texture_id: "main-source".into(),
        transform: full_canvas_transform(32, 32),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![main_pass],
        globe: None,
        motion: None,
    };
    let main_frame = make_frame(
        32,
        32,
        [0.0, 0.0, 0.0, 1.0],
        vec![FrameItemDescriptor::Layer(main_layer)],
    );
    compositor
        .render_frame_to_texture(&context, &main_frame)
        .expect("main render");
    let main_frame_index = compositor.program_frame_index();
    assert_eq!(compositor.program_resource_counts(), (1, 1));

    // Render an independent inspector globe frame (plus its own transient resource)
    // and ensure main-frame non-persistent program resources survive intact.
    let mut sphere = inspector_layer("main-source", 192, 192, 3.0);
    sphere
        .globe
        .as_mut()
        .unwrap()
        .source
        .pre_transform_passes
        .push(
        serde_json::from_value(serde_json::json!({
            "shader": "effect-color-invert",
            "op": "clear",
            "namespace": "sphere-temp",
            "resources": [
                { "kind": "buffer", "id": "sphere-transient", "sizeBytes": 32, "persistent": false }
            ],
            "clear": { "target": { "kind": "buffer", "id": "sphere-transient" }, "value": 0 }
        }))
        .expect("independent transient pass"),
    );
    let sphere_frame = make_frame(192, 192, [0.0; 4], vec![FrameItemDescriptor::Layer(sphere)]);
    compositor
        .render_independent_frame_to_texture(&context, &sphere_frame)
        .expect("independent sphere render");
    assert_eq!(compositor.program_frame_index(), main_frame_index);
    assert_eq!(
        compositor.program_resource_counts(),
        (1, 1),
        "main non-persistent resources must survive while independent transients are swept"
    );

    // An ordinary main frame that stops referencing those resources still sweeps them.
    let plain_layer = LayerDescriptor {
        texture_id: "main-source".into(),
        transform: full_canvas_transform(32, 32),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };
    let plain_frame = make_frame(
        32,
        32,
        [0.0, 0.0, 0.0, 1.0],
        vec![FrameItemDescriptor::Layer(plain_layer)],
    );
    compositor
        .render_frame_to_texture(&context, &plain_frame)
        .expect("plain main render");
    assert_eq!(compositor.program_resource_counts(), (0, 0));
}

#[test]
fn direct_sdr_inspector_globe_matches_general_composited_globe_pixels() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let source = make_solid_texture(
        &context,
        64,
        32,
        to_rgba([30, 170, 60, 255], context.texture_format()),
    );
    compositor.upsert_texture("sdr-inspector-src".into(), source, 64, 32);
    let mut single_layer = inspector_layer("sdr-inspector-src", 192, 192, 3.0);
    {
        let globe = single_layer.globe.as_mut().unwrap();
        globe.avm = true;
        globe.fov = 100.0;
        globe.inspector.as_mut().unwrap().full_coverage = false;
    }
    let fast_frame = make_frame(
        192,
        192,
        [0.0; 4],
        vec![FrameItemDescriptor::Layer(single_layer.clone())],
    );
    // Add a fully transparent second layer to force the general multi-layer Rgba16Float path.
    let dummy_transparent = LayerDescriptor {
        texture_id: "sdr-inspector-src".into(),
        transform: full_canvas_transform(192, 192),
        opacity: 0.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: None,
    };
    let general_frame = make_frame(
        192,
        192,
        [0.0; 4],
        vec![
            FrameItemDescriptor::Layer(single_layer),
            FrameItemDescriptor::Layer(dummy_transparent),
        ],
    );
    let fast = compositor
        .render_independent_frame_to_texture(&context, &fast_frame)
        .expect("direct SDR inspector render");
    let general = compositor
        .render_frame_to_texture(&context, &general_frame)
        .expect("general multi-layer inspector render");
    for (x, y) in [(0, 0), (96, 96), (108, 108), (96, 20), (150, 96)] {
        let a = rgba_pixel(&context, &fast, x, y);
        let b = rgba_pixel(&context, &general, x, y);
        for ch in 0..4 {
            assert!(
                a[ch].abs_diff(b[ch]) <= 2,
                "pixel ({x},{y}) channel {ch} mismatch between direct SDR {a:?} and general {b:?}"
            );
        }
    }
}

fn scene_effect_frame(w: u32, h: u32, clear: [f32; 4]) -> FrameDescriptor {
    make_frame(
        w,
        h,
        clear,
        vec![FrameItemDescriptor::SceneEffect {
            effect_pass_groups: vec![vec![EffectPass {
                shader: "effect-color-invert".into(),
                uniforms: HashMap::new(),
                packed_params: None,
                aux_texture_id: None,
                bindings: HashMap::new(),
                capture_id: None,
                capture_only: false,
                lut3d_asset_id: None,
                ..Default::default()
            }]],
            masks: Vec::new(),
        }],
    )
}

fn motion_layer() -> LayerDescriptor {
    LayerDescriptor {
        // No source texture is uploaded, even with a video-like id.
        texture_id: "video:procedural-motion".into(),
        transform: full_canvas_transform(256, 256),
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        effect_pass_groups: vec![],
        masks: Vec::new(),
        pre_transform_passes: vec![],
        globe: None,
        motion: Some(compositor::MotionGaugeDescriptor {
            orientation: [1.0, 0.0, 0.0, 0.0],
            source_frame: compositor::SourceOrientationFrame {
                reference_to_ned: [1.0, 0.0, 0.0, 0.0],
                body_from_frd: [1.0, 0.0, 0.0, 0.0],
            },
            observer_quaternion: [1.0, 0.0, 0.0, 0.0],
            zoom: 1.0,
            show_axes: [true; 3],
            axis_colors: [
                [1.0, 0.0, 0.0, 1.0],
                [0.0, 1.0, 0.0, 1.0],
                [0.0, 0.0, 1.0, 1.0],
            ],
            show_labels: false,
            center_shape: "sphere".into(),
            output_direction: None,
            size: 256,
        }),
    }
}

fn render_motion(
    context: &GpuContext,
    compositor: &mut Compositor,
    layer: LayerDescriptor,
) -> wgpu::Texture {
    compositor
        .render_frame_to_texture(
            context,
            &make_frame(256, 256, [0.0; 4], vec![FrameItemDescriptor::Layer(layer)]),
        )
        .expect("procedural motion must render without uploaded textures")
}

fn rgba_pixel(context: &GpuContext, texture: &wgpu::Texture, x: u32, y: u32) -> [u8; 4] {
    to_rgba(read_pixel(context, texture, x, y), context.texture_format())
}

#[test]
fn motion_helmet_mesh_renders_from_embedded_asset() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let mut layer = motion_layer();
    let motion = layer.motion.as_mut().expect("motion layer");
    motion.center_shape = "helmet".into();
    motion.show_axes = [true; 3];
    let output = render_motion(&context, &mut compositor, layer);
    let mut visible = 0;
    for y in 0..256 {
        for x in 0..256 {
            if rgba_pixel(&context, &output, x, y)[3] > 0 {
                visible += 1;
            }
        }
    }
    assert!(
        visible > 100,
        "embedded helmet must produce visible pixels: {visible}"
    );
    assert_eq!(rgba_pixel(&context, &output, 0, 0)[3], 0);
    assert_axis_color(rgba_pixel(&context, &output, 171, 128), 1);
}

fn assert_axis_color(pixel: [u8; 4], axis: usize) {
    assert!(
        pixel[3] > 240 && pixel[axis] > 80,
        "axis {axis} must be opaque and lit: {pixel:?}"
    );
    for component in 0..3 {
        if component != axis {
            assert!(
                pixel[component] < 10,
                "axis {axis} must keep its configured color: {pixel:?}"
            );
        }
    }
}

#[test]
fn motion_source_attitude_frd_axes_observer_and_real_depth() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let mut layer = motion_layer();
    let identity = render_motion(&context, &mut compositor, layer.clone());
    assert_axis_color(rgba_pixel(&context, &identity, 171, 128), 1);
    assert_axis_color(rgba_pixel(&context, &identity, 128, 171), 2);
    let hub = rgba_pixel(&context, &identity, 128, 128);
    assert!(
        hub[3] > 240 && hub[0] > 80 && hub[1] > 80 && hub[2] > 80,
        "hub must occlude the rear +X forward axis: {hub:?}"
    );
    assert_eq!(rgba_pixel(&context, &identity, 0, 0)[3], 0);
    assert_eq!(rgba_pixel(&context, &identity, 128, 65)[3], 0);

    let s = std::f32::consts::FRAC_1_SQRT_2;
    layer.motion.as_mut().unwrap().orientation = [s, 0.0, 0.0, s];
    let yawed = render_motion(&context, &mut compositor, layer.clone());
    assert_axis_color(rgba_pixel(&context, &yawed, 171, 128), 0);
    assert_axis_color(rgba_pixel(&context, &yawed, 128, 128), 1);
    assert_eq!(rgba_pixel(&context, &yawed, 85, 128)[3], 0);

    layer.motion.as_mut().unwrap().orientation = [s, 0.0, s, 0.0];
    let pitched = render_motion(&context, &mut compositor, layer.clone());
    assert_axis_color(rgba_pixel(&context, &pitched, 128, 85), 0);
    assert_axis_color(rgba_pixel(&context, &pitched, 171, 128), 1);

    layer.motion.as_mut().unwrap().orientation = [s, s, 0.0, 0.0];
    let rolled = render_motion(&context, &mut compositor, layer.clone());
    assert_axis_color(rgba_pixel(&context, &rolled, 128, 171), 1);
    assert_axis_color(rgba_pixel(&context, &rolled, 85, 128), 2);

    let gauge = layer.motion.as_mut().unwrap();
    gauge.orientation = [1.0, 0.0, 0.0, 0.0];
    gauge.observer_quaternion = [s, 0.0, 0.0, s];
    let observed = render_motion(&context, &mut compositor, layer.clone());
    assert_axis_color(rgba_pixel(&context, &observed, 85, 128), 0);
    assert_axis_color(rgba_pixel(&context, &observed, 128, 171), 2);

    let gauge = layer.motion.as_mut().unwrap();
    gauge.observer_quaternion = [1.0, 0.0, 0.0, 0.0];
    gauge.orientation = [0.0, 0.0, 0.0, 1.0];
    let reversed = render_motion(&context, &mut compositor, layer);
    assert_axis_color(rgba_pixel(&context, &reversed, 128, 128), 0);
}

#[test]
fn motion_visibility_colors_labels_zoom_and_cube_are_effective() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let mut layer = motion_layer();
    layer.motion.as_mut().unwrap().show_axes[1] = false;
    let hidden = render_motion(&context, &mut compositor, layer.clone());
    assert_eq!(rgba_pixel(&context, &hidden, 171, 128)[3], 0);
    assert_axis_color(rgba_pixel(&context, &hidden, 128, 171), 2);

    let gauge = layer.motion.as_mut().unwrap();
    gauge.show_axes[1] = true;
    gauge.axis_colors[1] = [1.0, 0.0, 0.0, 1.0];
    let colored = render_motion(&context, &mut compositor, layer.clone());
    assert_axis_color(rgba_pixel(&context, &colored, 171, 128), 0);
    assert_eq!(rgba_pixel(&context, &colored, 230, 128)[3], 0);
    assert_axis_color(rgba_pixel(&context, &colored, 184, 128), 0);
    layer.motion.as_mut().unwrap().show_labels = true;
    let labeled = render_motion(&context, &mut compositor, layer.clone());
    let letter = rgba_pixel(&context, &labeled, 230, 128);
    assert!(
        letter[3] > 100
            && letter[0] > 100
            && letter[0] >= letter[3] / 2
            && letter[1] == 0
            && letter[2] == 0,
        "Y label must use configured red on antialiased strokes: {letter:?}"
    );

    let gauge = layer.motion.as_mut().unwrap();
    gauge.show_labels = false;
    gauge.zoom = 0.5;
    let zoomed_out = render_motion(&context, &mut compositor, layer.clone());
    assert_eq!(rgba_pixel(&context, &zoomed_out, 184, 128)[3], 0);

    let gauge = layer.motion.as_mut().unwrap();
    gauge.zoom = 1.0;
    gauge.show_axes = [false; 3];
    let sphere = render_motion(&context, &mut compositor, layer.clone());
    assert_eq!(rgba_pixel(&context, &sphere, 138, 118)[3], 0);
    layer.motion.as_mut().unwrap().center_shape = "cube".into();
    let cube = render_motion(&context, &mut compositor, layer);
    assert!(
        rgba_pixel(&context, &cube, 138, 118)[3] > 240,
        "cube has real corner geometry"
    );
}

#[test]
fn motion_output_direction_is_world_fixed_and_observer_relative() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let mut layer = motion_layer();
    let gauge = layer.motion.as_mut().unwrap();
    gauge.show_axes = [false; 3];
    gauge.output_direction = Some([0.0, 1.0, 0.0]);
    let first = render_motion(&context, &mut compositor, layer.clone());
    let reference = rgba_pixel(&context, &first, 171, 128);
    assert!(
        reference[3] > 240 && reference[0] > reference[1] && reference[1] > reference[2] + 50,
        "optional world output arrow is gold: {reference:?}"
    );
    let s = std::f32::consts::FRAC_1_SQRT_2;
    layer.motion.as_mut().unwrap().orientation = [s, 0.0, s, 0.0];
    let source_changed = render_motion(&context, &mut compositor, layer.clone());
    assert_eq!(
        rgba_pixel(&context, &source_changed, 171, 128),
        reference,
        "world arrow must not rotate with source attitude"
    );
    layer.motion.as_mut().unwrap().observer_quaternion = [s, 0.0, 0.0, -s];
    let observer_changed = render_motion(&context, &mut compositor, layer);
    assert_eq!(rgba_pixel(&context, &observer_changed, 171, 128)[3], 0);
    let front = rgba_pixel(&context, &observer_changed, 128, 128);
    assert!(
        front[3] > 240 && front[0] > front[2] + 50,
        "world arrow follows inverse observer: {front:?}"
    );
}

#[test]
fn motion_uniform_slots_keep_multiple_layer_poses_distinct() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let first = motion_layer();
    let mut second = motion_layer();
    second.transform.center_x = 384.0;
    let s = std::f32::consts::FRAC_1_SQRT_2;
    second.motion.as_mut().unwrap().orientation = [s, 0.0, 0.0, s];
    let frame = make_frame(
        512,
        256,
        [0.0; 4],
        vec![
            FrameItemDescriptor::Layer(first),
            FrameItemDescriptor::Layer(second),
        ],
    );
    for _ in 0..3 {
        let output = compositor
            .render_frame_to_texture(&context, &frame)
            .unwrap();
        assert_axis_color(rgba_pixel(&context, &output, 171, 128), 1);
        assert_axis_color(rgba_pixel(&context, &output, 427, 128), 0);
        assert_eq!(rgba_pixel(&context, &output, 341, 128)[3], 0);
    }
}

#[test]
fn motion_rejects_invalid_pose_before_texture_lookup() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let mut layer = motion_layer();
    layer.motion.as_mut().unwrap().orientation = [0.0; 4];
    let result = compositor.render_frame_to_texture(
        &context,
        &make_frame(256, 256, [0.0; 4], vec![FrameItemDescriptor::Layer(layer)]),
    );
    assert!(matches!(result, Err(CompositorError::InvalidMotionGauge)));
}

#[test]
fn motion_takes_precedence_over_optional_globe_without_texture_input() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let mut layer = inspector_layer("deliberately-missing-globe-source", 256, 256, 3.0);
    layer.motion = motion_layer().motion;
    let output = render_motion(&context, &mut compositor, layer);
    assert_axis_color(rgba_pixel(&context, &output, 171, 128), 1);
}

// Exercise the actual provider shader through the shared effect executor.
fn panorama_direct_test_source() -> String {
    let ts =
        include_str!("../../../../packages/provider-panorama-direct/src/panorama-direct-shader.ts")
            .replace("\r\n", "\n");
    let core = ts
        .split("const PANORAMA_CORE_WGSL = /* wgsl */ `")
        .nth(1)
        .unwrap()
        .split("`;")
        .next()
        .unwrap();
    ts.split("export const PANORAMA_DIRECT_WGSL_SOURCE = /* wgsl */ `")
        .nth(1)
        .unwrap()
        .split("`;")
        .next()
        .unwrap()
        .replace("${PANORAMA_CORE_WGSL}", core)
}

#[test]
fn optical_panorama_direct_gpu_preserves_main_weights_and_raw_uv() {
    let Some((context, _)) = setup() else {
        return;
    };
    let source = panorama_direct_test_source();
    let module = naga::front::wgsl::parse_str(&source).unwrap();
    naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::all(),
    )
    .validate(&module)
    .unwrap();
    let mut pipeline = EffectPipeline::new(&context);
    // Fixed observation ray bypasses only output framing, retaining production
    // camera projection, validity, RS and blending code unchanged.
    let fragment = source.rfind("@fragment").unwrap();
    let mut production = source[..fragment].to_owned();
    production.push_str(
        r#"
        @fragment fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
            let d = normalize(u.params[5].xyz);
            return panorama_direct_sample(d, d);
        }
    "#,
    );
    let mut signature = effects::ShaderSignature::fragment("seam-color", production);
    signature.with_aux = true;
    signature.requires_storage = true;
    pipeline
        .register_shader_program(&context, &signature)
        .unwrap();
    let mut diagnostic = source[..fragment].to_owned();
    diagnostic.push_str(
        r#"
        @fragment fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
            let d = normalize(u.params[5].xyz);
            let a = project_camera_rs(d, d, true);
            let b = project_camera_rs(d, d, false);
            return vec4f(a.uv, b.uv);
        }
    "#,
    );
    let mut signature = effects::ShaderSignature::fragment("seam-uv", diagnostic);
    signature.with_aux = true;
    signature.requires_storage = true;
    pipeline
        .register_shader_program(&context, &signature)
        .unwrap();
    let primary = make_solid_texture(
        &context,
        4,
        4,
        to_rgba([255, 0, 0, 255], context.texture_format()),
    );
    let secondary = make_solid_texture(
        &context,
        4,
        4,
        to_rgba([0, 0, 255, 255], context.texture_format()),
    );
    let mut calibration = vec![0.0_f64; 102];
    calibration[0] = 3.0;
    calibration[1] = 0.07;
    for offset in [4, 21] {
        calibration[offset..offset + 5].copy_from_slice(&[0.1, 0.1, 0.5, 0.5, 1.0]);
    }
    calibration[38..47].copy_from_slice(&[1., 0., 0., 0., 1., 0., 0., 0., 1.]);
    for offset in (56..101).step_by(9) {
        calibration[offset..offset + 9].copy_from_slice(&[1., 0., 0., 0., 1., 0., 0., 0., 1.]);
    }
    let angle = 5.0_f64.to_radians();
    let (s, c) = angle.sin_cos();
    calibration[47..56].copy_from_slice(&[-c, 0., s, 0., 1., 0., -s, 0., -c]);
    let normal = compositor::panorama_seam::optical_seam_normal(&calibration).unwrap();
    let render = |pipeline: &mut EffectPipeline,
                  shader: &str,
                  d: [f64; 3],
                  enabled: bool,
                  rs: bool,
                  calibration: &[f64]| {
        let mut params = vec![0.0_f32; 40];
        if enabled {
            for i in 0..3 {
                params[17 + i] = normal[i] as f32;
            }
        }
        for i in 0..3 {
            params[20 + i] = d[i] as f32;
        }
        let mut packed: Vec<f32> = calibration.iter().map(|v| *v as f32).collect();
        if rs {
            params[12] = 102.0;
            params[14] = 1.0;
            params[15] = 2.0;
            params[6] = 1.0;
            params[8..12].copy_from_slice(&[0.015_f32.cos(), 0.015_f32.sin(), 0., 0.]);
            packed.extend_from_slice(&[
                0.01_f32.cos(),
                0.01_f32.sin(),
                0.,
                0.,
                0.02_f32.cos(),
                0.,
                0.02_f32.sin(),
                0.,
            ]);
            packed[74..83].copy_from_slice(&[1., 0., 0., 0., 1., 0., 0., 0., 1.]);
        }
        let pass = EffectPass {
            shader: shader.into(),
            packed_params: Some(params),
            packed_calibration: Some(packed),
            ..Default::default()
        };
        pipeline.begin_frame();
        let output = pipeline
            .apply(
                &context,
                ApplyEffectsOptions {
                    source: &primary,
                    aux_textures: &[Some(&secondary)],
                    aux_textures_2: &[],
                    aux_storage_buffers: &[],
                    width: 1,
                    height: 1,
                    passes: &[pass],
                    time: 0.0,
                },
            )
            .unwrap();
        to_rgba(
            read_pixel(&context, &output, 0, 0),
            context.texture_format(),
        )
    };
    for rs in [false, true] {
        for degrees in [-5.0_f64, -2.5, 0.0, 2.5, 5.0] {
            let a = degrees.to_radians();
            let d = [a.cos(), 0., a.sin()];
            let pixel = render(&mut pipeline, "seam-color", d, true, rs, &calibration);
            assert_eq!(
                pixel,
                render(&mut pipeline, "seam-color", d, false, rs, &calibration),
                "Direct ignores the seam switch, including RS"
            );
            if !rs {
                let distance = d[2]
                    - (calibration[49] * d[0] + calibration[52] * d[1] + calibration[55] * d[2]);
                let t = ((distance + 0.07) / 0.14).clamp(0.0, 1.0);
                let weight = t * t * (3.0 - 2.0 * t);
                assert!(
                    (f64::from(pixel[0]) - 255.0 * weight).abs() < 2.0,
                    "main optical weight {degrees} {pixel:?}"
                );
            }
            assert_eq!(
                render(&mut pipeline, "seam-uv", d, false, rs, &calibration),
                render(&mut pipeline, "seam-uv", d, true, rs, &calibration),
                "raw UV must not move"
            );
        }
    }
}

/// Optional cross-repository fixture: point at the paired Premium shader folder.
#[test]
fn optical_panorama_adaptive_gpu_blends_in_place_and_wraps_longitude() {
    let Ok(directory) = std::env::var("RIMECUT_TEST_ADAPTIVE_SHADERS") else {
        eprintln!("skip paired Adaptive GPU fixture: RIMECUT_TEST_ADAPTIVE_SHADERS unset");
        return;
    };
    let Some((context, _)) = setup() else {
        return;
    };
    let seam = std::fs::read_to_string(std::path::Path::new(&directory).join("seam_resolve.wgsl"))
        .unwrap()
        .replace(
            "// @include color_gain.wgsl",
            &std::fs::read_to_string(std::path::Path::new(&directory).join("color_gain.wgsl"))
                .unwrap(),
        );
    let projector = std::fs::read_to_string(
        std::path::Path::new(&directory).join("three_input_projector.wgsl"),
    )
    .unwrap();
    let direct = panorama_direct_test_source()
        .replace("@fragment\nfn fragment_main", "fn panorama_direct_fragment")
        .replace(
            "fn panorama_direct_fragment(input: VertexOutput) -> @location(0) vec4f",
            "fn panorama_direct_fragment(input: VertexOutput) -> vec4f",
        );
    for source in [&seam, &format!("{direct}\n{projector}")] {
        let module = naga::front::wgsl::parse_str(source).unwrap();
        naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::all(),
        )
        .validate(&module)
        .unwrap();
    }
    let mut pipeline = EffectPipeline::new(&context);
    let signature: effects::ShaderSignature = serde_json::from_value(serde_json::json!({
        "id": "adaptive-seam",
        "wgslSource": seam,
        "bindings": [
            { "group": 0, "binding": 0, "kind": "texture" },
            { "group": 0, "binding": 1, "kind": "sampler" },
            { "group": 1, "binding": 0, "kind": "uniform" },
            { "group": 1, "binding": 1, "kind": "calibration" },
            { "group": 2, "binding": 0, "kind": "texture" },
            { "group": 2, "binding": 1, "kind": "sampler" },
            { "group": 3, "binding": 0, "kind": "storage", "readOnly": true },
            { "group": 3, "binding": 1, "kind": "storage", "readOnly": true }
        ]
    }))
    .unwrap();
    pipeline
        .register_shader_program(&context, &signature)
        .unwrap();
    // The current seam shader also reads the temporal color-retention state.
    let frame_state = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("seam-fixture-frame-state"),
        size: 64,
        usage: wgpu::BufferUsages::STORAGE,
        mapped_at_creation: false,
    });
    let atlas = make_solid_texture(&context, 360, 480, [0, 0, 0, 255]);
    let mut pixels = Vec::new();
    for y in 0..480 {
        let global_y = if y < 240 { 720 + y } else { 840 + y - 240 };
        let color = to_rgba(
            [
                if y < 240 { 255 } else { 0 },
                (global_y * 255 / 1800) as u8,
                if y < 240 { 0 } else { 255 },
                255,
            ],
            context.texture_format(),
        );
        pixels.extend_from_slice(&color.repeat(360));
    }
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &atlas,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &pixels,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(360 * 4),
            rows_per_image: None,
        },
        wgpu::Extent3d {
            width: 360,
            height: 480,
            depth_or_array_layers: 1,
        },
    );
    // Both source maps describe the same unchanged destination coordinates.
    // Tiny x displacement exercises the production non-identity TPS path.
    let mut map = Vec::<f32>::new();
    for y in 0..16 {
        for x in 0..16 {
            for _ in 0..2 {
                map.extend_from_slice(&[x as f32 + 0.001, y as f32, 1., 1.]);
            }
        }
    }
    let map_buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("seam-fixture-map"),
        size: map.len() as u64 * 4,
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    context
        .queue()
        .write_buffer(&map_buffer, 0, bytemuck::cast_slice(&map));
    let mut storage = vec![0.0_f32; 140];
    let m = &mut storage[102..];
    m[0] = 0.;
    m[1] = 0.;
    m[2] = 2.;
    m[3] = 2.;
    m[4] = 16.;
    m[5] = 16.;
    m[6] = 3600.;
    m[7] = 1800.;
    m[8] = 720.;
    m[9] = 240.;
    m[10] = 840.;
    m[11] = 240.;
    m[12] = 900.;
    m[17] = 15.;
    m[18] = 2.;
    m[19] = 2.;
    m[28] = 1.;
    m[29] = 1.;
    m[34] = 1.;
    let angle = 5.0_f64.to_radians();
    let (s, c) = angle.sin_cos();
    let a = std::f64::consts::FRAC_1_SQRT_2;
    let rear = [
        -(c + 0.5 * (1. - c)),
        a * s,
        -0.5 * (1. - c),
        a * s,
        c,
        -a * s,
        -0.5 * (1. - c),
        -a * s,
        -(c + 0.5 * (1. - c)),
    ];
    let mut calibration = vec![0.0_f64; 102];
    calibration[0] = 3.;
    calibration[38..47].copy_from_slice(&[1., 0., 0., 0., 1., 0., 0., 0., 1.]);
    calibration[47..56].copy_from_slice(&rear);
    let n = compositor::panorama_seam::optical_seam_normal(&calibration).unwrap();
    for model in [3, 2] {
        storage[0] = model as f32;
        for enabled in [false, true] {
            let mut params = vec![0.0_f32; 40];
            params[32..35].fill(1.);
            params[36..39].fill(1.);
            if enabled {
                params[17..20].copy_from_slice(&n.map(|v| v as f32));
            }
            let pass = EffectPass {
                shader: "adaptive-seam".into(),
                packed_params: Some(params),
                bindings: HashMap::from([(
                    "calibration".into(),
                    effects::EffectBindingData::F32Storage {
                        data: storage.clone(),
                    },
                )]),
                ..Default::default()
            };
            pipeline.begin_frame();
            let output = make_solid_texture(&context, 72, 360, [0; 4]);
            let mut encoder = context.device().create_command_encoder(&Default::default());
            pipeline
                .encode_program_render_pass(
                    &context,
                    &mut encoder,
                    &pass,
                    &[
                        effects::ProgramBindingValue::texture(0, 0, &atlas),
                        effects::ProgramBindingValue::texture(2, 0, &atlas),
                        effects::ProgramBindingValue::buffer(3, 0, &map_buffer),
                        effects::ProgramBindingValue::buffer(3, 1, &frame_state),
                    ],
                    &output.create_view(&Default::default()),
                    context.texture_format(),
                    72,
                    360,
                    0.,
                )
                .unwrap();
            context.queue().submit(Some(encoder.finish()));
            for x in [0, 1, 17, 35, 36, 54, 70, 71] {
                for y in [155, 175, 180, 185, 205] {
                    let pixel = to_rgba(
                        read_pixel(&context, &output, x, y),
                        context.texture_format(),
                    );
                    let lon = ((f64::from(x) + 0.5) / 72. - 0.5) * 2. * std::f64::consts::PI;
                    let dst_y = 720. + f64::from(y);
                    let lat = ((dst_y + 0.5) / 1800. - 0.5) * std::f64::consts::PI;
                    let z = -n[0] * lon.cos() * lat.cos() - n[1] * lon.sin() * lat.cos()
                        + n[2] * lat.sin();
                    let weight_y = if enabled {
                        900. + (z * if model == 2 { -1. } else { 1. }).asin() / std::f64::consts::PI
                            * 1800.
                    } else {
                        dst_y
                    };
                    let t = ((weight_y - 885.) / 30.).clamp(0., 1.);
                    let alpha = t * t * (3. - 2. * t);
                    assert!(
                        (f64::from(pixel[0]) - 255. * (1. - alpha)).abs() < 2.,
                        "mask {enabled} {x},{y} {pixel:?} expected alpha {alpha}"
                    );
                    assert!(
                        (f64::from(pixel[1]) - dst_y * 255. / 1800.).abs() < 2.,
                        "content moved {enabled} {x},{y} {pixel:?}"
                    );
                    assert_eq!(pixel[3], 255, "valid overlap");
                }
            }
        }
    }
}

#[test]
fn optical_panorama_projector_gpu_fallback_and_band_edges_use_main_direct() {
    let Ok(directory) = std::env::var("RIMECUT_TEST_ADAPTIVE_SHADERS") else {
        eprintln!("skip paired projector GPU fixture: RIMECUT_TEST_ADAPTIVE_SHADERS unset");
        return;
    };
    let Some((context, _)) = setup() else {
        return;
    };
    let projector = std::fs::read_to_string(
        std::path::Path::new(&directory).join("three_input_projector.wgsl"),
    )
    .unwrap();
    // Only replace output framing; retain the production EIS, RS, validity,
    // Direct weights, fused-seam selection and edge blending functions.
    let direct = panorama_direct_test_source().replace(
        "project_output(input.tex_coord)",
        "normalize(u.params[5].xyz)",
    );
    let core = direct
        .replace("@fragment\nfn fragment_main", "fn panorama_direct_fragment")
        .replace(
            "fn panorama_direct_fragment(input: VertexOutput) -> @location(0) vec4f",
            "fn panorama_direct_fragment(input: VertexOutput) -> vec4f",
        );
    let combined = format!("{core}\n{projector}").replace(
        "project_output(input.tex_coord)",
        "normalize(u.params[5].xyz)",
    );
    let mut pipeline = EffectPipeline::new(&context);
    pipeline.register_shader_with_two_aux_textures(&context, "main-direct", &direct);
    pipeline.register_shader_with_two_aux_textures(&context, "adaptive-projector", &combined);
    let primary = make_solid_texture(
        &context,
        4,
        4,
        to_rgba([255, 0, 0, 255], context.texture_format()),
    );
    let secondary = make_solid_texture(
        &context,
        4,
        4,
        to_rgba([0, 0, 255, 255], context.texture_format()),
    );
    let invalid = make_solid_texture(&context, 4, 4, [0; 4]);
    let fused = make_solid_texture(
        &context,
        4,
        4,
        to_rgba([0, 255, 0, 255], context.texture_format()),
    );
    let mut calibration = vec![0.0_f64; 102];
    calibration[0] = 3.;
    calibration[1] = 0.07;
    calibration[101] = 1.;
    for offset in [4, 21] {
        calibration[offset..offset + 5].copy_from_slice(&[0.1, 0.1, 0.5, 0.5, 1.]);
    }
    let identity = [1., 0., 0., 0., 1., 0., 0., 0., 1.];
    calibration[38..47].copy_from_slice(&identity);
    for offset in (56..101).step_by(9) {
        calibration[offset..offset + 9].copy_from_slice(&identity);
    }
    let (sn, c) = 5.0_f64.to_radians().sin_cos();
    calibration[47..56].copy_from_slice(&[-c, 0., sn, 0., 1., 0., -sn, 0., -c]);
    let normal = compositor::panorama_seam::optical_seam_normal(&calibration).unwrap();
    let mut render = |shader: &str, row: f64, enabled: bool, rs: bool, valid: bool| {
        let latitude = (row / 1800. - 0.5) * std::f64::consts::PI;
        let mut params = vec![0.0_f32; 40];
        params[20..23].copy_from_slice(&[-latitude.cos() as f32, 0., latitude.sin() as f32]);
        params[32..35].fill(1.);
        params[36..39].fill(1.);
        if enabled {
            params[17..20].copy_from_slice(&normal.map(|v| v as f32));
        }
        let mut packed: Vec<f32> = calibration.iter().map(|v| *v as f32).collect();
        if rs {
            params[6] = 1.;
            params[8] = 1.;
            params[12] = 102.;
            params[14] = 1.;
            params[15] = 2.;
            packed.extend_from_slice(&[
                0.01_f32.cos(),
                0.01_f32.sin(),
                0.,
                0.,
                0.02_f32.cos(),
                0.,
                0.02_f32.sin(),
                0.,
            ]);
        }
        let pass = EffectPass {
            shader: shader.into(),
            packed_params: Some(params),
            bindings: HashMap::from([(
                "calibration".into(),
                effects::EffectBindingData::F32Storage { data: packed },
            )]),
            ..Default::default()
        };
        pipeline.begin_frame();
        let output = pipeline
            .apply(
                &context,
                ApplyEffectsOptions {
                    source: &primary,
                    aux_textures: &[Some(&secondary)],
                    aux_textures_2: &[Some(if valid { &fused } else { &invalid })],
                    aux_storage_buffers: &[],
                    width: 1,
                    height: 1,
                    passes: &[pass],
                    time: 0.,
                },
            )
            .unwrap();
        to_rgba(
            read_pixel(&context, &output, 0, 0),
            context.texture_format(),
        )
    };
    for enabled in [false, true] {
        for rs in [false, true] {
            for row in [650., 720., 721., 900., 1079., 1080., 1150.] {
                let base = render("main-direct", row, enabled, rs, false);
                assert_eq!(
                    render("adaptive-projector", row, enabled, rs, false),
                    base,
                    "invalid seam must use main Direct: {row}, RS={rs}, enabled={enabled}"
                );
                let result = render("adaptive-projector", row, enabled, rs, true);
                let feather = 1800. * 0.002 / std::f64::consts::PI;
                let smooth = |a: f64, b: f64, x: f64| {
                    let t = ((x - a) / (b - a)).clamp(0., 1.);
                    t * t * (3. - 2. * t)
                };
                let alpha = smooth(720. - feather, 720. + feather, row)
                    .min(1. - smooth(1080. - feather, 1080. + feather, row));
                for i in 0..3 {
                    let expected =
                        f64::from(base[i]) * (1. - alpha) + if i == 1 { 255. * alpha } else { 0. };
                    assert!(
                        (f64::from(result[i]) - expected).abs() < 3.,
                        "edge/outside main Direct: {row}, RS={rs}, enabled={enabled}: {result:?}, {base:?}"
                    );
                }
            }
        }
    }
}
