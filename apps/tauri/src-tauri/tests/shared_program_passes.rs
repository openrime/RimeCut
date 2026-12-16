//! Executable-surface checks for the shared render/compute pass protocol.
//!
//! Every provider (Direct and any other) goes through this one host path: a
//! shader is registered by declaration, passes are submitted in order with
//! named resources, and declared readbacks come back with caller-chosen spans.
//!
//! These tests drive real GPU work: pixels and buffer words are read back
//! through explicit program submissions, so a wrong binding layout, a wrong
//! resource key or a broken chain shows up as wrong bytes — never as a
//! source-string or mock assertion.
//!
//! Two host rules the harness enforces:
//! * On Windows the suite runs on D3D12 and says so (no skip, no Vulkan
//!   fallback): the native product path is D3D12, so a Vulkan pass would
//!   claim coverage the shipped host does not have.

use std::collections::HashMap;

use compositor::{
    Compositor, FrameDescriptor, FrameItemDescriptor, LayerDescriptor, ProgramPassSubmission,
};
use effects::{
    BindingDecl, BindingKind, EffectBindingData, EffectPass, PassCopy, PassOp, PassResourceDecl,
    PassStorageBinding, PassTarget, PassTextureBinding, ProgramTextureFormat, ReadbackFormat,
    ReadbackResult, ReadbackSpec, ResourceRef, ShaderSignature, ShaderStage, StorageValue,
};
use gpu::{wgpu, GpuContext};

const WIDTH: u32 = 8;
const HEIGHT: u32 = 8;

/// Byte tolerance for `rgba8unorm` readbacks: one unorm step of rounding.
const COLOR_TOLERANCE: u8 = 2;

const UNIFORMS: &str = r#"
struct EffectUniforms {
    resolution: vec2f,
    time: f32,
    _pad: f32,
    params: array<vec4f, 10>,
};
"#;

/// Declared fragment shader: samples `group(0) binding(0)` and scales it by
/// `params[0].x`. With an empty `textures` list the host binds the pass input
/// there, which is what the implicit-chain tests rely on.
fn pass_through_fragment() -> ShaderSignature {
    ShaderSignature {
        id: "probe-copy".into(),
        wgsl_source: format!(
            r#"{UNIFORMS}
@group(0) @binding(0) var source_texture: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;

@fragment
fn fragment_main(@location(0) uv: vec2f) -> @location(0) vec4f {{
    let gain = uniforms.params[0].x;
    let sampled = textureSample(source_texture, source_sampler, uv);
    return vec4f(sampled.rgb * gain, 1.0);
}}
"#
        ),
        stage: ShaderStage::Fragment,
        entry_point: None,
        bindings: vec![
            decl(0, 0, BindingKind::Texture { filterable: true }),
            decl(0, 1, BindingKind::Sampler),
            decl(1, 0, BindingKind::Uniform),
        ],
        with_aux: false,
        requires_storage: false,
    }
}

/// Declared compute shader: writes `base + index` into a u32 storage buffer.
fn fill_compute() -> ShaderSignature {
    ShaderSignature {
        id: "probe-fill".into(),
        wgsl_source: format!(
            r#"{UNIFORMS}
@group(0) @binding(0) var<uniform> uniforms: EffectUniforms;
@group(0) @binding(1) var<storage, read_write> out_data: array<u32>;

@compute @workgroup_size(4)
fn main(@builtin(global_invocation_id) id: vec3u) {{
    let base = u32(uniforms.params[0].x);
    out_data[id.x] = base + id.x;
}}
"#
        ),
        stage: ShaderStage::Compute,
        entry_point: None,
        bindings: vec![
            decl(0, 0, BindingKind::Uniform),
            decl(
                0,
                1,
                BindingKind::Storage {
                    read_only: false,
                    min_size: 16,
                },
            ),
        ],
        with_aux: false,
        requires_storage: false,
    }
}

/// Declared fragment shader whose whole output is the calibration payload
/// starting at `params[0].x`; a truncated calibration binding reads zeros.
fn calibration_probe() -> ShaderSignature {
    ShaderSignature {
        id: "probe-calibration".into(),
        wgsl_source: format!(
            r#"{UNIFORMS}
@group(0) @binding(0) var<storage, read> calibration: array<f32>;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;

@fragment
fn fragment_main(@location(0) uv: vec2f) -> @location(0) vec4f {{
    _ = uv;
    let base = u32(uniforms.params[0].x);
    return vec4f(
        calibration[base],
        calibration[base + 1u],
        calibration[base + 2u],
        calibration[base + 3u],
    );
}}
"#
        ),
        stage: ShaderStage::Fragment,
        entry_point: None,
        bindings: vec![
            decl(0, 0, BindingKind::Calibration),
            decl(1, 0, BindingKind::Uniform),
        ],
        with_aux: false,
        requires_storage: false,
    }
}

/// Declared shader that mixes the frame source with the layer's secondary
/// texture. With an empty `textures` list the host fills `g0` from the pass
/// input and `g2` from the aux texture, which is how an offscreen submission
/// hands a provider its two frames.
fn source_plus_aux() -> ShaderSignature {
    ShaderSignature {
        id: "probe-aux".into(),
        wgsl_source: format!(
            r#"{UNIFORMS}
@group(0) @binding(0) var source_texture: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;
@group(2) @binding(0) var aux_texture: texture_2d<f32>;
@group(2) @binding(1) var aux_sampler: sampler;

@fragment
fn fragment_main(@location(0) uv: vec2f) -> @location(0) vec4f {{
    let weight = uniforms.params[0].x;
    let base = textureSample(source_texture, source_sampler, uv);
    let rear = textureSample(aux_texture, aux_sampler, uv);
    return mix(base, rear, weight);
}}
"#
        ),
        stage: ShaderStage::Fragment,
        entry_point: None,
        bindings: vec![
            decl(0, 0, BindingKind::Texture { filterable: true }),
            decl(0, 1, BindingKind::Sampler),
            decl(1, 0, BindingKind::Uniform),
            decl(2, 0, BindingKind::Texture { filterable: true }),
            decl(2, 1, BindingKind::Sampler),
        ],
        with_aux: false,
        requires_storage: false,
    }
}

/// Legacy Direct registration: no declarations and no stage, so the host
/// derives the Direct layout (`g0b0` texture, `g0b1` sampler, `g1b0` uniform,
/// `g1b1` read-only storage) from the flags alone.
fn legacy_scaling_shader() -> ShaderSignature {
    ShaderSignature {
        id: "probe-legacy".into(),
        wgsl_source: format!(
            r#"{UNIFORMS}
@group(0) @binding(0) var source_texture: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;
@group(1) @binding(1) var<storage, read> calibration: array<f32>;

@fragment
fn fragment_main(@location(0) uv: vec2f) -> @location(0) vec4f {{
    let sampled = textureSample(source_texture, source_sampler, uv);
    let bias = calibration[1];
    return vec4f(sampled.rgb * uniforms.params[0].x + vec3f(bias), 1.0);
}}
"#
        ),
        stage: ShaderStage::Fragment,
        entry_point: None,
        bindings: Vec::new(),
        with_aux: false,
        requires_storage: true,
    }
}

/// Legacy Direct registration with `withSecondary`: the host synthesizes the
/// fixed layout including `group(2)` from the flags alone, so a pass that has
/// no rear texture must be given the shared placeholder instead of failing.
fn legacy_aux_scaling_shader() -> ShaderSignature {
    ShaderSignature {
        id: "probe-legacy-aux".into(),
        wgsl_source: format!(
            r#"{UNIFORMS}
@group(0) @binding(0) var source_texture: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;
@group(2) @binding(0) var aux_texture: texture_2d<f32>;
@group(2) @binding(1) var aux_sampler: sampler;

@fragment
fn fragment_main(@location(0) uv: vec2f) -> @location(0) vec4f {{
    let base = textureSample(source_texture, source_sampler, uv);
    let rear = textureSample(aux_texture, aux_sampler, uv);
    return vec4f(base.rgb * uniforms.params[0].x + rear.rgb, 1.0);
}}
"#
        ),
        stage: ShaderStage::Fragment,
        entry_point: None,
        bindings: Vec::new(),
        with_aux: true,
        requires_storage: false,
    }
}

/// Legacy Direct registration whose storage block arrives under the gyro
/// `bindings.matrices` key rather than `bindings.calibration`.
fn legacy_matrices_probe() -> ShaderSignature {
    ShaderSignature {
        id: "probe-legacy-matrices".into(),
        wgsl_source: format!(
            r#"{UNIFORMS}
@group(0) @binding(0) var source_texture: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;
@group(1) @binding(1) var<storage, read> matrices: array<f32>;

@fragment
fn fragment_main(@location(0) uv: vec2f) -> @location(0) vec4f {{
    _ = uv;
    let index = u32(uniforms.params[0].x);
    let value = matrices[index] / 255.0;
    return vec4f(value, value * 0.5, 0.25, 1.0);
}}
"#
        ),
        stage: ShaderStage::Fragment,
        entry_point: None,
        bindings: Vec::new(),
        with_aux: false,
        requires_storage: true,
    }
}

fn decl(group: u32, binding: u32, kind: BindingKind) -> BindingDecl {
    BindingDecl {
        group,
        binding,
        kind,
    }
}

/// The native product path is D3D12 on Windows, so the suite pins it there.
/// A missing D3D12 adapter is a hard failure there; only other targets skip.
#[cfg(target_os = "windows")]
fn setup() -> Option<(GpuContext, Compositor)> {
    let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
    descriptor.backends = wgpu::Backends::DX12;
    let instance = pollster::block_on(wgpu::util::new_instance_with_webgpu_detection(descriptor));
    let context = pollster::block_on(GpuContext::new_with_instance_and_surface(instance, None))
        .expect(
            "shared pass tests require a D3D12 adapter on Windows; \
             refusing to fall back to another backend",
        );
    assert_eq!(
        context.backend(),
        wgpu::Backend::Dx12,
        "shared pass tests must exercise the D3D12 path"
    );
    let info = context.adapter().get_info();
    eprintln!(
        "shared-program passes backend: {:?} / {} (vendor 0x{:04X}, device 0x{:04X})",
        context.backend(),
        info.name,
        info.vendor,
        info.device
    );
    let compositor = Compositor::new(&context);
    Some((context, compositor))
}

#[cfg(not(target_os = "windows"))]
fn setup() -> Option<(GpuContext, Compositor)> {
    let context = match pollster::block_on(GpuContext::new()) {
        Ok(context) => context,
        Err(error) => {
            eprintln!("skipped: no GPU adapter ({error})");
            return None;
        }
    };
    eprintln!("shared-program passes backend: {:?}", context.backend());
    let compositor = Compositor::new(&context);
    Some((context, compositor))
}

/// Uploads a deterministic 8-bit gradient so a flat output is unmistakable.
fn source_texture(context: &GpuContext) -> wgpu::Texture {
    let mut pixels = vec![0u8; (WIDTH * HEIGHT * 4) as usize];
    for y in 0..HEIGHT {
        for x in 0..WIDTH {
            let index = ((y * WIDTH + x) * 4) as usize;
            pixels[index] = (x * 32) as u8;
            pixels[index + 1] = (y * 32) as u8;
            pixels[index + 2] = 64;
            pixels[index + 3] = 255;
        }
    }
    let texture = context.device().create_texture(&wgpu::TextureDescriptor {
        label: Some("probe-source"),
        size: wgpu::Extent3d {
            width: WIDTH,
            height: HEIGHT,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        // Host frame textures are created with COPY_SRC; a copy pass from
        // `frame-source` requires the fixture to match production usage.
        usage: wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &pixels,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(WIDTH * 4),
            rows_per_image: Some(HEIGHT),
        },
        wgpu::Extent3d {
            width: WIDTH,
            height: HEIGHT,
            depth_or_array_layers: 1,
        },
    );
    texture
}

/// Full-canvas quad so the pass writes the target one-to-one.
fn full_canvas_transform() -> compositor::QuadTransformDescriptor {
    compositor::QuadTransformDescriptor {
        center_x: WIDTH as f32 / 2.0,
        center_y: HEIGHT as f32 / 2.0,
        width: WIDTH as f32,
        height: HEIGHT as f32,
        rotation_degrees: 0.0,
        flip_x: false,
        flip_y: false,
    }
}

fn frame_with_passes(passes: Vec<EffectPass>) -> FrameDescriptor {
    FrameDescriptor {
        width: WIDTH,
        height: HEIGHT,
        frame_index: 0,
        clear: compositor::CanvasClearDescriptor {
            color: [0.0, 0.0, 0.0, 1.0],
        },
        items: vec![FrameItemDescriptor::Layer(LayerDescriptor {
            texture_id: "probe-source".into(),
            transform: full_canvas_transform(),
            opacity: 1.0,
            blend_mode: compositor::BlendMode::Normal,
            effect_pass_groups: vec![],
            masks: Vec::new(),
            pre_transform_passes: passes,
            globe: None,
            motion: None,
        })],
        time: 0.25,
    }
}

fn texture_decl(id: &str, format: ProgramTextureFormat) -> PassResourceDecl {
    PassResourceDecl::Texture {
        id: id.into(),
        width: WIDTH,
        height: HEIGHT,
        format,
        persistent: false,
    }
}

/// Declaring a resource is what puts a pass on the declarative executor while
/// it still writes the *implicit* chain (no `target`). Providers do this for
/// scratch/calibration resources attached to a chain pass.
fn chain_hook(id: &str) -> PassResourceDecl {
    PassResourceDecl::Buffer {
        id: id.into(),
        size_bytes: 4,
        persistent: false,
        zero_initialize: true,
        native_interop: false,
    }
}

fn readback_spec(id: &str, size: Option<u64>) -> ReadbackSpec {
    ReadbackSpec {
        id: id.into(),
        source: ResourceRef::named(id),
        offset: 0,
        size,
        bytes_per_row: Some(WIDTH * 4),
        format: ReadbackFormat::Raw,
    }
}

fn program_submission(frame: &FrameDescriptor) -> ProgramPassSubmission {
    let FrameItemDescriptor::Layer(layer) = &frame.items[0] else {
        unreachable!("test frame must have a source layer");
    };
    ProgramPassSubmission {
        instance_key: "probe".into(),
        frame_index: frame.frame_index,
        source_texture_id: layer.texture_id.clone(),
        source_width: frame.width,
        source_height: frame.height,
        aux_texture_id: None,
        passes: layer.pre_transform_passes.clone(),
        time: frame.time,
    }
}

fn submit_passes(
    compositor: &mut Compositor,
    context: &GpuContext,
    frame: &FrameDescriptor,
) -> Vec<ReadbackResult> {
    compositor
        .run_program_passes(context, &program_submission(frame))
        .expect("program submission readbacks")
}

fn submit_frame(compositor: &mut Compositor, context: &GpuContext, frame: &FrameDescriptor) {
    let (_output, commands) = compositor
        .encode_frame_to_texture(context, frame)
        .expect("encode frame");
    context.queue().submit([commands]);
}

fn find<'a>(readbacks: &'a [ReadbackResult], id: &str) -> &'a ReadbackResult {
    readbacks
        .iter()
        .find(|readback| readback.id == id)
        .unwrap_or_else(|| {
            panic!(
                "readback '{id}' missing; delivered {:?}",
                readbacks
                    .iter()
                    .map(|readback| readback.id.as_str())
                    .collect::<Vec<_>>()
            )
        })
}

fn pixel(bytes: &[u8], x: u32, y: u32) -> [u8; 4] {
    let offset = ((y * WIDTH + x) * 4) as usize;
    [
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ]
}

fn assert_pixel(bytes: &[u8], x: u32, y: u32, expected: [u8; 4], what: &str) {
    let actual = pixel(bytes, x, y);
    assert!(
        actual
            .iter()
            .zip(expected.iter())
            .all(|(actual, expected)| actual.abs_diff(*expected) <= COLOR_TOLERANCE),
        "{what}: pixel ({x}, {y}) = {actual:?}, expected {expected:?}"
    );
}

fn unorm_byte(value: f32) -> u8 {
    (value.clamp(0.0, 1.0) * 255.0).round() as u8
}

fn words(bytes: &[u8]) -> Vec<u32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes(chunk.try_into().expect("word")))
        .collect()
}

fn source_pixel(x: u32, y: u32) -> [u8; 4] {
    [(x * 32) as u8, (y * 32) as u8, 64, 255]
}

/// Deterministic "rear" frame, deliberately unlike the main gradient so
/// sampling the wrong texture is unmistakable.
fn aux_texture(context: &GpuContext) -> wgpu::Texture {
    let mut pixels = vec![0u8; (WIDTH * HEIGHT * 4) as usize];
    for y in 0..HEIGHT {
        for x in 0..WIDTH {
            let pixel = aux_pixel(x, y);
            let index = ((y * WIDTH + x) * 4) as usize;
            pixels[index..index + 4].copy_from_slice(&pixel);
        }
    }
    let texture = context.device().create_texture(&wgpu::TextureDescriptor {
        label: Some("probe-aux"),
        size: wgpu::Extent3d {
            width: WIDTH,
            height: HEIGHT,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        // Same as production frame textures: `frame-aux` copies need COPY_SRC.
        usage: wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &pixels,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(WIDTH * 4),
            rows_per_image: Some(HEIGHT),
        },
        wgpu::Extent3d {
            width: WIDTH,
            height: HEIGHT,
            depth_or_array_layers: 1,
        },
    );
    texture
}

fn aux_pixel(x: u32, y: u32) -> [u8; 4] {
    [(255 - x * 30) as u8, (y * 20) as u8, 200, 255]
}

#[test]
fn fragment_pass_writes_declared_target_and_reads_back_pixels() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![texture_decl("copied", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "copied".into(),
        }),
        textures: vec![PassTextureBinding {
            group: 0,
            binding: 0,
            texture: ResourceRef {
                kind: effects::ResourceRefKind::FrameSource,
                id: None,
            },
        }],
        readback: Some(readback_spec("copied", None)),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![pass]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let copied = find(&readbacks, "copied");
    assert_eq!(
        copied.bytes.len(),
        (WIDTH * HEIGHT * 4) as usize,
        "readback honours the declared row pitch"
    );
    assert_pixel(&copied.bytes, 0, 0, source_pixel(0, 0), "copy passthrough");
    assert_pixel(
        &copied.bytes,
        WIDTH - 1,
        0,
        source_pixel(WIDTH - 1, 0),
        "copy passthrough",
    );
    assert_pixel(
        &copied.bytes,
        0,
        HEIGHT - 1,
        source_pixel(0, HEIGHT - 1),
        "copy passthrough",
    );
    // A flat target would fail here: the image must not be uniform.
    let right = ((WIDTH - 1) * 4) as usize;
    assert_ne!(copied.bytes[0], copied.bytes[right]);
}

#[test]
fn compute_pass_dispatches_and_reads_back_declared_buffer_span() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &fill_compute())
        .expect("register compute shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-fill".into(),
        packed_params: Some(vec![10.0]),
        op: PassOp::Compute,
        namespace: Some("probe".into()),
        dispatch: Some([1, 1, 1]),
        resources: vec![PassResourceDecl::Buffer {
            id: "out".into(),
            size_bytes: 16,
            persistent: false,
            zero_initialize: true,
            native_interop: false,
        }],
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 1,
            buffer: StorageValue::Named { id: "out".into() },
        }],
        readback: Some(ReadbackSpec {
            id: "out".into(),
            source: ResourceRef::named("out"),
            offset: 0,
            size: Some(16),
            bytes_per_row: None,
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![pass]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let value = find(&readbacks, "out");
    assert_eq!(value.bytes.len(), 16, "declared byte span is exact");
    assert_eq!(words(&value.bytes), vec![10, 11, 12, 13]);
}

/// A later pass in the same submission reads an earlier pass's named target
/// through the pass `namespace`, not through the raw id.
#[test]
fn later_pass_reads_earlier_named_target_in_the_same_submission() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let stage_one = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![texture_decl("band", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture { id: "band".into() }),
        ..Default::default()
    };
    // Reads `band` (not the frame source) and throws half of it away.
    let stage_two = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![0.5]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![texture_decl("doubled", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "doubled".into(),
        }),
        textures: vec![PassTextureBinding {
            group: 0,
            binding: 0,
            texture: ResourceRef::named("band"),
        }],
        readback: Some(readback_spec("doubled", None)),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![stage_one, stage_two]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let doubled = find(&readbacks, "doubled");
    assert_pixel(&doubled.bytes, 0, 0, [0, 0, 32, 255], "chain multiplicand");
    assert_pixel(
        &doubled.bytes,
        WIDTH - 1,
        0,
        [((WIDTH - 1) * 32 / 2) as u8, 0, 32, 255],
        "second pass sampled the first pass's named target, not the frame source",
    );
}

/// Two namespaces may both own an intermediate called `band`; each readback
/// must see its own namespace's pixels.
#[test]
fn named_intermediates_are_scoped_by_namespace() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let source_ref = || PassTextureBinding {
        group: 0,
        binding: 0,
        texture: ResourceRef::frame_source(),
    };
    // `left/band` = source, `right/band` = source * 0.25.
    let write_left = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("left".into()),
        resources: vec![texture_decl("band", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture { id: "band".into() }),
        textures: vec![source_ref()],
        ..Default::default()
    };
    let write_right = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![0.25]),
        op: PassOp::Render,
        namespace: Some("right".into()),
        resources: vec![texture_decl("band", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture { id: "band".into() }),
        textures: vec![source_ref()],
        ..Default::default()
    };
    // Readbacks are keyed by the caller, so ask under distinct ids; each
    // source resolves `shared` inside its own namespace.
    let copy_left = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("left".into()),
        resources: vec![texture_decl("shared", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "shared".into(),
        }),
        textures: vec![PassTextureBinding {
            group: 0,
            binding: 0,
            texture: ResourceRef::named("band"),
        }],
        readback: Some(ReadbackSpec {
            id: "left-shared".into(),
            source: ResourceRef::named("shared"),
            offset: 0,
            size: None,
            bytes_per_row: Some(WIDTH * 4),
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };
    let copy_right = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("right".into()),
        resources: vec![texture_decl("shared", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "shared".into(),
        }),
        textures: vec![PassTextureBinding {
            group: 0,
            binding: 0,
            texture: ResourceRef::named("band"),
        }],
        readback: Some(ReadbackSpec {
            id: "right-shared".into(),
            source: ResourceRef::named("shared"),
            offset: 0,
            size: None,
            bytes_per_row: Some(WIDTH * 4),
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };

    let frame = frame_with_passes(vec![write_left, write_right, copy_left, copy_right]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let left = find(&readbacks, "left-shared");
    let right = find(&readbacks, "right-shared");
    assert_pixel(
        &left.bytes,
        WIDTH - 1,
        0,
        source_pixel(WIDTH - 1, 0),
        "left namespace keeps the unscaled intermediate",
    );
    assert_pixel(
        &right.bytes,
        WIDTH - 1,
        0,
        [((WIDTH - 1) * 32 / 4) as u8, 0, 16, 255],
        "right namespace keeps its own scaled intermediate",
    );
    assert_ne!(
        left.bytes[((WIDTH - 1) * 4) as usize],
        right.bytes[((WIDTH - 1) * 4) as usize],
        "same id in two namespaces must not alias"
    );
}

/// Three consecutive passes with no explicit target: each writes the implicit
/// chain, so the host must ping-pong instead of reading and writing one
/// texture (which is a validation error, or silently wrong pixels).
#[test]
fn consecutive_implicit_chain_passes_do_not_alias() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let chain_gain = |gain: f32, hook: &str| EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![gain]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![chain_hook(hook)],
        ..Default::default()
    };
    // Final pass pins the chain result into a named target for readback.
    let park = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![texture_decl("chained", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "chained".into(),
        }),
        readback: Some(readback_spec("chained", None)),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![
        chain_gain(1.0, "chain-a"),
        chain_gain(0.5, "chain-b"),
        park,
    ]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let chained = find(&readbacks, "chained");
    assert_pixel(
        &chained.bytes,
        0,
        0,
        [0, 0, 32, 255],
        "first chain pass output survives into the second",
    );
    assert_pixel(
        &chained.bytes,
        WIDTH - 1,
        0,
        [((WIDTH - 1) * 32 / 2) as u8, 0, 32, 255],
        "second chain pass scaled the first pass's output",
    );
    assert_pixel(
        &chained.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        [
            ((WIDTH - 1) * 32 / 2) as u8,
            ((HEIGHT - 1) * 32 / 2) as u8,
            32,
            255,
        ],
        "chain keeps the full gradient, not a single stale row",
    );
}

/// A legacy Direct signature (no `bindings`, no `stage`) registers and runs
/// through the same registry, on the Direct layout the flags describe.
#[test]
fn legacy_direct_signature_runs_through_the_shared_registry() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    assert!(
        context
            .device()
            .limits()
            .max_storage_buffers_per_shader_stage
            > 0,
        "D3D12 exposes storage buffers; the legacy g1b1 layout needs them"
    );
    compositor
        .register_plugin_shader_program(&context, &legacy_scaling_shader())
        .expect("register legacy Direct shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-legacy".into(),
        packed_params: Some(vec![0.25]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![texture_decl("legacy", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "legacy".into(),
        }),
        // Legacy layout: g1b1 read-only storage carries the Direct
        // `packedCalibration` payload.
        storage: vec![PassStorageBinding {
            group: 1,
            binding: 1,
            buffer: StorageValue::Inline {
                data: vec![0.0, 0.25, 0.0, 0.0],
            },
        }],
        readback: Some(readback_spec("legacy", None)),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![pass]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let legacy = find(&readbacks, "legacy");
    // (0, 0) = source (0, 0, 64) * 0.25 + bias 0.25 on r/g/b.
    assert_pixel(&legacy.bytes, 0, 0, [64, 64, 80, 255], "legacy layout");
    assert_pixel(
        &legacy.bytes,
        WIDTH - 1,
        0,
        [unorm_byte(224.0 / 255.0 * 0.25 + 0.25), 64, 80, 255],
        "legacy layout samples the frame source through g0b0",
    );
}

/// `calibration` is a whole f32 storage block, not a single float: every
/// declared float of `packedCalibration` must be readable.
#[test]
fn declared_calibration_binding_carries_the_full_payload() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &calibration_probe())
        .expect("register calibration shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let calibration: Vec<f32> = (0..40).map(|index| index as f32 * 0.02).collect();
    let calibration = &calibration;
    let pass_at = |id: &str, base: f32| EffectPass {
        shader: "probe-calibration".into(),
        packed_params: Some(vec![base]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![texture_decl(id, ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture { id: id.into() }),
        bindings: HashMap::from([(
            "calibration".to_string(),
            EffectBindingData::F32Storage {
                data: calibration.to_vec(),
            },
        )]),
        readback: Some(readback_spec(id, None)),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![pass_at("calib-low", 0.0), pass_at("calib-high", 36.0)]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);

    let expected_at = |base: usize| {
        [
            unorm_byte(calibration[base]),
            unorm_byte(calibration[base + 1]),
            unorm_byte(calibration[base + 2]),
            unorm_byte(calibration[base + 3]),
        ]
    };
    let low = find(&readbacks, "calib-low");
    assert_pixel(&low.bytes, 0, 0, expected_at(0), "calibration[0..4]");
    assert_pixel(
        &low.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        expected_at(0),
        "calibration[0..4] is flat across the target",
    );
    let high = find(&readbacks, "calib-high");
    assert_pixel(
        &high.bytes,
        0,
        0,
        expected_at(36),
        "the 37th..40th calibration floats are bound, not just the first",
    );
}

/// `offset`/`size` are taken literally for buffer readbacks.
#[test]
fn buffer_readback_honours_declared_offset_and_span() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &fill_compute())
        .expect("register compute shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-fill".into(),
        packed_params: Some(vec![10.0]),
        op: PassOp::Compute,
        namespace: Some("probe".into()),
        dispatch: Some([1, 1, 1]),
        resources: vec![PassResourceDecl::Buffer {
            id: "words".into(),
            size_bytes: 16,
            persistent: false,
            zero_initialize: true,
            native_interop: false,
        }],
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 1,
            buffer: StorageValue::Named { id: "words".into() },
        }],
        readback: Some(ReadbackSpec {
            id: "words-tail".into(),
            source: ResourceRef::named("words"),
            offset: 8,
            size: Some(8),
            bytes_per_row: None,
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![pass]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let tail = find(&readbacks, "words-tail");
    assert_eq!(tail.bytes.len(), 8, "declared span, not the whole buffer");
    assert_eq!(
        words(&tail.bytes),
        vec![12, 13],
        "readback starts at the declared byte offset"
    );
}

/// An unaligned byte span is still a legal readback: the host pads the GPU
/// copy and hands back exactly the declared bytes.
#[test]
fn buffer_readback_returns_unaligned_spans_verbatim() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &fill_compute())
        .expect("register compute shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-fill".into(),
        packed_params: Some(vec![10.0]),
        op: PassOp::Compute,
        namespace: Some("probe".into()),
        dispatch: Some([1, 1, 1]),
        resources: vec![PassResourceDecl::Buffer {
            id: "words".into(),
            size_bytes: 16,
            persistent: false,
            zero_initialize: true,
            native_interop: false,
        }],
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 1,
            buffer: StorageValue::Named { id: "words".into() },
        }],
        readback: Some(ReadbackSpec {
            id: "words-mid".into(),
            source: ResourceRef::named("words"),
            offset: 2,
            size: Some(6),
            bytes_per_row: None,
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![pass]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let mid = find(&readbacks, "words-mid");
    // Words 10, 11, 12, 13 little-endian, bytes [2..8).
    assert_eq!(mid.bytes, vec![0, 0, 11, 0, 0, 0]);
}

/// A readback that runs past the buffer is a provider bug, not a silently
/// truncated result.
#[test]
fn buffer_readback_rejects_spans_outside_the_buffer() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &fill_compute())
        .expect("register compute shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-fill".into(),
        packed_params: Some(vec![10.0]),
        op: PassOp::Compute,
        namespace: Some("probe".into()),
        dispatch: Some([1, 1, 1]),
        resources: vec![PassResourceDecl::Buffer {
            id: "words".into(),
            size_bytes: 16,
            persistent: false,
            zero_initialize: true,
            native_interop: false,
        }],
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 1,
            buffer: StorageValue::Named { id: "words".into() },
        }],
        readback: Some(ReadbackSpec {
            id: "words-overrun".into(),
            source: ResourceRef::named("words"),
            offset: 8,
            size: Some(16),
            bytes_per_row: None,
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![pass]);
    let render_error = match compositor.encode_frame_to_texture(&context, &frame) {
        Ok(_) => panic!("frame rendering must reject deferred readbacks"),
        Err(error) => error,
    };
    assert!(render_error.to_string().contains("runProgramPasses"));
    let error = compositor
        .run_program_passes(&context, &program_submission(&frame))
        .expect_err("a readback span that exceeds the buffer must be rejected");
    let message = error.to_string();
    assert!(
        message.contains("words"),
        "error should name the offending resource: {message}"
    );
}

/// One frame uploads through a declarative compute pass; the next frame
/// re-declares the same persistent buffer twice. `ensure_buffer` may update
/// lifetime/ownership on every declaration, but it must not re-create or zero
/// the existing allocation: zeroing is only for the creation path.
#[test]
fn repeated_declarations_do_not_zero_an_existing_uploaded_buffer() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &fill_compute())
        .expect("register compute shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let buffer_decl = |zero_initialize: bool| PassResourceDecl::Buffer {
        id: "kept-mask".into(),
        size_bytes: 16,
        persistent: true,
        zero_initialize,
        native_interop: false,
    };
    let upload = EffectPass {
        shader: "probe-fill".into(),
        packed_params: Some(vec![10.0]),
        op: PassOp::Compute,
        namespace: Some("probe".into()),
        dispatch: Some([1, 1, 1]),
        resources: vec![buffer_decl(true)],
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 1,
            buffer: StorageValue::Named {
                id: "kept-mask".into(),
            },
        }],
        ..Default::default()
    };
    submit_frame(&mut compositor, &context, &frame_with_passes(vec![upload]));

    // Dispatch nothing, but declare the same named buffer twice before the
    // pass. If either duplicate declaration zeroed it, the readback changes.
    let redeclare_and_read = EffectPass {
        shader: "probe-fill".into(),
        packed_params: Some(vec![99.0]),
        op: PassOp::Compute,
        namespace: Some("probe".into()),
        dispatch: Some([0, 1, 1]),
        resources: vec![buffer_decl(false), buffer_decl(false)],
        storage: vec![PassStorageBinding {
            group: 0,
            binding: 1,
            buffer: StorageValue::Named {
                id: "kept-mask".into(),
            },
        }],
        readback: Some(ReadbackSpec {
            id: "kept-mask".into(),
            source: ResourceRef::named("kept-mask"),
            offset: 0,
            size: Some(16),
            bytes_per_row: None,
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };
    let readbacks = submit_passes(
        &mut compositor,
        &context,
        &frame_with_passes(vec![redeclare_and_read]),
    );
    let kept = find(&readbacks, "kept-mask");
    assert_eq!(
        words(&kept.bytes),
        vec![10, 11, 12, 13],
        "repeated persistent declarations must preserve uploaded words"
    );
}

#[test]
fn persistent_resources_survive_frames_and_reset_disposes_them() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let frame_with_resource = frame_with_passes(vec![EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("probe".into()),
        resources: vec![
            PassResourceDecl::Texture {
                id: "state".into(),
                width: WIDTH,
                height: HEIGHT,
                format: ProgramTextureFormat::Rgba8Unorm,
                persistent: true,
            },
            PassResourceDecl::Buffer {
                id: "scratch".into(),
                size_bytes: 16,
                persistent: false,
                zero_initialize: false,
                native_interop: false,
            },
            PassResourceDecl::Buffer {
                id: "kept".into(),
                size_bytes: 16,
                persistent: true,
                zero_initialize: false,
                native_interop: false,
            },
        ],
        target: Some(PassTarget::Texture { id: "state".into() }),
        ..Default::default()
    }]);
    submit_frame(&mut compositor, &context, &frame_with_resource);
    assert_eq!(compositor.program_resource_counts(), (1, 2));

    // Next frame declares nothing: the transient buffer is gone, the
    // persistent texture and buffer stay.
    submit_frame(
        &mut compositor,
        &context,
        &frame_with_passes(vec![EffectPass {
            shader: "probe-copy".into(),
            packed_params: Some(vec![1.0]),
            op: PassOp::Render,
            namespace: Some("probe".into()),
            ..Default::default()
        }]),
    );
    assert_eq!(compositor.program_resource_counts(), (1, 1));

    compositor.reset_program_resources("probe");
    assert_eq!(compositor.program_resource_counts(), (0, 0));
}

/// `reset_program_resources(ns)` frees only that namespace: another
/// provider's persistent resource stays usable in the next frame.
#[test]
fn reset_releases_only_the_named_namespace() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let persistent_texture = |id: &str, format: ProgramTextureFormat| PassResourceDecl::Texture {
        id: id.into(),
        width: WIDTH,
        height: HEIGHT,
        format,
        persistent: true,
    };
    let left = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("left".into()),
        resources: vec![
            persistent_texture("state", ProgramTextureFormat::Rgba8Unorm),
            PassResourceDecl::Buffer {
                id: "kept".into(),
                size_bytes: 16,
                persistent: true,
                zero_initialize: true,
                native_interop: false,
            },
        ],
        target: Some(PassTarget::Texture { id: "state".into() }),
        ..Default::default()
    };
    let right = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("right".into()),
        resources: vec![persistent_texture(
            "state",
            ProgramTextureFormat::Rgba8Unorm,
        )],
        target: Some(PassTarget::Texture { id: "state".into() }),
        ..Default::default()
    };
    submit_frame(
        &mut compositor,
        &context,
        &frame_with_passes(vec![left, right]),
    );
    assert_eq!(compositor.program_resource_counts(), (2, 1));

    compositor.reset_program_resources("left");
    assert_eq!(
        compositor.program_resource_counts(),
        (1, 0),
        "reset must not touch the other namespace"
    );

    // `right/state` still exists, so a pass may target it without declaring.
    let survivor = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("right".into()),
        target: Some(PassTarget::Texture { id: "state".into() }),
        readback: Some(readback_spec("state", None)),
        ..Default::default()
    };
    let readbacks = submit_passes(
        &mut compositor,
        &context,
        &frame_with_passes(vec![survivor.clone()]),
    );
    let survived = find(&readbacks, "state");
    assert_pixel(
        &survived.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        source_pixel(WIDTH - 1, HEIGHT - 1),
        "the surviving namespace's persistent texture is still rendered into",
    );

    // `left/state` is gone: using it without declaring is an error.
    let freed = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("left".into()),
        target: Some(PassTarget::Texture { id: "state".into() }),
        ..Default::default()
    };
    let result = compositor.encode_frame_to_texture(&context, &frame_with_passes(vec![freed]));
    assert!(
        result.is_err(),
        "the reset namespace's resources must be gone, so targeting them without declaring fails"
    );
}

/// Offscreen submissions are the Direct/Adaptive prepare path: no main frame,
/// the caller supplies frame N's source (and optional rear) texture, and the
/// readbacks come back stamped with the caller's frame index.
#[test]
fn offscreen_submission_reads_back_source_and_aux_at_the_callers_frame_index() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &source_plus_aux())
        .expect("register aux shader");
    compositor.upsert_texture("frame-42".into(), source_texture(&context), WIDTH, HEIGHT);
    compositor.upsert_texture("rear-42".into(), aux_texture(&context), WIDTH, HEIGHT);

    let pass = |weight: f32, id: &str| EffectPass {
        shader: "probe-aux".into(),
        packed_params: Some(vec![weight]),
        op: PassOp::Render,
        namespace: Some("offscreen".into()),
        resources: vec![texture_decl(id, ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture { id: id.into() }),
        readback: Some(readback_spec(id, None)),
        ..Default::default()
    };
    let submission = compositor::ProgramPassSubmission {
        instance_key: "direct-test".into(),
        frame_index: 42,
        source_texture_id: "frame-42".into(),
        source_width: WIDTH,
        source_height: HEIGHT,
        aux_texture_id: Some("rear-42".into()),
        time: 0.5,
        passes: vec![pass(0.0, "from-source"), pass(1.0, "from-aux")],
    };
    let readbacks = compositor
        .run_program_passes(&context, &submission)
        .expect("run offscreen program passes");

    let from_source = find(&readbacks, "from-source");
    let from_aux = find(&readbacks, "from-aux");
    assert_eq!(
        from_source.frame_index, 42,
        "readbacks carry the caller's submission index, not the host's counter"
    );
    assert_eq!(from_aux.frame_index, 42);
    assert_pixel(
        &from_source.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        source_pixel(WIDTH - 1, HEIGHT - 1),
        "offscreen pass sampled frame N's source texture",
    );
    assert_pixel(
        &from_aux.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        aux_pixel(WIDTH - 1, HEIGHT - 1),
        "offscreen pass sampled frame N's aux texture",
    );
    assert_ne!(
        from_source.bytes[0], from_aux.bytes[0],
        "source and aux are distinct textures, not one reused binding"
    );

    // The async seam: the same submission hands back unmapped pending
    // readbacks (the WASM host maps them later), already stamped with the
    // caller's index.
    let pending = compositor
        .submit_program_passes(
            &context,
            &compositor::ProgramPassSubmission {
                frame_index: 44,
                ..submission
            },
        )
        .expect("submit offscreen program passes");
    assert_eq!(pending.len(), 2, "both declared readbacks are queued");
    assert!(
        pending.iter().all(|readback| readback.frame_index == 44),
        "pending readbacks carry the caller's submission index"
    );
    assert_eq!(
        pending
            .iter()
            .map(|readback| readback.id.as_str())
            .collect::<Vec<_>>(),
        vec!["from-source", "from-aux"]
    );

    // An unknown source id is a submission error, not a silent no-op.
    let missing = compositor::ProgramPassSubmission {
        instance_key: "direct-test".into(),
        frame_index: 43,
        source_texture_id: "absent-frame".into(),
        source_width: WIDTH,
        source_height: HEIGHT,
        aux_texture_id: None,
        time: 0.5,
        passes: vec![pass(1.0, "missing-source")],
    };
    assert!(
        compositor.run_program_passes(&context, &missing).is_err(),
        "a submission without its source texture must fail"
    );
}

/// `withSecondary` legacy registrations always declare `group(2)`. A
/// single-source Direct layer has no rear texture, so the host must bind its
/// fallback placeholder instead of failing `MissingProgramValue`.
#[test]
fn legacy_with_aux_registration_uses_the_fallback_secondary_texture() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &legacy_aux_scaling_shader())
        .expect("register legacy with-aux shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-legacy-aux".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("legacy".into()),
        resources: vec![texture_decl("legacy-out", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "legacy-out".into(),
        }),
        readback: Some(readback_spec("legacy-out", None)),
        ..Default::default()
    };
    let readbacks = submit_passes(&mut compositor, &context, &frame_with_passes(vec![pass]));
    let copied = find(&readbacks, "legacy-out");
    assert_pixel(
        &copied.bytes,
        0,
        0,
        source_pixel(0, 0),
        "the fallback secondary contributes nothing, so the source passes through",
    );
    assert_pixel(
        &copied.bytes,
        WIDTH - 1,
        0,
        source_pixel(WIDTH - 1, 0),
        "the pass ran instead of failing on the undeclared rear binding",
    );
}

/// An explicit `frame-source` reference is the decoded layer source, not the
/// implicit chain texture a previous pass produced.
#[test]
fn explicit_frame_source_ignores_the_running_chain() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let dim = |id: &str| EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![0.5]),
        op: PassOp::Render,
        namespace: Some("chain".into()),
        resources: vec![texture_decl(id, ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture { id: id.into() }),
        readback: Some(readback_spec(id, None)),
        ..Default::default()
    };
    let read_original = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("chain".into()),
        resources: vec![texture_decl("original", ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: "original".into(),
        }),
        textures: vec![PassTextureBinding {
            group: 0,
            binding: 0,
            texture: ResourceRef::frame_source(),
        }],
        readback: Some(readback_spec("original", None)),
        ..Default::default()
    };

    let mut frame = frame_with_passes(vec![dim("dimmed"), read_original]);
    frame.frame_index = 7;
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let dimmed = find(&readbacks, "dimmed");
    let original = find(&readbacks, "original");
    assert_eq!(
        original.frame_index, 7,
        "ordinary readbacks carry the frame's host identity, not a render counter"
    );
    assert_pixel(
        &dimmed.bytes,
        WIDTH - 1,
        0,
        [((WIDTH - 1) * 16) as u8, 0, 32, 255],
        "the implicit chain pass scaled the source",
    );
    assert_pixel(
        &original.bytes,
        WIDTH - 1,
        0,
        source_pixel(WIDTH - 1, 0),
        "frame-source stayed the decoded source, not the scaled chain output",
    );
    assert_ne!(
        original.bytes[((WIDTH - 1) * 4) as usize],
        dimmed.bytes[((WIDTH - 1) * 4) as usize],
        "the two references really targeted different textures"
    );
}

/// Capture ids are scoped to the publishing pass namespace: two providers can
/// use the same local id without overwriting each other, and a raw lookup must
/// not reach either namespaced tap.
#[test]
fn output_taps_are_scoped_to_the_publishing_namespace() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &pass_through_fragment())
        .expect("register fragment shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let capture = |namespace: &str, gain: f32| EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![gain]),
        op: PassOp::Render,
        namespace: Some(namespace.into()),
        capture_id: Some("erp".into()),
        capture_only: true,
        ..Default::default()
    };
    let read_tap = |namespace: &str, readback: &str| EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some(namespace.into()),
        resources: vec![texture_decl(readback, ProgramTextureFormat::Rgba8Unorm)],
        target: Some(PassTarget::Texture {
            id: readback.into(),
        }),
        textures: vec![PassTextureBinding {
            group: 0,
            binding: 0,
            texture: ResourceRef::tap("erp"),
        }],
        readback: Some(readback_spec(readback, None)),
        ..Default::default()
    };

    let read_tap_directly = |namespace: &str, readback: &str| EffectPass {
        shader: String::new(),
        op: PassOp::Readback,
        namespace: Some(namespace.into()),
        readback: Some(ReadbackSpec {
            id: readback.into(),
            source: ResourceRef::tap("erp"),
            offset: 0,
            size: None,
            bytes_per_row: Some(WIDTH * 4),
            format: ReadbackFormat::Raw,
        }),
        ..Default::default()
    };

    let legacy_capture = EffectPass {
        shader: "probe-copy".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        capture_id: Some("legacy-tap".into()),
        capture_only: true,
        ..Default::default()
    };

    let frame = frame_with_passes(vec![
        legacy_capture,
        capture("left", 1.0),
        capture("right", 0.25),
        read_tap("left", "left-erp"),
        read_tap("right", "right-erp"),
        read_tap_directly("left", "left-erp-direct"),
    ]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let left = find(&readbacks, "left-erp");
    let right = find(&readbacks, "right-erp");
    let left_direct = find(&readbacks, "left-erp-direct");
    assert_pixel(
        &left.bytes,
        WIDTH - 1,
        0,
        source_pixel(WIDTH - 1, 0),
        "left namespace read its own tap",
    );
    assert_pixel(
        &right.bytes,
        WIDTH - 1,
        0,
        [((WIDTH - 1) * 8) as u8, 0, 16, 255],
        "right namespace read its own tap, not left's",
    );
    // Taps live in the host texture format (BGRA on the D3D12 product path);
    // the direct readback returns those bytes verbatim.
    let source = source_pixel(WIDTH - 1, 0);
    let tap_expected = if context.texture_format() == wgpu::TextureFormat::Bgra8Unorm {
        [source[2], source[1], source[0], source[3]]
    } else {
        source
    };
    assert_pixel(
        &left_direct.bytes,
        WIDTH - 1,
        0,
        tap_expected,
        "a readback sourcing a tap resolves it inside the pass namespace",
    );
    assert!(
        compositor.output_tap_texture("left/erp").is_some(),
        "a namespaced capture is published under its qualified id"
    );
    assert!(
        compositor.output_tap_texture("erp").is_none(),
        "the raw id must not alias a namespaced tap"
    );
    assert!(
        compositor.output_tap_texture("legacy-tap").is_some(),
        "the default namespace publishes under the legacy raw id"
    );

    // Reset is scoped to the publishing provider: default raw taps reset with
    // the default/empty-owner request, and one provider's reset cannot free
    // another provider's tap. "" clears everything.
    compositor.reset_program_resources("default");
    assert!(
        compositor.output_tap_texture("legacy-tap").is_none(),
        "resetting the default namespace releases its raw-id tap"
    );
    assert!(
        compositor.output_tap_texture("left/erp").is_some()
            && compositor.output_tap_texture("right/erp").is_some(),
        "resetting default leaves named provider taps alive"
    );
    compositor.reset_program_resources("left");
    assert!(
        compositor.output_tap_texture("left/erp").is_none(),
        "resetting a provider releases its taps"
    );
    assert!(
        compositor.output_tap_texture("right/erp").is_some(),
        "a different provider's tap survives the scoped reset"
    );
    compositor.reset_program_resources("");
    assert!(
        compositor.output_tap_texture("right/erp").is_none(),
        "the empty namespace clears every retained tap"
    );
}

/// `op:"copy"` sources go through the resource-reference dispatcher: the
/// current frame source and rear texture are valid texture sources alongside
/// named resources and taps.
#[test]
fn texture_copy_accepts_frame_source_and_frame_aux() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );
    compositor.upsert_texture("rear".into(), aux_texture(&context), WIDTH, HEIGHT);

    let copy = |source: ResourceRef, target: &str, readback: &str| EffectPass {
        shader: String::new(),
        op: PassOp::Copy,
        namespace: Some("copy".into()),
        resources: vec![texture_decl(target, ProgramTextureFormat::Rgba8Unorm)],
        copy: Some(PassCopy {
            source,
            target: PassTarget::Texture { id: target.into() },
            offset: 0,
        }),
        readback: Some(readback_spec(readback, None)),
        aux_texture_id: Some("rear".into()),
        ..Default::default()
    };
    let frame = frame_with_passes(vec![
        copy(
            ResourceRef::frame_source(),
            "copied-source",
            "copied-source",
        ),
        copy(
            ResourceRef {
                kind: effects::ResourceRefKind::FrameAux,
                id: None,
            },
            "copied-aux",
            "copied-aux",
        ),
        copy(ResourceRef::frame_source(), "copied-again", "copied-again"),
    ]);
    let readbacks = submit_passes(&mut compositor, &context, &frame);
    let copied_source = find(&readbacks, "copied-source");
    let copied_aux = find(&readbacks, "copied-aux");
    let copied_again = find(&readbacks, "copied-again");
    assert_pixel(
        &copied_source.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        source_pixel(WIDTH - 1, HEIGHT - 1),
        "copy accepted a frame-source reference",
    );
    assert_pixel(
        &copied_aux.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        aux_pixel(WIDTH - 1, HEIGHT - 1),
        "copy accepted a frame-aux reference",
    );
    assert_pixel(
        &copied_again.bytes,
        WIDTH - 1,
        HEIGHT - 1,
        source_pixel(WIDTH - 1, HEIGHT - 1),
        "frame-source stays the original source even after the chain advanced",
    );
}

/// Legacy passes may carry their storage payload under `bindings.matrices`
/// (gyro stabilization) instead of `bindings.calibration`. Registration and
/// execution must expose the same block the old effects path did.
#[test]
fn legacy_matrices_binding_reaches_the_shared_storage_slot() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    compositor
        .register_plugin_shader_program(&context, &legacy_matrices_probe())
        .expect("register legacy matrices shader");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );

    let pass = EffectPass {
        shader: "probe-legacy-matrices".into(),
        packed_params: Some(vec![1.0]),
        op: PassOp::Render,
        namespace: Some("gyro".into()),
        resources: vec![texture_decl(
            "matrices-out",
            ProgramTextureFormat::Rgba8Unorm,
        )],
        target: Some(PassTarget::Texture {
            id: "matrices-out".into(),
        }),
        bindings: HashMap::from([(
            "matrices".to_string(),
            EffectBindingData::F32Storage {
                data: vec![0.0, 10.0, 20.0, 30.0],
            },
        )]),
        readback: Some(readback_spec("matrices-out", None)),
        ..Default::default()
    };
    let readbacks = submit_passes(&mut compositor, &context, &frame_with_passes(vec![pass]));
    let out = find(&readbacks, "matrices-out");
    assert_pixel(
        &out.bytes,
        0,
        0,
        [10, 5, 64, 255],
        "the legacy `matrices` F32Storage block filled group(1) binding(1)",
    );
}

#[test]
fn inline_storage_windows_preserve_lengths_and_values() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let signature: ShaderSignature = serde_json::from_value(serde_json::json!({
        "id": "probe-inline-windows",
        "stage": "compute",
        "wgslSource": r#"
@group(0) @binding(0) var<storage, read> a: array<f32>;
@group(0) @binding(1) var<storage, read> b: array<f32>;
@group(0) @binding(2) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(1) fn main() {
    out[0] = arrayLength(&a);
    out[1] = arrayLength(&b);
    out[2] = u32(a[1]);
    out[3] = u32(b[3]);
}
"#,
        "bindings": [
            {"group":0,"binding":0,"kind":"storage","readOnly":true,"minSize":16},
            {"group":0,"binding":1,"kind":"storage","readOnly":true,"minSize":16},
            {"group":0,"binding":2,"kind":"storage","minSize":16}
        ]
    }))
    .expect("inline signature");
    compositor
        .register_plugin_shader_program(&context, &signature)
        .expect("register inline probe");
    compositor.upsert_texture(
        "probe-source".into(),
        source_texture(&context),
        WIDTH,
        HEIGHT,
    );
    for seed in [10, 30] {
        let passes = [seed, seed + 1]
            .into_iter()
            .enumerate()
            .map(|(index, value)| {
                let output = format!("out-{index}");
                EffectPass {
                    shader: "probe-inline-windows".into(),
                    namespace: Some("inline-probe".into()),
                    op: PassOp::Compute,
                    dispatch: Some([1, 1, 1]),
                    resources: vec![PassResourceDecl::Buffer {
                        id: output.clone(),
                        size_bytes: 16,
                        persistent: false,
                        zero_initialize: false,
                        native_interop: false,
                    }],
                    storage: vec![
                        PassStorageBinding {
                            group: 0,
                            binding: 0,
                            buffer: StorageValue::Inline {
                                data: vec![0.0, value as f32, 0.0, 0.0],
                            },
                        },
                        PassStorageBinding {
                            group: 0,
                            binding: 1,
                            buffer: StorageValue::Inline {
                                data: vec![0.0, 0.0, 0.0, (value + 2) as f32, 0.0, 0.0, 0.0, 0.0],
                            },
                        },
                        PassStorageBinding {
                            group: 0,
                            binding: 2,
                            buffer: StorageValue::Named { id: output.clone() },
                        },
                    ],
                    readback: Some(ReadbackSpec {
                        id: output.clone(),
                        source: ResourceRef::named(output),
                        offset: 0,
                        size: Some(16),
                        bytes_per_row: None,
                        format: ReadbackFormat::Raw,
                    }),
                    ..Default::default()
                }
            })
            .collect();
        let readbacks = submit_passes(&mut compositor, &context, &frame_with_passes(passes));
        for (index, value) in [seed, seed + 1].into_iter().enumerate() {
            let result = find(&readbacks, &format!("out-{index}"));
            let words: Vec<u32> = result
                .bytes
                .chunks_exact(4)
                .map(|bytes| u32::from_le_bytes(bytes.try_into().expect("word")))
                .collect();
            assert_eq!(
                words,
                [4, 8, value, value + 2],
                "inline windows retain their own lengths and values across passes and frames"
            );
        }
    }

    let mut effects = effects::EffectPipeline::new(&context);
    effects.begin_frame();
    let (first, _, _) = effects.upload_program_storage(&context, &[1.0; 4]);
    effects.begin_frame();
    let (next, offset, size) = effects.upload_program_storage(&context, &[2.0; 4]);
    assert_eq!(
        first, next,
        "steady-state frames reuse the host storage allocation"
    );
    assert_eq!((offset, size), (0, 16));
}

/// A storage buffer whose WGSL element is a struct larger than the declared
/// `minSize` floor must still register. The Adaptive panorama control-point
/// programs declare exactly this shape (runtime-sized arrays of 20/48/64-byte
/// structs with a 16-byte floor); a layout that pinned the floor rejected every
/// one of them with "Buffer structure size 48 ... greater than the given
/// `min_binding_size`", and the rejection used to clear the whole host GPU
/// session.
#[test]
fn struct_array_storage_binding_ignores_the_advisory_min_size() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let signature = ShaderSignature {
        id: "probe-struct-array".into(),
        wgsl_source: r#"
struct Payload {
    head: vec4f,
    tail: u32,
    _pad: vec3u,
}

@group(0) @binding(0) var<storage, read_write> out_data: array<Payload>;

@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
    out_data[id.x].tail = 1u;
}
"#
        .into(),
        stage: ShaderStage::Compute,
        entry_point: None,
        bindings: vec![decl(
            0,
            0,
            BindingKind::Storage {
                read_only: false,
                min_size: 16,
            },
        )],
        with_aux: false,
        requires_storage: false,
    };

    compositor
        .register_plugin_shader_program(&context, &signature)
        .expect("a struct array larger than the declared floor must register");
    assert!(compositor.has_plugin_shader_program("probe-struct-array"));
}

/// A rejected program must not stay registered: passes that reference it have
/// to fail with an error instead of encoding the invalid pipeline, which makes
/// the device error handler abort the process.
#[test]
fn rejected_program_is_not_left_registered() {
    let Some((context, mut compositor)) = setup() else {
        return;
    };
    let signature = ShaderSignature {
        id: "probe-rejected".into(),
        wgsl_source: r#"
@fragment
fn fragment_main() -> @location(0) vec4f {
    return not_a_function();
}
"#
        .into(),
        stage: ShaderStage::Fragment,
        entry_point: None,
        bindings: vec![decl(0, 0, BindingKind::Texture { filterable: true })],
        with_aux: false,
        requires_storage: false,
    };

    assert!(
        compositor
            .register_plugin_shader_program(&context, &signature)
            .is_err(),
        "invalid WGSL must be rejected"
    );
    assert!(
        !compositor.has_plugin_shader_program("probe-rejected"),
        "a rejected program must not be bound by later passes"
    );
}
