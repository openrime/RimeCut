use std::collections::HashMap;
use std::sync::OnceLock;

use bytemuck::{Pod, Zeroable};
use effects::{
    ApplyEffectsOptions, EffectPass, EffectPipeline, PassOp, PassTarget, PreparedComputeDispatch,
    ProgramBindingValue, ReadbackSpec, ResourceRef, ResourceRefKind, ShaderSignature, StorageValue,
};
use gpu::{FULLSCREEN_SHADER_SOURCE, GpuContext, wgpu};
use masks::{ApplyMaskFeatherOptions, MaskFeatherPipeline};
use thiserror::Error;
use transitions::{ApplyTransitionOptions, TransitionPass, TransitionPipeline};
use wgpu::util::DeviceExt;

use crate::{
    BlendMode,
    frame::{
        FrameDescriptor, FrameItemDescriptor, GlobeDescriptor, LayerDescriptor,
        MotionGaugeDescriptor, TransitionDescriptor,
    },
    program::{ProgramResources, resource_key},
    texture_pool::TexturePool,
    texture_store::TextureStore,
};

const LAYER_SHADER_SOURCE: &str = include_str!("shaders/layer.wgsl");
const BLEND_SHADER_SOURCE: &str = include_str!("shaders/blend.wgsl");
const MASK_SHADER_SOURCE: &str = include_str!("shaders/mask.wgsl");
const MASK_UNION_SHADER_SOURCE: &str = include_str!("shaders/mask_union.wgsl");
const BLIT_SHADER_SOURCE: &str = include_str!("shaders/blit.wgsl");
const GLOBE_SHADER_SOURCE: &str = include_str!("shaders/globe.wgsl");
const MOTION_SHADER_SOURCE: &str = include_str!("shaders/motion.wgsl");
const HELMET_SHADER_SOURCE: &str = include_str!("shaders/helmet.wgsl");
const FRAME_LUMA_PREFIX: &str = "__decoded_y:";

pub struct RenderFrameOptions<'a, 'surface> {
    pub frame: &'a FrameDescriptor,
    pub surface: &'a wgpu::Surface<'surface>,
}

/// Configuration for a single scope readback pass.
///
/// Downsamples an arbitrary scene texture to a fixed `width × height` RGBA
/// buffer via linear-sampler blit, then copies the downsampled pixels into
/// a caller-owned readback buffer over the transfer queue. The caller owns
/// the buffer's lifetime: allocate once per scope subscription, deallocate
/// when the Adjustment panel unmounts.
///
/// # Format
///
/// The buffer receives pixels in `GpuContext::texture_format()` order —
/// either `Rgba8Unorm` (WebGL) or `Bgra8Unorm` (WebGPU on most platforms).
/// either `Rgba8Unorm` (WebGL) or `Bgra8Unorm` (WebGPU on most platforms).
/// Consumers that need canonical RGBA must swizzle on the CPU side (see
/// `rust/wasm/src/compositor.rs`'s `renderIndependentFrame` for the pattern).
///
/// # Row padding
///
/// `padded_bytes_per_row` must be a multiple of
/// `wgpu::COPY_BYTES_PER_ROW_ALIGNMENT` (256 on every current backend).
/// Use [`ScopeTap::padded_bytes_per_row_for`] to compute it, and
/// [`ScopeTap::required_buffer_size`] to size the readback buffer.
pub struct ScopeTap<'a> {
    /// Downsampled scope image width in pixels.
    pub width: u32,
    /// Downsampled scope image height in pixels.
    pub height: u32,
    /// Caller-owned buffer that receives the downsampled pixels.
    ///
    /// Must be created with `wgpu::BufferUsages::MAP_READ | COPY_DST` and
    /// sized at least [`ScopeTap::required_buffer_size`] bytes.
    pub readback_buffer: &'a wgpu::Buffer,
    /// Row stride in bytes; must satisfy `COPY_BYTES_PER_ROW_ALIGNMENT`.
    pub padded_bytes_per_row: u32,
}

impl ScopeTap<'_> {
    /// Round up `width * 4` to the next multiple of
    /// `wgpu::COPY_BYTES_PER_ROW_ALIGNMENT`.
    #[must_use]
    pub const fn padded_bytes_per_row_for(width: u32) -> u32 {
        let unpadded = width * 4;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        unpadded.div_ceil(align) * align
    }

    /// Compute the required readback buffer size in bytes for a
    /// `width × height` scope.
    #[must_use]
    pub const fn required_buffer_size(width: u32, height: u32) -> u64 {
        Self::padded_bytes_per_row_for(width) as u64 * height as u64
    }
}
struct OutputTapTexture {
    texture: wgpu::Texture,
    width: u32,
    height: u32,
    /// Normalized provider namespace that published this tap. `""` and
    /// `"default"` share the `"default"` owner so the legacy raw ids reset
    /// with `reset_program_resources("default" | "")`.
    owner: String,
}

/// Normalize a namespace exactly like `ProgramResources` does: the empty
/// namespace and the literal `"default"` are the same scope.
fn tap_owner(namespace: &str) -> &str {
    if namespace.is_empty() || namespace == "default" {
        "default"
    } else {
        namespace
    }
}

struct HelmetGpuResources {
    pipeline: wgpu::RenderPipeline,
    vertex_buffer: wgpu::Buffer,
    index_buffer: wgpu::Buffer,
    index_count: u32,
}

pub struct Compositor {
    textures: TextureStore,
    texture_pool: TexturePool,
    output_pool: TexturePool,
    output_taps: HashMap<String, OutputTapTexture>,
    /// Bound to `group(2)` when a legacy `withAux` shader runs without a
    /// rear texture, matching the effects pipeline's 1×1 fallback.
    fallback_aux: wgpu::Texture,
    program: ProgramResources,
    effects: EffectPipeline,
    transitions: TransitionPipeline,
    masks: MaskFeatherPipeline,
    fullscreen_shader: wgpu::ShaderModule,
    layer_pipeline: wgpu::RenderPipeline,
    layer_uniform_layout: wgpu::BindGroupLayout,
    layer_uniforms: DrawUniforms,
    blend_pipeline: OnceLock<wgpu::RenderPipeline>,
    blend_uniform_layout: wgpu::BindGroupLayout,
    blend_uniforms: DrawUniforms,
    mask_pipeline: OnceLock<wgpu::RenderPipeline>,
    mask_uniform_layout: wgpu::BindGroupLayout,
    mask_uniforms: DrawUniforms,
    mask_union_pipeline: OnceLock<wgpu::RenderPipeline>,
    alpha_blend_pipeline: wgpu::RenderPipeline,
    blit_pipeline: wgpu::RenderPipeline,
    opaque_sdr_blit_pipeline: OnceLock<wgpu::RenderPipeline>,
    globe_pipeline: OnceLock<wgpu::RenderPipeline>,
    globe_sdr_pipeline: OnceLock<wgpu::RenderPipeline>,
    globe_uniform_layout: wgpu::BindGroupLayout,
    globe_uniforms: DrawUniforms,
    globe_erp_cache: HashMap<GlobeErpCacheKey, wgpu::Texture>,
    inspector_erp: Option<(String, GlobeErpCacheKey, wgpu::Texture)>,
    motion_pipeline: OnceLock<wgpu::RenderPipeline>,
    motion_overlay_pipeline: OnceLock<wgpu::RenderPipeline>,
    motion_uniform_layout: wgpu::BindGroupLayout,
    motion_uniforms: Vec<MotionUniformSlot>,
    motion_uniform_cursor: usize,
    helmet_resources: OnceLock<HelmetGpuResources>,
    helmet_uniform_layout: wgpu::BindGroupLayout,
    helmet_uniforms: Vec<MotionUniformSlot>,
    helmet_uniform_cursor: usize,
    helmet_depth: Option<(u32, wgpu::Texture)>,
    last_surface_config: Option<(u32, u32, wgpu::TextureFormat)>,
}

#[derive(Debug, Error)]
pub enum CompositorError {
    #[error("Texture '{texture_id}' is not available")]
    MissingTexture { texture_id: String },
    #[error("Failed to apply effects: {0}")]
    Effects(#[from] effects::EffectsError),
    #[error("Failed to apply transition: {0}")]
    Transition(#[from] transitions::TransitionError),
    #[error("Failed to present frame: {0}")]
    Gpu(#[from] gpu::GpuError),
    #[error("Plugin shader registration failed: {0}")]
    PluginShader(String),
    #[error("Program resource error: {0}")]
    ProgramResource(String),
    #[error("Nested globe source cannot contain another globe")]
    NestedGlobeNotAllowed,
    #[error("Embedded helmet mesh is unavailable")]
    EmbeddedHelmetMeshUnavailable,
    #[error(
        "Invalid motion gauge: expected finite nonzero WXYZ quaternions, positive zoom, RGBA colors in 0..1, sphere/cube/helmet hub, and a finite nonzero optional world direction"
    )]
    InvalidMotionGauge,
}

#[derive(Debug, Error)]
pub enum PresentEncodeError {
    #[error("Frame preparation failed: {0}")]
    Prepare(#[source] CompositorError),
    #[error(transparent)]
    Render(#[from] CompositorError),
}

/// Stable transport semantics shared by native and WASM hosts. Absence is not
/// evidence of a pending publication, so this contract never authorizes retry.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureSnapshotEntry {
    pub texture_id: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderErrorDiagnostic {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub texture_id: Option<String>,
}

impl CompositorError {
    pub fn diagnostic(&self) -> RenderErrorDiagnostic {
        let code = match self {
            Self::MissingTexture { .. } => "missing-texture",
            Self::Effects(_) => "effects-failed",
            Self::Transition(_) => "transition-failed",
            Self::Gpu(_) => "gpu-failed",
            Self::PluginShader(_) => "plugin-shader-failed",
            Self::ProgramResource(_) => "program-resource-failed",
            Self::NestedGlobeNotAllowed => "nested-globe-not-allowed",
            Self::EmbeddedHelmetMeshUnavailable => "embedded-helmet-mesh-unavailable",
            Self::InvalidMotionGauge => "invalid-motion-gauge",
        };
        RenderErrorDiagnostic {
            code,
            message: self.to_string(),
            retryable: false,
            texture_id: match self {
                Self::MissingTexture { texture_id } => Some(texture_id.clone()),
                _ => None,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GlobeErpCacheKey {
    source_key: String,
    texture_id: String,
    width: u32,
    height: u32,
}

impl GlobeErpCacheKey {
    fn new(globe: &GlobeDescriptor) -> Self {
        let (width, height) = if globe.inspector.is_some() {
            (384, 192)
        } else {
            (512, 256)
        };
        Self {
            source_key: globe.source_key.clone(),
            texture_id: globe.source.texture_id.clone(),
            width,
            height,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct GlobeUniformBuffer {
    observer_quaternion: [f32; 4],
    view_rotation_col0: [f32; 4],
    view_rotation_col1: [f32; 4],
    view_rotation_col2: [f32; 4],
    camera_params: [f32; 4],
    resolution: [f32; 4],
    inspector_params: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct MotionUniformBuffer {
    rotation: [f32; 4],
    config: [f32; 4],
    show_axes: [f32; 4],
    axis_colors: [[f32; 4]; 3],
    output_direction: [f32; 4],
}

struct MotionUniformSlot {
    buffer: wgpu::Buffer,
    bind_group: wgpu::BindGroup,
}

/// A distinct slot per encoded draw; reuse only after the frame is submitted.
/// Queue writes to one shared buffer would overwrite earlier draws' parameters.
#[derive(Default)]
struct DrawUniforms {
    slots: Vec<MotionUniformSlot>,
    cursor: usize,
}

impl DrawUniforms {
    fn write(
        &mut self,
        context: &GpuContext,
        layout: &wgpu::BindGroupLayout,
        label: &'static str,
        value: &impl Pod,
    ) -> &wgpu::BindGroup {
        if self.cursor == self.slots.len() {
            let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: std::mem::size_of_val(value) as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let bind_group = context
                .device()
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some(label),
                    layout,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: buffer.as_entire_binding(),
                    }],
                });
            self.slots.push(MotionUniformSlot { buffer, bind_group });
        }
        let slot = &self.slots[self.cursor];
        self.cursor += 1;
        context
            .queue()
            .write_buffer(&slot.buffer, 0, bytemuck::bytes_of(value));
        &slot.bind_group
    }
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct MeshVertex {
    position: [f32; 3],
    normal: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct HelmetUniformBuffer {
    rotation: [f32; 4],
    config: [f32; 4],
    color: [f32; 4],
}

const HELMET_MESH_BYTES: &[u8] = include_bytes!("../assets/flight_helmet.mesh");

fn read_mesh_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    Some(u32::from_le_bytes(bytes.get(offset..end)?.try_into().ok()?))
}

fn read_mesh_f32(bytes: &[u8], offset: usize) -> Option<f32> {
    Some(f32::from_bits(read_mesh_u32(bytes, offset)?))
}

fn parse_helmet_mesh() -> Option<(Vec<MeshVertex>, Vec<u32>)> {
    if HELMET_MESH_BYTES.get(..8)? != b"RCMESH1\0" {
        return None;
    }
    let vertex_count = usize::try_from(read_mesh_u32(HELMET_MESH_BYTES, 8)?).ok()?;
    let index_count = usize::try_from(read_mesh_u32(HELMET_MESH_BYTES, 12)?).ok()?;
    let vertex_bytes = vertex_count.checked_mul(std::mem::size_of::<MeshVertex>())?;
    let index_offset = 16usize.checked_add(vertex_bytes)?;
    let total_bytes = index_offset.checked_add(index_count.checked_mul(4)?)?;
    if total_bytes > HELMET_MESH_BYTES.len() {
        return None;
    }
    let mut vertices = Vec::with_capacity(vertex_count);
    for index in 0..vertex_count {
        let offset = 16usize.checked_add(index.checked_mul(24)?)?;
        vertices.push(MeshVertex {
            position: [
                read_mesh_f32(HELMET_MESH_BYTES, offset)?,
                read_mesh_f32(HELMET_MESH_BYTES, offset + 4)?,
                read_mesh_f32(HELMET_MESH_BYTES, offset + 8)?,
            ],
            normal: [
                read_mesh_f32(HELMET_MESH_BYTES, offset + 12)?,
                read_mesh_f32(HELMET_MESH_BYTES, offset + 16)?,
                read_mesh_f32(HELMET_MESH_BYTES, offset + 20)?,
            ],
        });
    }
    let mut indices = Vec::with_capacity(index_count);
    for index in 0..index_count {
        indices.push(read_mesh_u32(HELMET_MESH_BYTES, index_offset + index * 4)?);
    }
    Some((vertices, indices))
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct LayerUniformBuffer {
    resolution: [f32; 2],
    center: [f32; 2],
    size: [f32; 2],
    rotation_radians: f32,
    opacity: f32,
    flip_x: f32,
    flip_y: f32,
    force_opaque: f32,
    _padding: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct BlendUniformBuffer {
    blend_mode: u32,
    _padding: [u32; 3],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct MaskUniformBuffer {
    inverted: f32,
    _padding: [f32; 3],
}

impl Compositor {
    pub fn new(context: &GpuContext) -> Self {
        Self::build(context)
    }

    fn build(context: &GpuContext) -> Self {
        let device = context.device();
        let fullscreen_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compositor-fullscreen-shader"),
            source: wgpu::ShaderSource::Wgsl(FULLSCREEN_SHADER_SOURCE.into()),
        });
        let layer_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compositor-layer-shader"),
            source: wgpu::ShaderSource::Wgsl(LAYER_SHADER_SOURCE.into()),
        });
        let blit_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compositor-blit-shader"),
            source: wgpu::ShaderSource::Wgsl(BLIT_SHADER_SOURCE.into()),
        });
        let layer_uniform_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("compositor-layer-uniform-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });
        let blend_uniform_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("compositor-blend-uniform-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });
        let mask_uniform_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("compositor-mask-uniform-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });

        let layer_pipeline_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("compositor-layer-pipeline-layout"),
                bind_group_layouts: &[
                    Some(context.texture_sampler_bind_group_layout()),
                    Some(&layer_uniform_bind_group_layout),
                ],
                immediate_size: 0,
            });

        let layer_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("compositor-layer-pipeline"),
            layout: Some(&layer_pipeline_layout),
            vertex: wgpu::VertexState {
                module: &fullscreen_shader,
                entry_point: Some("vertex_main"),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[wgpu::VertexAttribute {
                        format: wgpu::VertexFormat::Float32x2,
                        offset: 0,
                        shader_location: 0,
                    }],
                }],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &layer_shader,
                entry_point: Some("fragment_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba16Float,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });

        let alpha_blend_pipeline_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("compositor-alpha-blend-pipeline-layout"),
                bind_group_layouts: &[Some(context.texture_sampler_bind_group_layout())],
                immediate_size: 0,
            });
        let [blit_pipeline, alpha_blend_pipeline] = [None, Some(wgpu::BlendState::ALPHA_BLENDING)]
            .map(|blend| {
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("compositor-blit-pipeline"),
                    layout: Some(&alpha_blend_pipeline_layout),
                    vertex: wgpu::VertexState {
                        module: &fullscreen_shader,
                        entry_point: Some("vertex_main"),
                        buffers: &[wgpu::VertexBufferLayout {
                            array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                            step_mode: wgpu::VertexStepMode::Vertex,
                            attributes: &[wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32x2,
                                offset: 0,
                                shader_location: 0,
                            }],
                        }],
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: &blit_shader,
                        entry_point: Some("fragment_main"),
                        targets: &[Some(wgpu::ColorTargetState {
                            format: wgpu::TextureFormat::Rgba16Float,
                            blend,
                            write_mask: wgpu::ColorWrites::ALL,
                        })],
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                    }),
                    primitive: wgpu::PrimitiveState::default(),
                    depth_stencil: None,
                    multisample: wgpu::MultisampleState::default(),
                    multiview_mask: None,
                    cache: None,
                })
            });

        let globe_uniform_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("compositor-globe-uniform-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });
        let motion_uniform_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("compositor-motion-uniform-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });
        let helmet_uniform_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("compositor-helmet-uniform-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });

        let mut effects = EffectPipeline::new(context);
        effects.register_deferred_shader("globe-sphere", GLOBE_SHADER_SOURCE);
        let fallback_aux = context.create_render_texture(1, 1, "compositor-fallback-aux");

        Self {
            textures: TextureStore::default(),
            texture_pool: TexturePool::intermediate(),
            output_pool: TexturePool::default(),
            output_taps: HashMap::new(),
            fallback_aux,
            program: ProgramResources::default(),
            effects,
            transitions: TransitionPipeline::new(context),
            masks: MaskFeatherPipeline::new(context),
            fullscreen_shader,
            layer_pipeline,
            layer_uniform_layout: layer_uniform_bind_group_layout,
            layer_uniforms: DrawUniforms::default(),
            blend_pipeline: OnceLock::new(),
            blend_uniform_layout: blend_uniform_bind_group_layout,
            blend_uniforms: DrawUniforms::default(),
            mask_pipeline: OnceLock::new(),
            mask_uniform_layout: mask_uniform_bind_group_layout,
            mask_uniforms: DrawUniforms::default(),
            mask_union_pipeline: OnceLock::new(),
            alpha_blend_pipeline,
            globe_pipeline: OnceLock::new(),
            globe_sdr_pipeline: OnceLock::new(),
            blit_pipeline,
            opaque_sdr_blit_pipeline: OnceLock::new(),
            globe_uniform_layout,
            globe_uniforms: DrawUniforms::default(),
            globe_erp_cache: HashMap::new(),
            inspector_erp: None,
            motion_pipeline: OnceLock::new(),
            motion_overlay_pipeline: OnceLock::new(),
            motion_uniform_layout,
            motion_uniforms: Vec::new(),
            motion_uniform_cursor: 0,
            helmet_resources: OnceLock::new(),
            helmet_uniform_layout,
            helmet_uniforms: Vec::new(),
            helmet_uniform_cursor: 0,
            helmet_depth: None,
            last_surface_config: None,
        }
    }

    fn get_or_init_blend_pipeline<'a>(
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        context: &GpuContext,
        fullscreen_shader: &wgpu::ShaderModule,
        blend_uniform_layout: &wgpu::BindGroupLayout,
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            let device = context.device();
            let blend_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("compositor-blend-shader"),
                source: wgpu::ShaderSource::Wgsl(BLEND_SHADER_SOURCE.into()),
            });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("compositor-blend-pipeline-layout"),
                bind_group_layouts: &[
                    Some(context.texture_sampler_bind_group_layout()),
                    Some(context.texture_sampler_bind_group_layout()),
                    Some(blend_uniform_layout),
                ],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("compositor-blend-pipeline"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: fullscreen_shader,
                    entry_point: Some("vertex_main"),
                    buffers: &[wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &[wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        }],
                    }],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &blend_shader,
                    entry_point: Some("fragment_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba16Float,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        })
    }

    fn get_or_init_mask_pipeline<'a>(
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        context: &GpuContext,
        fullscreen_shader: &wgpu::ShaderModule,
        mask_uniform_layout: &wgpu::BindGroupLayout,
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            let device = context.device();
            let mask_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("compositor-mask-shader"),
                source: wgpu::ShaderSource::Wgsl(MASK_SHADER_SOURCE.into()),
            });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("compositor-mask-pipeline-layout"),
                bind_group_layouts: &[
                    Some(context.texture_sampler_bind_group_layout()),
                    Some(context.texture_sampler_bind_group_layout()),
                    Some(mask_uniform_layout),
                ],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("compositor-mask-pipeline"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: fullscreen_shader,
                    entry_point: Some("vertex_main"),
                    buffers: &[wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &[wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        }],
                    }],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &mask_shader,
                    entry_point: Some("fragment_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba16Float,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        })
    }

    fn get_or_init_mask_union_pipeline<'a>(
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        context: &GpuContext,
        fullscreen_shader: &wgpu::ShaderModule,
        mask_uniform_layout: &wgpu::BindGroupLayout,
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            let device = context.device();
            let mask_union_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("compositor-mask-union-shader"),
                source: wgpu::ShaderSource::Wgsl(MASK_UNION_SHADER_SOURCE.into()),
            });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("compositor-mask-union-pipeline-layout"),
                bind_group_layouts: &[
                    Some(context.texture_sampler_bind_group_layout()),
                    Some(mask_uniform_layout),
                ],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("compositor-mask-union-pipeline"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: fullscreen_shader,
                    entry_point: Some("vertex_main"),
                    buffers: &[wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &[wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        }],
                    }],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &mask_union_shader,
                    entry_point: Some("fragment_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba16Float,
                        blend: Some(wgpu::BlendState {
                            color: wgpu::BlendComponent {
                                src_factor: wgpu::BlendFactor::One,
                                dst_factor: wgpu::BlendFactor::One,
                                operation: wgpu::BlendOperation::Max,
                            },
                            alpha: wgpu::BlendComponent {
                                src_factor: wgpu::BlendFactor::One,
                                dst_factor: wgpu::BlendFactor::One,
                                operation: wgpu::BlendOperation::Max,
                            },
                        }),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        })
    }

    fn build_globe_pipeline(
        context: &GpuContext,
        fullscreen_shader: &wgpu::ShaderModule,
        globe_uniform_layout: &wgpu::BindGroupLayout,
        label: &'static str,
        format: wgpu::TextureFormat,
        blend: Option<wgpu::BlendState>,
    ) -> wgpu::RenderPipeline {
        let device = context.device();
        let globe_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compositor-globe-shader"),
            source: wgpu::ShaderSource::Wgsl(GLOBE_SHADER_SOURCE.into()),
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("compositor-globe-pipeline-layout"),
            bind_group_layouts: &[
                Some(context.texture_sampler_bind_group_layout()),
                Some(globe_uniform_layout),
            ],
            immediate_size: 0,
        });
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: fullscreen_shader,
                entry_point: Some("vertex_main"),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[wgpu::VertexAttribute {
                        format: wgpu::VertexFormat::Float32x2,
                        offset: 0,
                        shader_location: 0,
                    }],
                }],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &globe_shader,
                entry_point: Some("fragment_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        })
    }

    fn get_or_init_globe_pipeline<'a>(
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        context: &GpuContext,
        fullscreen_shader: &wgpu::ShaderModule,
        globe_uniform_layout: &wgpu::BindGroupLayout,
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            Self::build_globe_pipeline(
                context,
                fullscreen_shader,
                globe_uniform_layout,
                "compositor-globe-pipeline",
                wgpu::TextureFormat::Rgba16Float,
                None,
            )
        })
    }

    fn get_or_init_globe_sdr_pipeline<'a>(
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        context: &GpuContext,
        fullscreen_shader: &wgpu::ShaderModule,
        globe_uniform_layout: &wgpu::BindGroupLayout,
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            Self::build_globe_pipeline(
                context,
                fullscreen_shader,
                globe_uniform_layout,
                "compositor-globe-sdr-pipeline",
                context.texture_format(),
                Some(wgpu::BlendState::ALPHA_BLENDING),
            )
        })
    }

    fn build_motion_pipeline(
        &self,
        context: &GpuContext,
        label: &'static str,
        blend: Option<wgpu::BlendState>,
    ) -> wgpu::RenderPipeline {
        let device = context.device();
        let motion_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compositor-motion-shader"),
            source: wgpu::ShaderSource::Wgsl(MOTION_SHADER_SOURCE.into()),
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("compositor-motion-pipeline-layout"),
            bind_group_layouts: &[Some(&self.motion_uniform_layout)],
            immediate_size: 0,
        });
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &self.fullscreen_shader,
                entry_point: Some("vertex_main"),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &[wgpu::VertexAttribute {
                        format: wgpu::VertexFormat::Float32x2,
                        offset: 0,
                        shader_location: 0,
                    }],
                }],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &motion_shader,
                entry_point: Some("fragment_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba16Float,
                    blend,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        })
    }

    fn motion_pipeline(&self, context: &GpuContext) -> &wgpu::RenderPipeline {
        self.motion_pipeline
            .get_or_init(|| self.build_motion_pipeline(context, "compositor-motion-pipeline", None))
    }

    fn motion_overlay_pipeline(&self, context: &GpuContext) -> &wgpu::RenderPipeline {
        self.motion_overlay_pipeline.get_or_init(|| {
            self.build_motion_pipeline(
                context,
                "compositor-motion-overlay-pipeline",
                Some(wgpu::BlendState::ALPHA_BLENDING),
            )
        })
    }

    fn helmet_resources(&self, context: &GpuContext) -> &HelmetGpuResources {
        self.helmet_resources.get_or_init(|| {
            let device = context.device();
            let helmet_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("compositor-helmet-shader"),
                source: wgpu::ShaderSource::Wgsl(HELMET_SHADER_SOURCE.into()),
            });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("compositor-helmet-pipeline-layout"),
                bind_group_layouts: &[Some(&self.helmet_uniform_layout)],
                immediate_size: 0,
            });
            let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("compositor-helmet-pipeline"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: &helmet_shader,
                    entry_point: Some("vertex_main"),
                    buffers: &[wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<MeshVertex>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &[
                            wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32x3,
                                offset: 0,
                                shader_location: 0,
                            },
                            wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32x3,
                                offset: 12,
                                shader_location: 1,
                            },
                        ],
                    }],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &helmet_shader,
                    entry_point: Some("fragment_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba16Float,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState {
                    cull_mode: None,
                    ..Default::default()
                },
                depth_stencil: Some(wgpu::DepthStencilState {
                    format: wgpu::TextureFormat::Depth24Plus,
                    depth_write_enabled: Some(true),
                    depth_compare: Some(wgpu::CompareFunction::LessEqual),
                    stencil: wgpu::StencilState::default(),
                    bias: wgpu::DepthBiasState::default(),
                }),
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            });
            let (helmet_vertices, helmet_indices) = match parse_helmet_mesh() {
                Some(mesh) => mesh,
                None => (
                    vec![MeshVertex {
                        position: [0.0; 3],
                        normal: [0.0; 3],
                    }],
                    Vec::new(),
                ),
            };
            let vertex_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("compositor-helmet-vertex-buffer"),
                contents: bytemuck::cast_slice(&helmet_vertices),
                usage: wgpu::BufferUsages::VERTEX,
            });
            let index_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("compositor-helmet-index-buffer"),
                contents: bytemuck::cast_slice(&helmet_indices),
                usage: wgpu::BufferUsages::INDEX,
            });
            let index_count = u32::try_from(helmet_indices.len()).unwrap_or(0);
            HelmetGpuResources {
                pipeline,
                vertex_buffer,
                index_buffer,
                index_count,
            }
        })
    }

    /// Whether a registered program survives for `id`. A rejected registration
    /// leaves nothing behind, so passes that reference it fail instead of
    /// encoding an invalid pipeline.
    pub fn has_plugin_shader_program(&self, id: &str) -> bool {
        self.effects.has_shader_program(id)
    }

    /// Register a shader through the single shared registry. Direct keeps
    /// passing `withAux`/`requiresStorage`; providers that need compute or
    /// extra bindings send explicit declarations.
    pub fn register_plugin_shader_program(
        &mut self,
        context: &GpuContext,
        signature: &ShaderSignature,
    ) -> Result<(), CompositorError> {
        let outcome = Self::capture_gpu_errors(context, || {
            self.effects.register_shader_program(context, signature)
        });
        match outcome {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => {
                // The registry inserts before the error surfaces from the
                // device error scope, and an invalid pipeline stays invalid:
                // a later pass that binds it reaches `set_pipeline` and the
                // device error handler aborts the process. Drop it.
                self.effects.release_shader_program(&signature.id);
                Err(error.into())
            }
            Err(error) => {
                self.effects.release_shader_program(&signature.id);
                Err(error)
            }
        }
    }

    /// Release every named program resource and output tap in a namespace
    /// ("" clears all). Taps carry their publishing namespace, so resetting a
    /// provider cannot free another provider's tap.
    pub fn reset_program_resources(&mut self, namespace: &str) {
        self.program.reset(namespace);
        if self
            .inspector_erp
            .as_ref()
            .is_some_and(|(scope, _, _)| namespace.is_empty() || scope == namespace)
        {
            self.inspector_erp = None;
        }
        if namespace.is_empty() {
            self.output_taps.clear();
        } else {
            let owner = tap_owner(namespace);
            self.output_taps.retain(|_, tap| tap.owner != owner);
        }
    }

    pub fn program_frame_index(&self) -> u64 {
        self.program.frame_index()
    }

    /// Drop every session-scoped GPU resource while keeping the device,
    /// pipelines, layouts, uniform buffers and registered shader programs.
    /// Callers must have drained in-flight submissions first; the next session
    /// rebuilds textures and provider resources into the same runtime.
    pub fn release_session_resources(&mut self) {
        self.textures.clear();
        self.texture_pool.clear();
        self.output_pool.clear();
        self.output_taps.clear();
        self.globe_erp_cache.clear();
        self.inspector_erp = None;
        self.helmet_depth = None;
        self.motion_uniform_cursor = 0;
        self.helmet_uniform_cursor = 0;
        self.layer_uniforms.cursor = 0;
        self.mask_uniforms.cursor = 0;
        self.blend_uniforms.cursor = 0;
        self.globe_uniforms.cursor = 0;
        self.program.release_session_resources();
        self.effects.release_session_resources();
        self.last_surface_config = None;
    }

    /// Release transient intermediate/output pool textures and effect ping-pong
    /// buffers while retaining uploaded media textures, program resources,
    /// pipelines and LUT assets. Used at export completion/cancellation so
    /// high-resolution export scratch textures return to the GPU allocator
    /// immediately before preview resumes.
    pub fn trim_transient_pools(&mut self) {
        self.texture_pool.clear();
        self.output_pool.clear();
        self.effects.trim_transient_buffers();
    }

    /// `(named textures, named buffers)` currently retained for providers.
    pub fn program_resource_counts(&self) -> (usize, usize) {
        self.program.resource_counts()
    }

    /// Borrow a declared program buffer in the specified namespace.
    #[cfg(target_os = "windows")]
    pub fn program_d3d12_buffer(
        &self,
        namespace: &str,
        id: &str,
    ) -> Option<(&wgpu::Buffer, *mut std::ffi::c_void)> {
        self.program.d3d12_buffer(namespace, id)
    }

    pub fn recycle_readback(&mut self, pending: crate::PendingReadback) {
        self.program
            .recycle_staging(pending.buffer, pending.alloc_size);
    }

    fn encode_program_passes_into_encoder(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        submission: &crate::ProgramPassSubmission,
        mut readbacks: Option<&mut Vec<crate::PendingReadback>>,
    ) -> Result<(), CompositorError> {
        let source = self
            .resolve_named_texture(&submission.source_texture_id)
            .ok_or_else(|| CompositorError::MissingTexture {
                texture_id: submission.source_texture_id.clone(),
            })?;
        if source.width() != submission.source_width || source.height() != submission.source_height
        {
            return Err(CompositorError::ProgramResource(format!(
                "prepare source '{}' dimensions {}x{} differ from declared {}x{}",
                submission.source_texture_id,
                source.width(),
                source.height(),
                submission.source_width,
                submission.source_height,
            )));
        }
        let auxiliary = submission
            .aux_texture_id
            .as_deref()
            .map(|id| {
                self.resolve_named_texture(id)
                    .ok_or_else(|| CompositorError::MissingTexture {
                        texture_id: id.to_owned(),
                    })
            })
            .transpose()?;
        let frame = FrameDescriptor {
            width: submission.source_width,
            height: submission.source_height,
            frame_index: submission.frame_index,
            time: submission.time,
            clear: crate::CanvasClearDescriptor { color: [0.0; 4] },
            items: Vec::new(),
        };
        let resolved_passes = if submission
            .passes
            .iter()
            .any(|pass| pass.frame_luma_weights.is_some())
        {
            Some(self.resolve_prepare_luma(submission)?)
        } else {
            None
        };
        self.execute_pre_transform_passes(
            context,
            encoder,
            &frame,
            &source,
            resolved_passes.as_deref().unwrap_or(&submission.passes),
            submission.source_width,
            submission.source_height,
            auxiliary.as_ref(),
            readbacks.as_deref_mut(),
        )?;
        Ok(())
    }

    /// Execute the same standard passes without presenting or replacing the
    /// main frame. Input textures stay owned by this compositor.
    pub fn submit_program_passes(
        &mut self,
        context: &GpuContext,
        submission: &crate::ProgramPassSubmission,
    ) -> Result<Vec<crate::PendingReadback>, CompositorError> {
        self.effects.begin_frame();
        let mut readbacks = Vec::new();
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("offscreen-program-passes"),
                });
        self.encode_program_passes_into_encoder(
            context,
            &mut encoder,
            submission,
            Some(&mut readbacks),
        )?;
        context.queue().submit([encoder.finish()]);
        Ok(readbacks)
    }

    /// Execute an ordered batch of readback-free offscreen program submissions
    /// inside a single `CommandEncoder` and `queue.submit`.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn run_program_passes_batch(
        &mut self,
        context: &GpuContext,
        submissions: &[crate::ProgramPassSubmission],
    ) -> Result<(), CompositorError> {
        if submissions.is_empty() {
            return Ok(());
        }
        self.effects.begin_frame();
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("offscreen-program-passes-batch"),
                });
        for submission in submissions {
            self.encode_program_passes_into_encoder(context, &mut encoder, submission, None)?;
        }
        context.queue().submit([encoder.finish()]);
        Ok(())
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn run_program_passes(
        &mut self,
        context: &GpuContext,
        submission: &crate::ProgramPassSubmission,
    ) -> Result<Vec<effects::ReadbackResult>, CompositorError> {
        let pending = self.submit_program_passes(context, submission)?;
        self.map_program_readbacks(context, pending)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn map_program_readbacks(
        &mut self,
        context: &GpuContext,
        pending: Vec<crate::PendingReadback>,
    ) -> Result<Vec<effects::ReadbackResult>, CompositorError> {
        if pending.is_empty() {
            return Ok(Vec::new());
        }
        // Register every mapping before polling: all copies were encoded in
        // the same submission, so a separate device wait per plane adds no
        // ordering guarantee and stalls the native command thread repeatedly.
        let mut receivers = Vec::with_capacity(pending.len());
        for job in &pending {
            let slice = job.buffer.slice(..);
            let (sender, receiver) = std::sync::mpsc::channel();
            slice.map_async(wgpu::MapMode::Read, move |result| {
                let _ = sender.send(result);
            });
            receivers.push(receiver);
        }
        context
            .device()
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|error| {
                CompositorError::ProgramResource(format!("readback poll failed: {error}"))
            })?;
        let mut results = Vec::with_capacity(pending.len());
        for (pending, receiver) in pending.into_iter().zip(receivers) {
            receiver
                .recv()
                .map_err(|error| {
                    CompositorError::ProgramResource(format!("readback completion failed: {error}"))
                })?
                .map_err(|error| {
                    CompositorError::ProgramResource(format!("readback map failed: {error}"))
                })?;
            let slice = pending.buffer.slice(..);
            let mapped = slice.get_mapped_range();
            results.push(pending.compact(&mapped));
            drop(mapped);
            pending.buffer.unmap();
            self.program
                .recycle_staging(pending.buffer, pending.alloc_size);
        }
        Ok(results)
    }

    pub fn upsert_texture(&mut self, id: String, texture: wgpu::Texture, width: u32, height: u32) {
        // The named store now owns this texture. A texture that came from the
        // transient pool (a nested scene render) must leave the pool here, or
        // the next frame's recycle would reuse it as an intermediate and clear
        // pixels that frame descriptors still reference.
        self.texture_pool.take(&texture);
        self.textures.upsert(id, texture, width, height);
    }

    pub fn set_native_frame_luma(&mut self, id: &str, luma: wgpu::Texture) {
        self.textures.set_luma(id, luma);
    }

    pub fn reusable_frame_luma(
        &self,
        id: &str,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
    ) -> Option<wgpu::Texture> {
        let plane = self.textures.get(id)?.luma()?;
        (plane.width() == width && plane.height() == height && plane.format() == format)
            .then(|| plane.clone())
    }

    fn resolve_prepare_luma(
        &self,
        submission: &crate::ProgramPassSubmission,
    ) -> Result<Vec<EffectPass>, CompositorError> {
        let mut passes = submission.passes.clone();
        for pass in &mut passes {
            let Some(offsets) = pass.frame_luma_weights else {
                continue;
            };
            let aux_id = if self.resolve_pass_aux(pass.namespace(), pass).is_some() {
                pass.aux_texture_id.as_deref()
            } else {
                submission.aux_texture_id.as_deref()
            };
            for binding in &mut pass.textures {
                let (id, offset) = match binding.texture.kind {
                    ResourceRefKind::FrameSource => {
                        (Some(submission.source_texture_id.as_str()), offsets[0])
                    }
                    ResourceRefKind::FrameAux => (aux_id, offsets[1]),
                    _ => continue,
                };
                let Some(id) = id.filter(|id| {
                    self.textures
                        .get(id)
                        .and_then(|entry| entry.luma())
                        .is_some()
                }) else {
                    continue;
                };
                let weights_slot = pass
                    .packed_params
                    .as_mut()
                    .and_then(|params| params.get_mut(offset..offset.saturating_add(3)))
                    .ok_or_else(|| {
                        CompositorError::ProgramResource(format!(
                            "'{}' has no analysis luma coefficient slots",
                            pass.shader
                        ))
                    })?;
                binding.texture = ResourceRef::named(format!("{FRAME_LUMA_PREFIX}{id}"));
                weights_slot.copy_from_slice(&[1.0, 0.0, 0.0]);
            }
        }
        Ok(passes)
    }
    pub fn register_lut3d_asset(
        &mut self,
        context: &GpuContext,
        id: &str,
        bytes: &[u8],
    ) -> Result<(), CompositorError> {
        self.effects.register_lut3d_asset(context, id, bytes)?;
        Ok(())
    }

    /// Remove a render output from the transient texture pool because the
    /// caller retains it beyond the frame (retained preview frame leases).
    ///
    /// Returns `false` for a texture the pool does not track — including a
    /// frame already isolated at the encode boundary (a `SceneEffect`-final
    /// snapshot). Such an output is already caller-safe and needs no claim.
    pub fn take_texture_ownership(&mut self, texture: &wgpu::Texture) -> bool {
        self.texture_pool.take(texture)
    }

    /// Return an existing texture if it matches the requested dimensions,
    /// allowing the caller to overwrite its contents instead of allocating
    /// a new GPU texture (avoids deferred-destroy memory pressure).
    pub fn reuse_texture(&self, id: &str, width: u32, height: u32) -> Option<&wgpu::Texture> {
        self.textures.reuse(id, width, height)
    }

    pub fn reusable_texture(&self, id: &str, width: u32, height: u32) -> Option<wgpu::Texture> {
        self.textures.reuse(id, width, height).cloned()
    }

    /// Return bounded, pixel-free metadata for explicitly requested diagnostics.
    pub fn texture_snapshot(&self, limit: usize) -> Vec<TextureSnapshotEntry> {
        let mut entries = self.textures.snapshot(limit.min(256));
        entries.extend(
            self.output_taps
                .iter()
                .take(limit.saturating_sub(entries.len()))
                .map(|(texture_id, tap)| TextureSnapshotEntry {
                    texture_id: texture_id.clone(),
                    width: tap.width,
                    height: tap.height,
                }),
        );
        entries.sort_by(|left, right| left.texture_id.cmp(&right.texture_id));
        entries.truncate(limit.min(256));
        entries
    }

    pub fn release_texture(&mut self, id: &str) {
        self.textures.remove(id);
        self.effects.release_lut3d_asset(id);
    }

    pub fn promote_texture(&mut self, prepared_id: &str, render_id: String) -> bool {
        self.textures.promote(prepared_id, render_id)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn capture_gpu_errors<T>(
        context: &GpuContext,
        operation: impl FnOnce() -> T,
    ) -> Result<T, CompositorError> {
        let device = context.device();
        let out_of_memory = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
        let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let value = operation();
        let validation = validation.pop();
        let internal = internal.pop();
        let out_of_memory = out_of_memory.pop();

        device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|error| CompositorError::PluginShader(error.to_string()))?;
        if let Some(error) = [
            pollster::block_on(validation),
            pollster::block_on(internal),
            pollster::block_on(out_of_memory),
        ]
        .into_iter()
        .flatten()
        .next()
        {
            return Err(CompositorError::PluginShader(error.to_string()));
        }
        Ok(value)
    }

    #[cfg(target_arch = "wasm32")]
    fn capture_gpu_errors<T>(
        _context: &GpuContext,
        operation: impl FnOnce() -> T,
    ) -> Result<T, CompositorError> {
        Ok(operation())
    }

    /// Encodes all frame items into a texture without submitting the command buffer.
    /// Callers that append readback commands can submit both buffers together.
    pub fn encode_frame_to_texture(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
    ) -> Result<(wgpu::Texture, wgpu::CommandBuffer), CompositorError> {
        self.encode_frame_with_target(context, frame, None, false, false)
    }

    /// Encode an auxiliary/independent scene without evicting non-persistent
    /// [`ProgramResources`] owned by the active main timeline composition.
    pub fn encode_independent_frame_to_texture(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
    ) -> Result<(wgpu::Texture, wgpu::CommandBuffer), CompositorError> {
        self.encode_frame_with_target(context, frame, None, true, false)
    }

    /// Render directly into a compatible same-device output target. This
    /// replaces the pooled SDR destination; it does not copy a composed frame.
    /// A larger target retains the original frame viewport at the top left
    /// and clears the remaining allocation, without stretching the frame.
    pub fn encode_frame_into_texture(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
        target: &wgpu::Texture,
    ) -> Result<wgpu::CommandBuffer, CompositorError> {
        self.validate_output_target(context, frame, target)?;
        let (_, commands) =
            self.encode_frame_with_target(context, frame, Some(target), false, false)?;
        Ok(commands)
    }

    /// Render directly into a compatible same-device output target and append a
    /// `TextureUses::PRESENT` resource transition onto the same command encoder,
    /// avoiding a second `CommandEncoder` per presented preview frame.
    pub fn encode_frame_into_present_texture(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
        target: &wgpu::Texture,
    ) -> Result<wgpu::CommandBuffer, CompositorError> {
        self.validate_output_target(context, frame, target)?;
        let (_, commands) =
            self.encode_frame_with_target(context, frame, Some(target), false, true)?;
        Ok(commands)
    }

    /// Encode zero or more deferred readback-free prepare submissions and the
    /// presented scene frame into a single `CommandEncoder`, preserving
    /// `EffectPipeline` uniform/storage arena isolation and `ProgramResources`
    /// frame-generation sweep semantics while distinguishing preparation
    /// failures from scene render failures.
    pub fn encode_frame_into_present_texture_with_prepare(
        &mut self,
        context: &GpuContext,
        prepare_submissions: &[crate::ProgramPassSubmission],
        frame: &FrameDescriptor,
        target: &wgpu::Texture,
    ) -> Result<wgpu::CommandBuffer, PresentEncodeError> {
        if prepare_submissions.is_empty() {
            return self
                .encode_frame_into_present_texture(context, frame, target)
                .map_err(PresentEncodeError::Render);
        }
        self.validate_output_target(context, frame, target)
            .map_err(PresentEncodeError::Render)?;
        self.texture_pool.recycle_frame();
        self.motion_uniform_cursor = 0;
        self.helmet_uniform_cursor = 0;
        self.layer_uniforms.cursor = 0;
        self.mask_uniforms.cursor = 0;
        self.blend_uniforms.cursor = 0;
        self.globe_uniforms.cursor = 0;
        self.output_pool.recycle_frame();
        self.effects.begin_frame();
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("compositor-fused-prepare-frame-encoder"),
                });
        for submission in prepare_submissions {
            self.encode_program_passes_into_encoder(context, &mut encoder, submission, None)
                .map_err(PresentEncodeError::Prepare)?;
        }
        self.program.begin_frame();
        self.clear_globe_cache();
        let result =
            self.encode_frame_body_with_encoder(context, encoder, frame, Some(target), true);
        if result.is_ok() {
            self.program.sweep();
        }
        result
            .map(|(_, commands)| commands)
            .map_err(PresentEncodeError::Render)
    }

    /// Encode an auxiliary/independent scene directly into a caller-owned SDR
    /// target without evicting main-composition non-persistent [`ProgramResources`].
    pub fn encode_independent_frame_into_texture(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
        target: &wgpu::Texture,
    ) -> Result<wgpu::CommandBuffer, CompositorError> {
        self.validate_output_target(context, frame, target)?;
        let (_, commands) =
            self.encode_frame_with_target(context, frame, Some(target), true, false)?;
        Ok(commands)
    }

    fn validate_output_target(
        &self,
        context: &GpuContext,
        frame: &FrameDescriptor,
        target: &wgpu::Texture,
    ) -> Result<(), CompositorError> {
        if frame.width == 0
            || frame.height == 0
            || target.width() < frame.width
            || target.height() < frame.height
            || target.depth_or_array_layers() != 1
            || target.sample_count() != 1
            || target.format() != context.texture_format()
            || !target
                .usage()
                .contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
        {
            return Err(CompositorError::ProgramResource(
                "incompatible compositor output target".into(),
            ));
        }
        Ok(())
    }

    fn encode_frame_with_target(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
        target: Option<&wgpu::Texture>,
        independent: bool,
        transition_target_to_present: bool,
    ) -> Result<(wgpu::Texture, wgpu::CommandBuffer), CompositorError> {
        self.texture_pool.recycle_frame();
        self.motion_uniform_cursor = 0;
        self.helmet_uniform_cursor = 0;
        self.layer_uniforms.cursor = 0;
        self.mask_uniforms.cursor = 0;
        self.blend_uniforms.cursor = 0;
        self.globe_uniforms.cursor = 0;
        self.output_pool.recycle_frame();
        self.effects.begin_frame();
        if independent {
            self.program.begin_independent_frame();
        } else {
            self.program.begin_frame();
        }
        self.clear_globe_cache();
        let result = self.encode_frame_body(context, frame, target, transition_target_to_present);
        if independent {
            self.program.sweep_independent();
        } else if result.is_ok() {
            // Everything this frame referenced has been touched; drop provider
            // resources the frame did not use (persistent ones survive).
            self.program.sweep();
        }
        result
    }

    fn direct_sdr_inspector_globe(frame: &FrameDescriptor) -> Option<&GlobeDescriptor> {
        if frame.clear.color != [0.0, 0.0, 0.0, 0.0] || frame.items.len() != 1 {
            return None;
        }
        let FrameItemDescriptor::Layer(layer) = &frame.items[0] else {
            return None;
        };
        if layer.motion.is_some()
            || layer.opacity != 1.0
            || layer.blend_mode != crate::BlendMode::Normal
            || !layer.effect_pass_groups.is_empty()
            || !layer.masks.is_empty()
            || layer.transform.rotation_degrees != 0.0
            || layer.transform.flip_x
            || layer.transform.flip_y
            || (layer.transform.width - frame.width as f32).abs() > 1e-3
            || (layer.transform.height - frame.height as f32).abs() > 1e-3
            || (layer.transform.center_x - frame.width as f32 * 0.5).abs() > 1e-3
            || (layer.transform.center_y - frame.height as f32 * 0.5).abs() > 1e-3
        {
            return None;
        }
        let globe = layer.globe.as_ref()?;
        let inspector = globe.inspector.as_ref()?;
        (inspector.dimensions() == (frame.width, frame.height)).then_some(globe)
    }

    fn direct_sdr_opaque_video_layer<'a>(
        &self,
        frame: &'a FrameDescriptor,
        output_size: (u32, u32),
    ) -> Option<&'a LayerDescriptor> {
        if frame.items.len() != 1 || output_size != (frame.width, frame.height) {
            return None;
        }
        let FrameItemDescriptor::Layer(layer) = &frame.items[0] else {
            return None;
        };
        if !layer.texture_id.starts_with("video:")
            || layer.motion.is_some()
            || layer.globe.is_some()
            || !layer.effect_pass_groups.is_empty()
            || !layer.masks.is_empty()
            || (layer.opacity - 1.0).abs() > 1e-6
            || layer.blend_mode != crate::BlendMode::Normal
            || layer.transform.rotation_degrees.abs() > 1e-6
            || layer.transform.flip_x
            || layer.transform.flip_y
            || (layer.transform.width - frame.width as f32).abs() > 1e-3
            || (layer.transform.height - frame.height as f32).abs() > 1e-3
            || (layer.transform.center_x - frame.width as f32 * 0.5).abs() > 1e-3
            || (layer.transform.center_y - frame.height as f32 * 0.5).abs() > 1e-3
        {
            return None;
        }
        if let Some(last) = layer.pre_transform_passes.last() {
            let eligible_final = last.op == PassOp::Render
                && !last.capture_only
                && last.capture_id.is_none()
                && last.target.is_none()
                && last.readback.is_none()
                && (last.is_program_pass() || self.effects.has_shader_program(&last.shader));
            if !eligible_final {
                return None;
            }
        }
        Some(layer)
    }

    fn get_or_init_opaque_sdr_blit_pipeline<'a>(
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        context: &GpuContext,
        fullscreen_shader: &wgpu::ShaderModule,
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            let device = context.device();
            let blit_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("compositor-opaque-sdr-blit-shader"),
                source: wgpu::ShaderSource::Wgsl(BLIT_SHADER_SOURCE.into()),
            });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("compositor-opaque-sdr-blit-layout"),
                bind_group_layouts: &[Some(context.texture_sampler_bind_group_layout())],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("compositor-opaque-sdr-blit-pipeline"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: fullscreen_shader,
                    entry_point: Some("vertex_main"),
                    buffers: &[wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &[wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        }],
                    }],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &blit_shader,
                    entry_point: Some("fragment_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: context.texture_format(),
                        blend: None,
                        // Preserve alpha=1.0 cleared into the target, matching
                        // `layer.wgsl` `force_opaque = 1.0` for `video:` layers.
                        write_mask: wgpu::ColorWrites::COLOR,
                    })],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        })
    }

    fn encode_direct_sdr_opaque_video_layer(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        layer: &LayerDescriptor,
        target: Option<&wgpu::Texture>,
    ) -> Result<wgpu::Texture, CompositorError> {
        let source = self
            .textures
            .get(&layer.texture_id)
            .ok_or_else(|| CompositorError::MissingTexture {
                texture_id: layer.texture_id.clone(),
            })?
            .texture()
            .clone();
        let output = match target {
            Some(target) => target.clone(),
            None => self.output_pool.acquire(
                context,
                frame.width,
                frame.height,
                "compositor-sdr-output",
            ),
        };
        if let Some((last, prefix)) = layer.pre_transform_passes.split_last() {
            let prefix_out = self.execute_pre_transform_passes(
                context,
                encoder,
                frame,
                &source,
                prefix,
                frame.width,
                frame.height,
                None,
                None,
            )?;
            let input = prefix_out.clone().unwrap_or_else(|| source.clone());
            let namespace = last.namespace().to_owned();
            for decl in &last.resources {
                self.ensure_program_resource(context, encoder, &namespace, decl)?;
            }
            let aux = self.resolve_pass_aux(&namespace, last);
            self.encode_program_render_into_target(
                context,
                encoder,
                frame,
                last,
                &namespace,
                &input,
                &source,
                aux.as_ref(),
                &output,
                output.format(),
                frame.width,
                frame.height,
                true,
            )?;
            if let Some(prev) = prefix_out {
                self.texture_pool.release(&prev);
            }
        } else {
            let pipeline = Self::get_or_init_opaque_sdr_blit_pipeline(
                &self.opaque_sdr_blit_pipeline,
                context,
                &self.fullscreen_shader,
            );
            self.blit_with_pipeline(
                context,
                encoder,
                &source,
                &output,
                pipeline,
                wgpu::LoadOp::Clear(wgpu::Color::BLACK),
            );
        }
        Ok(output)
    }

    fn encode_frame_body(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
        target: Option<&wgpu::Texture>,
        transition_target_to_present: bool,
    ) -> Result<(wgpu::Texture, wgpu::CommandBuffer), CompositorError> {
        let encoder = context
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("compositor-frame-encoder"),
            });
        self.encode_frame_body_with_encoder(
            context,
            encoder,
            frame,
            target,
            transition_target_to_present,
        )
    }

    fn encode_frame_body_with_encoder(
        &mut self,
        context: &GpuContext,
        mut encoder: wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        target: Option<&wgpu::Texture>,
        transition_target_to_present: bool,
    ) -> Result<(wgpu::Texture, wgpu::CommandBuffer), CompositorError> {
        if let Some(globe) = Self::direct_sdr_inspector_globe(frame) {
            let erp_texture = self.render_globe_source_erp(context, &mut encoder, frame, globe)?;
            let output = match target {
                Some(target) => target.clone(),
                None => self.output_pool.acquire(
                    context,
                    frame.width,
                    frame.height,
                    "compositor-sdr-output",
                ),
            };
            let output_view = output.create_view(&wgpu::TextureViewDescriptor::default());
            self.encode_globe_sphere_into_view(
                context,
                &mut encoder,
                &erp_texture,
                globe,
                &output_view,
                frame.width,
                frame.height,
                true,
            )?;
            if transition_target_to_present {
                encoder.transition_resources(
                    std::iter::empty(),
                    std::iter::once(wgpu::TextureTransition {
                        texture: &output,
                        selector: None,
                        state: wgpu::TextureUses::PRESENT,
                    }),
                );
            }
            return Ok((output, encoder.finish()));
        }
        let output_size = target.map_or((frame.width, frame.height), |texture| {
            (texture.width(), texture.height())
        });
        if let Some(layer) = self.direct_sdr_opaque_video_layer(frame, output_size) {
            let output = self.encode_direct_sdr_opaque_video_layer(
                context,
                &mut encoder,
                frame,
                layer,
                target,
            )?;
            if transition_target_to_present {
                encoder.transition_resources(
                    std::iter::empty(),
                    std::iter::once(wgpu::TextureTransition {
                        texture: &output,
                        selector: None,
                        state: wgpu::TextureUses::PRESENT,
                    }),
                );
            }
            return Ok((output, encoder.finish()));
        }
        let mut scene = self.create_cleared_texture(
            context,
            &mut encoder,
            frame.width,
            frame.height,
            frame.clear.color,
        );

        for item in &frame.items {
            match item {
                FrameItemDescriptor::Layer(layer) => {
                    let layer_texture = self.render_layer(context, &mut encoder, frame, layer)?;
                    let previous_scene = scene.clone();
                    scene = self.composite_layer(
                        context,
                        &mut encoder,
                        scene,
                        &layer_texture,
                        layer.blend_mode,
                        frame.width,
                        frame.height,
                    )?;
                    self.texture_pool.release(&layer_texture);
                    if scene != previous_scene {
                        self.texture_pool.release(&previous_scene);
                    }
                }
                FrameItemDescriptor::SceneEffect {
                    effect_pass_groups,
                    masks,
                } => {
                    let effected = self.apply_effect_groups(
                        context,
                        &mut encoder,
                        &scene,
                        frame.width,
                        frame.height,
                        effect_pass_groups,
                        frame.time,
                    )?;
                    if !masks.is_empty() {
                        let masked_effected = self
                            .apply_masks(
                                context,
                                &mut encoder,
                                &effected,
                                masks,
                                frame.width,
                                frame.height,
                            )?
                            .ok_or_else(|| {
                                CompositorError::ProgramResource(
                                    "nonempty mask list produced no union texture".into(),
                                )
                            })?;
                        self.alpha_blend_onto(context, &mut encoder, &masked_effected, &scene);
                        self.texture_pool.release(&masked_effected);
                    } else {
                        let previous_scene = scene;
                        self.texture_pool.release(&previous_scene);
                        // Later items (a layer's pre-transform or effect
                        // passes) write the same shared ping-pong textures
                        // this scene would otherwise reference, so snapshot
                        // it before anything else is encoded.
                        scene = self.stabilize_scene_output(
                            context,
                            &mut encoder,
                            effected,
                            frame.width,
                            frame.height,
                        );
                    }
                }
                FrameItemDescriptor::Transition(transition) => {
                    let transition_texture =
                        self.render_transition(context, &mut encoder, frame, transition)?;
                    self.alpha_blend_onto(context, &mut encoder, &transition_texture, &scene);
                }
            }
        }

        // A scene produced by a shared pipeline (the effects ping-pong pair)
        // is rewritten by the next effect render. Snapshot it into a
        // pool-owned texture so a caller that keeps this frame cannot hold
        // memory another render will overwrite. Frames composited by this
        // pool stay zero-copy: their retention is the explicit
        // `take_texture_ownership` step at the consumer boundary.
        let scene =
            self.stabilize_scene_output(context, &mut encoder, scene, frame.width, frame.height);

        // Clamp only at the public SDR readback/export boundary: the
        // composite chain runs on HDR targets (Rgba16Float) so LUT and
        // effect passes do not quantize mid-chain.
        let output = match target {
            Some(target) => target.clone(),
            None => self.output_pool.acquire(
                context,
                frame.width,
                frame.height,
                "compositor-sdr-output",
            ),
        };
        let output_view = output.create_view(&wgpu::TextureViewDescriptor::default());
        context.encode_texture_blit_to_viewport(
            &mut encoder,
            &scene,
            &output_view,
            frame.width,
            frame.height,
            "compositor-sdr-output",
        );
        self.texture_pool.release(&scene);
        if transition_target_to_present {
            encoder.transition_resources(
                std::iter::empty(),
                std::iter::once(wgpu::TextureTransition {
                    texture: &output,
                    selector: None,
                    state: wgpu::TextureUses::PRESENT,
                }),
            );
        }
        Ok((output, encoder.finish()))
    }

    /// Composites all frame items into a texture and submits immediately.
    ///
    /// The returned texture holds this frame's pixels. Pool-composited frames
    /// stay pool-tracked so transient consumers keep zero-copy reuse; a caller
    /// that keeps the texture beyond this frame must claim it with
    /// [`Self::take_texture_ownership`]. A frame whose final item is a
    /// [`FrameItemDescriptor::SceneEffect`] is snapshotted out of the shared
    /// effect pipeline, so a later render can never overwrite either kind of
    /// returned texture.
    pub fn render_frame_to_texture(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        let (scene, commands) = self.encode_frame_to_texture(context, frame)?;
        context.queue().submit([commands]);
        Ok(scene)
    }

    /// Composite an auxiliary/independent scene into a texture and submit
    /// without evicting main-composition non-persistent [`ProgramResources`].
    pub fn render_independent_frame_to_texture(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        let (scene, commands) = self.encode_independent_frame_to_texture(context, frame)?;
        context.queue().submit([commands]);
        Ok(scene)
    }

    /// Ensure `scene` is backed by this compositor's transient pool.
    ///
    /// The effects pipeline alternates between two shared ping-pong textures
    /// and returns one of them as its output; the next effect render (this
    /// frame or a later one) rewrites both. A scene that references those
    /// textures must be copied into a pool-owned target before it is read
    /// again or handed to a caller. Pool-backed scenes are returned unchanged,
    /// so ordinary frames keep their zero-copy path.
    fn stabilize_scene_output(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        scene: wgpu::Texture,
        width: u32,
        height: u32,
    ) -> wgpu::Texture {
        if self.texture_pool.owns(&scene) {
            return scene;
        }
        let stable =
            self.texture_pool
                .acquire(context, width, height, "compositor-stable-frame-output");
        encoder.copy_texture_to_texture(
            scene.as_image_copy(),
            stable.as_image_copy(),
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        stable
    }

    pub fn render_frame(
        &mut self,
        context: &GpuContext,
        options: RenderFrameOptions<'_, '_>,
    ) -> Result<(), CompositorError> {
        let frame = options.frame;
        self.texture_pool.recycle_frame();
        self.motion_uniform_cursor = 0;
        self.helmet_uniform_cursor = 0;
        self.layer_uniforms.cursor = 0;
        self.mask_uniforms.cursor = 0;
        self.blend_uniforms.cursor = 0;
        self.globe_uniforms.cursor = 0;
        self.output_pool.recycle_frame();
        // Reset per-frame uniform/storage cursors on the shared effect
        // pipeline. Without this, the pre-transform pass and effect-group
        // pass of the same layer race on offset 0, and the panorama shader
        // silently reads the color-adjust uniforms as its own fov/pan/tilt.
        self.effects.begin_frame();
        self.program.begin_frame();
        self.clear_globe_cache();
        let surface_format = match self.last_surface_config {
            Some((w, h, fmt)) if w == frame.width && h == frame.height => fmt,
            _ => {
                let fmt = context.configure_surface(options.surface, frame.width, frame.height)?;
                self.last_surface_config = Some((frame.width, frame.height, fmt));
                fmt
            }
        };
        let surface_texture = context.acquire_surface_texture(options.surface)?;
        let surface_view = surface_texture
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("compositor-frame-encoder"),
                });
        let mut scene = self.create_cleared_texture(
            context,
            &mut encoder,
            frame.width,
            frame.height,
            frame.clear.color,
        );

        for item in &frame.items {
            match item {
                FrameItemDescriptor::Layer(layer) => {
                    let layer_texture = self.render_layer(context, &mut encoder, frame, layer)?;
                    scene = self.composite_layer(
                        context,
                        &mut encoder,
                        scene,
                        &layer_texture,
                        layer.blend_mode,
                        frame.width,
                        frame.height,
                    )?;
                }
                FrameItemDescriptor::SceneEffect {
                    effect_pass_groups,
                    masks,
                } => {
                    let effected = self.apply_effect_groups(
                        context,
                        &mut encoder,
                        &scene,
                        frame.width,
                        frame.height,
                        effect_pass_groups,
                        frame.time,
                    )?;
                    if !masks.is_empty() {
                        let masked_effected = self
                            .apply_masks(
                                context,
                                &mut encoder,
                                &effected,
                                masks,
                                frame.width,
                                frame.height,
                            )?
                            .ok_or_else(|| {
                                CompositorError::ProgramResource(
                                    "nonempty mask list produced no union texture".into(),
                                )
                            })?;
                        self.alpha_blend_onto(context, &mut encoder, &masked_effected, &scene);
                        self.texture_pool.release(&masked_effected);
                    } else {
                        let previous_scene = scene;
                        self.texture_pool.release(&previous_scene);
                        // Later items write the same shared effect textures
                        // this result lives in; isolate it before continuing.
                        scene = self.stabilize_scene_output(
                            context,
                            &mut encoder,
                            effected,
                            frame.width,
                            frame.height,
                        );
                    }
                }
                FrameItemDescriptor::Transition(transition) => {
                    let transition_texture =
                        self.render_transition(context, &mut encoder, frame, transition)?;
                    self.alpha_blend_onto(context, &mut encoder, &transition_texture, &scene);
                }
            }
        }

        context.encode_texture_blit_to_surface_view(
            &mut encoder,
            &scene,
            &surface_view,
            surface_format,
            "compositor-present-pass",
        );
        // Same frame boundary as `encode_frame_to_texture`: drop provider
        // resources this frame did not touch (persistent ones survive).
        self.program.sweep();
        context.queue().submit([encoder.finish()]);
        surface_texture.present();
        Ok(())
    }

    /// Returns a persistent texture captured from a marked pre-transform chain.
    #[must_use]
    pub fn output_tap_texture(&self, id: &str) -> Option<&wgpu::Texture> {
        self.output_taps.get(id).map(|tap| &tap.texture)
    }
    pub fn clear_globe_cache(&mut self) {
        for (_, texture) in self.globe_erp_cache.drain() {
            self.texture_pool.release(&texture);
        }
    }

    #[must_use]
    pub fn globe_cached_texture(&self, key: &str) -> Option<&wgpu::Texture> {
        self.globe_erp_cache
            .iter()
            .find(|(cache_key, _)| cache_key.source_key == key)
            .map(|(_, texture)| texture)
    }

    #[must_use]
    pub fn globe_cached_texture_for(&self, globe: &GlobeDescriptor) -> Option<&wgpu::Texture> {
        self.globe_erp_cache.get(&GlobeErpCacheKey::new(globe))
    }

    fn render_globe_source_erp(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        globe: &GlobeDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        if !globe.is_valid() {
            return Err(CompositorError::NestedGlobeNotAllowed);
        }

        if let Some(tap) = globe
            .source_tap
            .as_deref()
            .and_then(|id| self.output_tap_texture(id))
        {
            return Ok(tap.clone());
        }
        let cache_key = GlobeErpCacheKey::new(globe);
        if let Some(scope) = &globe.source_scope
            && let Some((cached_scope, key, texture)) = &self.inspector_erp
            && scope == cached_scope
            && key == &cache_key
        {
            return Ok(texture.clone());
        }
        let (erp_width, erp_height) = (cache_key.width, cache_key.height);
        if let Some(cached) = self.globe_erp_cache.get(&cache_key) {
            return Ok(cached.clone());
        }

        let source = self
            .textures
            .get(&globe.source.texture_id)
            .ok_or_else(|| CompositorError::MissingTexture {
                texture_id: globe.source.texture_id.clone(),
            })?
            .texture()
            .clone();

        // Nested projections must never replace taps owned by the main scene.
        let main_pre_transform_passes: Vec<_> = globe
            .source
            .pre_transform_passes
            .iter()
            .filter(|pass| !pass.capture_only)
            .map(|pass| {
                let mut projection = pass.clone();
                projection.capture_id = None;
                projection
            })
            .collect();

        let effective_erp = match self.execute_pre_transform_passes(
            context,
            encoder,
            frame,
            &source,
            &main_pre_transform_passes,
            erp_width,
            erp_height,
            None,
            None,
        )? {
            Some(texture) => texture,
            None => self.copy_texture(context, encoder, &source, erp_width, erp_height),
        };

        if let Some(scope) = &globe.source_scope {
            // This result outlives a frame so paused orbit can sample it again.
            let texture = match self.inspector_erp.take() {
                Some((_, _, texture))
                    if texture.width() == erp_width && texture.height() == erp_height =>
                {
                    texture
                }
                _ => context.create_render_texture(erp_width, erp_height, "panorama-inspector-erp"),
            };
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            context.encode_texture_blit_to_view(
                encoder,
                &effective_erp,
                &view,
                "panorama-inspector-erp-cache",
            );
            self.texture_pool.release(&effective_erp);
            self.inspector_erp = Some((scope.clone(), cache_key, texture.clone()));
            return Ok(texture);
        }
        if self.globe_erp_cache.len() >= 16 {
            if let Some(oldest_key) = self.globe_erp_cache.keys().next().cloned() {
                if let Some(old_tex) = self.globe_erp_cache.remove(&oldest_key) {
                    self.texture_pool.release(&old_tex);
                }
            }
        }

        self.globe_erp_cache
            .insert(cache_key, effective_erp.clone());

        Ok(effective_erp)
    }

    fn render_globe_sphere(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        erp_source: &wgpu::Texture,
        globe: &GlobeDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        let (width, height) = globe
            .inspector
            .as_ref()
            .map_or((512, 512), |inspector| inspector.dimensions());
        let device_limit = context.device().limits().max_texture_dimension_2d;
        let (width, height) = (width.min(device_limit), height.min(device_limit));
        let sphere_target =
            self.texture_pool
                .acquire(context, width, height, "compositor-globe-sphere");
        let target_view = sphere_target.create_view(&wgpu::TextureViewDescriptor::default());
        self.encode_globe_sphere_into_view(
            context,
            encoder,
            erp_source,
            globe,
            &target_view,
            width,
            height,
            false,
        )?;
        Ok(sphere_target)
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_globe_sphere_into_view(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        erp_source: &wgpu::Texture,
        globe: &GlobeDescriptor,
        target_view: &wgpu::TextureView,
        width: u32,
        height: u32,
        sdr_target: bool,
    ) -> Result<(), CompositorError> {
        let inspector_params = globe.inspector.as_ref().map_or([0.0; 4], |inspector| {
            [
                inspector.distance(),
                inspector.vertical_fov().to_radians(),
                if inspector.full_coverage { 1.0 } else { 0.0 },
                1.0,
            ]
        });

        let erp_view = erp_source.create_view(&wgpu::TextureViewDescriptor::default());

        let source_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("compositor-globe-source-bind-group"),
                layout: context.texture_sampler_bind_group_layout(),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&erp_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });

        let mut effective_distortion = globe.distortion;
        let camera_fov = if globe.avm {
            if !globe.fov.is_finite() {
                return Err(CompositorError::ProgramResource(
                    "AVM camera requires finite HFOV".to_owned(),
                ));
            }
            globe.fov.clamp(1.0, 180.0)
        } else if globe.inspector.as_ref().is_some_and(|i| i.full_coverage) {
            60.0 // The footprint is disabled for full ERP coverage.
        } else {
            let [clamped_fov, clamped_distortion] = crate::output_camera::clamp_sphere_horizontal(
                globe.fov as f64,
                globe.distortion as f64,
            )
            .map_err(|error| CompositorError::ProgramResource(error.to_owned()))?;
            effective_distortion = clamped_distortion as f32;
            crate::output_camera::sphere_from_horizontal(
                clamped_fov,
                clamped_distortion,
                globe.aspect as f64,
            )
            .map_err(|error| CompositorError::ProgramResource(error.to_owned()))?
            .view_fov as f32
        };
        let vr = globe.view_rotation;
        let uniform_value = GlobeUniformBuffer {
            observer_quaternion: globe.observer_quaternion,
            view_rotation_col0: [vr[0], vr[1], vr[2], 0.0],
            view_rotation_col1: [vr[3], vr[4], vr[5], 0.0],
            view_rotation_col2: [vr[6], vr[7], vr[8], 0.0],
            camera_params: [camera_fov, effective_distortion, globe.aspect, globe.zoom],
            resolution: [
                width as f32,
                height as f32,
                if globe.avm { 1.0 } else { 0.0 },
                globe.avm_eye_z,
            ],
            inspector_params,
        };
        let globe_pipeline = if sdr_target {
            Self::get_or_init_globe_sdr_pipeline(
                &self.globe_sdr_pipeline,
                context,
                &self.fullscreen_shader,
                &self.globe_uniform_layout,
            )
        } else {
            Self::get_or_init_globe_pipeline(
                &self.globe_pipeline,
                context,
                &self.fullscreen_shader,
                &self.globe_uniform_layout,
            )
        };
        let globe_bind_group = self.globe_uniforms.write(
            context,
            &self.globe_uniform_layout,
            "compositor-globe-uniform-slot",
            &uniform_value,
        );

        let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("compositor-globe-render-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target_view,
                resolve_target: None,
                depth_slice: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            occlusion_query_set: None,
            timestamp_writes: None,
            multiview_mask: None,
        });

        if sdr_target {
            render_pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.0, 1.0);
        }
        render_pass.set_pipeline(globe_pipeline);
        render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
        render_pass.set_bind_group(0, &source_bind_group, &[]);
        render_pass.set_bind_group(1, globe_bind_group, &[]);
        render_pass.draw(0..6, 0..1);
        drop(render_pass);

        Ok(())
    }

    fn capture_output_tap(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        namespace: &str,
        capture_id: &str,
        source: &wgpu::Texture,
        width: u32,
        height: u32,
    ) {
        let id = resource_key(namespace, capture_id);
        let owner = tap_owner(namespace).to_owned();
        let replace = self
            .output_taps
            .get(&id)
            .is_none_or(|tap| tap.width != width || tap.height != height);
        if replace {
            self.output_taps.insert(
                id.clone(),
                OutputTapTexture {
                    texture: context.create_render_texture(
                        width,
                        height,
                        "compositor-output-tap-texture",
                    ),
                    width,
                    height,
                    owner,
                },
            );
        }
        if let Some(target) = self.output_taps.get(&id).map(|tap| tap.texture.clone()) {
            let view = target.create_view(&wgpu::TextureViewDescriptor::default());
            context.encode_texture_blit_to_view(encoder, source, &view, "compositor-output-tap");
        }
    }

    // ── Shared pre-transform pass executor ──────────────────────────────
    //
    // One ordered list for every provider. A pass that carries no program
    // fields runs on the legacy ping-pong path Direct has always used; a pass
    // that declares targets/bindings/dispatch runs through the declarative
    // registry. Both are normal render/compute passes in the same submission.

    fn execute_pre_transform_passes(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        source: &wgpu::Texture,
        passes: &[EffectPass],
        width: u32,
        height: u32,
        auxiliary: Option<&wgpu::Texture>,
        mut readbacks: Option<&mut Vec<crate::PendingReadback>>,
    ) -> Result<Option<wgpu::Texture>, CompositorError> {
        if passes.is_empty() {
            return Ok(None);
        }
        let mut chain: Option<wgpu::Texture> = None;
        let mut index = 0;
        while index < passes.len() {
            let pass = &passes[index];
            if readbacks.is_none() && (pass.readback.is_some() || pass.op == PassOp::Readback) {
                return Err(CompositorError::ProgramResource(
                    "Frame passes cannot request readback. Submit readback passes through runProgramPasses.".into(),
                ));
            }
            if pass.op == PassOp::Compute {
                // Batch maximal consecutive compute passes into one
                // `wgpu::ComputePass` (stopping right after any pass that
                // requests a readback). WebGPU/wgpu gives each dispatch its own
                // usage scope and inserts required resource/UAV barriers while
                // avoiding one DX12 `ID3D12GraphicsCommandList` per dispatch.
                let mut prepared = Vec::new();
                let mut trailing_readback: Option<(String, &ReadbackSpec)> = None;
                while index < passes.len() && passes[index].op == PassOp::Compute {
                    let compute_pass = &passes[index];
                    if readbacks.is_none() && compute_pass.readback.is_some() {
                        return Err(CompositorError::ProgramResource(
                            "Frame passes cannot request readback. Submit readback passes through runProgramPasses.".into(),
                        ));
                    }
                    let input = if compute_pass.capture_only {
                        source.clone()
                    } else {
                        chain.clone().unwrap_or_else(|| source.clone())
                    };
                    let namespace = compute_pass.namespace().to_owned();
                    for decl in &compute_pass.resources {
                        self.ensure_program_resource(context, encoder, &namespace, decl)?;
                    }
                    let aux = self.resolve_pass_aux(&namespace, compute_pass);
                    let dispatch = self.prepare_compute_program_op(
                        context,
                        frame,
                        compute_pass,
                        source,
                        aux.as_ref().or(auxiliary),
                        width,
                        height,
                    )?;
                    prepared.push(dispatch);
                    if !compute_pass.capture_only {
                        chain = Some(input);
                    }
                    index += 1;
                    if let Some(spec) = &compute_pass.readback {
                        trailing_readback = Some((namespace, spec));
                        break;
                    }
                }
                {
                    let mut compute_pass =
                        encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("program-compute-pass"),
                            timestamp_writes: None,
                        });
                    for dispatch in &prepared {
                        dispatch.record(&mut compute_pass);
                    }
                }
                if let (Some((namespace, spec)), Some(readbacks)) =
                    (trailing_readback, readbacks.as_deref_mut())
                {
                    readbacks.push(self.encode_readback(
                        context,
                        encoder,
                        &namespace,
                        spec,
                        frame.frame_index,
                    )?);
                }
                continue;
            }
            let input = if pass.capture_only {
                source.clone()
            } else {
                chain.clone().unwrap_or_else(|| source.clone())
            };
            let namespace = pass.namespace().to_owned();
            for decl in &pass.resources {
                self.ensure_program_resource(context, encoder, &namespace, decl)?;
            }
            let aux = self.resolve_pass_aux(&namespace, pass);
            let outcome = self.execute_program_op(
                context,
                encoder,
                frame,
                pass,
                &input,
                source,
                aux.as_ref().or(auxiliary),
                width,
                height,
            )?;
            match outcome {
                Some((texture, out_width, out_height)) => {
                    if let Some(capture_id) = pass.capture_id.as_deref() {
                        self.capture_output_tap(
                            context, encoder, &namespace, capture_id, &texture, out_width,
                            out_height,
                        );
                    }
                    if !pass.capture_only {
                        chain = Some(texture);
                    }
                }
                None => {
                    if !pass.capture_only {
                        chain = Some(input);
                    }
                }
            }
            if let (Some(spec), Some(readbacks)) = (&pass.readback, readbacks.as_deref_mut()) {
                readbacks.push(self.encode_readback(
                    context,
                    encoder,
                    &namespace,
                    spec,
                    frame.frame_index,
                )?);
            }
            index += 1;
        }
        Ok(chain)
    }

    fn ensure_program_resource(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        namespace: &str,
        decl: &effects::PassResourceDecl,
    ) -> Result<(), CompositorError> {
        match decl {
            effects::PassResourceDecl::Texture {
                id,
                width,
                height,
                format,
                persistent,
            } => {
                self.program.ensure_texture(
                    context,
                    namespace,
                    id,
                    *width,
                    *height,
                    *format,
                    *persistent,
                );
            }
            effects::PassResourceDecl::Buffer {
                id,
                size_bytes,
                persistent,
                zero_initialize,
                native_interop,
            } => {
                self.program
                    .ensure_buffer(
                        context,
                        Some(encoder),
                        namespace,
                        id,
                        *size_bytes,
                        *persistent,
                        *zero_initialize,
                        *native_interop,
                    )
                    .map_err(CompositorError::ProgramResource)?;
            }
        }
        Ok(())
    }

    fn resolve_pass_aux(&self, namespace: &str, pass: &EffectPass) -> Option<wgpu::Texture> {
        let id = pass.aux_texture_id.as_ref()?;
        let key = resource_key(namespace, id);
        if let Some(texture) = self.program.texture(&key) {
            return Some(texture.clone());
        }
        if let Some(tap) = self.output_taps.get(&key) {
            return Some(tap.texture.clone());
        }
        // `auxTextureId` is a legacy host texture-store id, which is global.
        self.textures.get(id).map(|entry| entry.texture().clone())
    }

    fn resolve_named_texture(&self, id: &str) -> Option<wgpu::Texture> {
        if let Some(texture) = self.program.texture(id) {
            return Some(texture.clone());
        }
        if let Some(entry) = self.textures.get(id) {
            return Some(entry.texture().clone());
        }
        self.output_taps.get(id).map(|tap| tap.texture.clone())
    }

    fn resolve_texture_ref(
        &self,
        namespace: &str,
        reference: &ResourceRef,
        frame_source: &wgpu::Texture,
        aux: Option<&wgpu::Texture>,
    ) -> Result<wgpu::Texture, CompositorError> {
        let id = reference.id();
        match reference.kind {
            ResourceRefKind::Named => {
                let id = id.ok_or_else(|| {
                    CompositorError::ProgramResource("resource reference has no id".into())
                })?;
                if let Some(source) = id.strip_prefix(FRAME_LUMA_PREFIX) {
                    return self
                        .textures
                        .get(source)
                        .and_then(|texture| texture.luma().cloned())
                        .ok_or_else(|| CompositorError::MissingTexture {
                            texture_id: id.to_owned(),
                        });
                }
                let key = resource_key(namespace, id);
                self.resolve_named_texture(&key)
                    .or_else(|| {
                        // Host texture-store ids are global; program resources
                        // and taps stay scoped to their namespace.
                        self.textures.get(id).map(|entry| entry.texture().clone())
                    })
                    .ok_or_else(|| {
                        CompositorError::ProgramResource(format!(
                            "'{key}' is not a host texture or tap"
                        ))
                    })
            }
            ResourceRefKind::Tap => {
                let id = id.ok_or_else(|| {
                    CompositorError::ProgramResource("tap reference has no id".into())
                })?;
                let key = resource_key(namespace, id);
                self.output_taps
                    .get(&key)
                    .map(|tap| tap.texture.clone())
                    .ok_or_else(|| {
                        CompositorError::ProgramResource(format!("'{key}' is not a published tap"))
                    })
            }
            ResourceRefKind::FrameSource => Ok(frame_source.clone()),
            ResourceRefKind::FrameAux => aux.cloned().ok_or_else(|| {
                CompositorError::ProgramResource(
                    "frame-aux reference used on a layer without a secondary texture".into(),
                )
            }),
        }
    }

    fn resolve_readback_texture(
        &self,
        namespace: &str,
        reference: &ResourceRef,
    ) -> Option<(wgpu::Texture, u32, u32, effects::ProgramTextureFormat)> {
        let id = reference.id()?;
        let key = resource_key(namespace, id);
        if let Some((width, height, format)) = self.program.texture_size(&key) {
            return self
                .program
                .texture(&key)
                .cloned()
                .map(|texture| (texture, width, height, format));
        }
        self.output_taps.get(&key).map(|tap| {
            (
                tap.texture.clone(),
                tap.width,
                tap.height,
                effects::ProgramTextureFormat::Rgba8Unorm,
            )
        })
    }

    fn encode_readback(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        namespace: &str,
        spec: &ReadbackSpec,
        frame_index: u64,
    ) -> Result<crate::PendingReadback, CompositorError> {
        let key = spec
            .source
            .id()
            .map(|id| resource_key(namespace, id))
            .ok_or_else(|| {
                CompositorError::ProgramResource(format!("readback '{}' has no source id", spec.id))
            })?;
        if self.program.buffer(&key).is_some() {
            return self
                .program
                .encode_buffer_readback(context, encoder, &key, spec, frame_index)
                .map_err(CompositorError::ProgramResource);
        }
        if self.program.texture(&key).is_some() {
            return self
                .program
                .encode_texture_readback(context, encoder, &key, spec, frame_index)
                .map_err(CompositorError::ProgramResource);
        }
        // Taps live outside the program registry; read them with their own
        // size/format instead of assuming a host resource shape.
        if let Some((texture, width, height, format)) =
            self.resolve_readback_texture(namespace, &spec.source)
        {
            return self
                .program
                .encode_texture_readback_with(
                    context,
                    encoder,
                    &texture,
                    width,
                    height,
                    format,
                    spec,
                    frame_index,
                )
                .map_err(CompositorError::ProgramResource);
        }
        Err(CompositorError::ProgramResource(format!(
            "readback '{}' source '{}' is not a host resource or tap",
            spec.id, key
        )))
    }

    fn prepare_compute_program_op(
        &mut self,
        context: &GpuContext,
        frame: &FrameDescriptor,
        pass: &EffectPass,
        frame_source: &wgpu::Texture,
        aux: Option<&wgpu::Texture>,
        width: u32,
        height: u32,
    ) -> Result<PreparedComputeDispatch, CompositorError> {
        let namespace = pass.namespace().to_owned();
        let mut textures: Vec<wgpu::Texture> = Vec::new();
        for binding in &pass.textures {
            textures.push(self.resolve_texture_ref(
                &namespace,
                &binding.texture,
                frame_source,
                aux,
            )?);
        }
        let mut inline_buffers: Vec<(wgpu::Buffer, u64, u64)> = Vec::new();
        let mut named_buffers: Vec<wgpu::Buffer> = Vec::new();
        for binding in &pass.storage {
            match &binding.buffer {
                StorageValue::Inline { data } => {
                    inline_buffers.push(self.effects.upload_program_storage(context, data));
                }
                StorageValue::Named { id } | StorageValue::Tap { id } => {
                    let key = resource_key(&namespace, id);
                    let buffer = self.program.touch_buffer(&key).cloned().ok_or_else(|| {
                        CompositorError::ProgramResource(format!(
                            "storage binding '{key}' does not exist; declare it in resources[]"
                        ))
                    })?;
                    named_buffers.push(buffer);
                }
            }
        }
        let mut values: Vec<ProgramBindingValue<'_>> = Vec::new();
        for (binding, texture) in pass.textures.iter().zip(textures.iter()) {
            values.push(ProgramBindingValue::texture(
                binding.group,
                binding.binding,
                texture,
            ));
        }
        let mut inline_index = 0usize;
        let mut named_index = 0usize;
        for binding in &pass.storage {
            let value = match &binding.buffer {
                StorageValue::Inline { .. } => {
                    let (buffer, offset, size) = &inline_buffers[inline_index];
                    inline_index += 1;
                    ProgramBindingValue::buffer_window(
                        binding.group,
                        binding.binding,
                        buffer,
                        *offset,
                        *size,
                    )
                }
                StorageValue::Named { .. } | StorageValue::Tap { .. } => {
                    let buffer = &named_buffers[named_index];
                    named_index += 1;
                    ProgramBindingValue::buffer(binding.group, binding.binding, buffer)
                }
            };
            values.push(value);
        }
        self.effects
            .prepare_program_compute_pass(context, pass, &values, width, height, frame.time)
            .map_err(Into::into)
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_program_render_into_target(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        pass: &EffectPass,
        namespace: &str,
        input: &wgpu::Texture,
        frame_source: &wgpu::Texture,
        aux: Option<&wgpu::Texture>,
        target: &wgpu::Texture,
        target_format: wgpu::TextureFormat,
        target_width: u32,
        target_height: u32,
        opaque_color_only: bool,
    ) -> Result<(), CompositorError> {
        let mut textures: Vec<wgpu::Texture> = Vec::new();
        for binding in &pass.textures {
            textures.push(self.resolve_texture_ref(
                namespace,
                &binding.texture,
                frame_source,
                aux,
            )?);
        }
        let mut inline_buffers: Vec<(wgpu::Buffer, u64, u64)> = Vec::new();
        let mut named_buffers: Vec<wgpu::Buffer> = Vec::new();
        for binding in &pass.storage {
            match &binding.buffer {
                StorageValue::Inline { data } => {
                    inline_buffers.push(self.effects.upload_program_storage(context, data));
                }
                StorageValue::Named { id } | StorageValue::Tap { id } => {
                    let key = resource_key(namespace, id);
                    let buffer = self.program.touch_buffer(&key).cloned().ok_or_else(|| {
                        CompositorError::ProgramResource(format!(
                            "storage binding '{key}' does not exist; declare it in resources[]"
                        ))
                    })?;
                    named_buffers.push(buffer);
                }
            }
        }
        let mut values: Vec<ProgramBindingValue<'_>> = Vec::new();
        for (binding, texture) in pass.textures.iter().zip(textures.iter()) {
            values.push(ProgramBindingValue::texture(
                binding.group,
                binding.binding,
                texture,
            ));
        }
        let fallback_aux = self.fallback_aux.clone();
        if pass.textures.is_empty() {
            // Legacy Direct layout: source at group0 and the
            // secondary lens at group2. A `withAux` registration
            // always declares group2, so bind a fallback there when
            // the layer has no rear texture.
            values.push(ProgramBindingValue::texture(0, 0, input));
            values.push(ProgramBindingValue::texture(
                2,
                0,
                aux.unwrap_or(&fallback_aux),
            ));
        }
        let mut inline_index = 0usize;
        let mut named_index = 0usize;
        for binding in &pass.storage {
            let value = match &binding.buffer {
                StorageValue::Inline { .. } => {
                    let (buffer, offset, size) = &inline_buffers[inline_index];
                    inline_index += 1;
                    ProgramBindingValue::buffer_window(
                        binding.group,
                        binding.binding,
                        buffer,
                        *offset,
                        *size,
                    )
                }
                StorageValue::Named { .. } | StorageValue::Tap { .. } => {
                    let buffer = &named_buffers[named_index];
                    named_index += 1;
                    ProgramBindingValue::buffer(binding.group, binding.binding, buffer)
                }
            };
            values.push(value);
        }
        let view = target.create_view(&wgpu::TextureViewDescriptor::default());
        if opaque_color_only {
            self.effects.encode_program_render_pass_opaque(
                context,
                encoder,
                pass,
                &values,
                &view,
                target_format,
                target_width,
                target_height,
                frame.time,
            )?;
        } else {
            self.effects.encode_program_render_pass(
                context,
                encoder,
                pass,
                &values,
                &view,
                target_format,
                target_width,
                target_height,
                frame.time,
            )?;
        }
        Ok(())
    }

    fn execute_program_op(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        pass: &EffectPass,
        input: &wgpu::Texture,
        frame_source: &wgpu::Texture,
        aux: Option<&wgpu::Texture>,
        width: u32,
        height: u32,
    ) -> Result<Option<(wgpu::Texture, u32, u32)>, CompositorError> {
        let namespace = pass.namespace().to_owned();
        match pass.op {
            PassOp::Render => {
                if pass.is_program_pass() || self.effects.has_shader_program(&pass.shader) {
                    let (target, target_width, target_height, target_format) =
                        self.resolve_render_target(context, &namespace, pass, width, height)?;
                    self.encode_program_render_into_target(
                        context,
                        encoder,
                        frame,
                        pass,
                        &namespace,
                        input,
                        frame_source,
                        aux,
                        &target,
                        target_format,
                        target_width,
                        target_height,
                        false,
                    )?;
                    Ok(Some((target, target_width, target_height)))
                } else {
                    let aux_list: [Option<&wgpu::Texture>; 1] = [aux];
                    let output = self.effects.apply_with_encoder(
                        context,
                        encoder,
                        ApplyEffectsOptions {
                            source: input,
                            aux_textures: &aux_list,
                            aux_textures_2: &[],
                            aux_storage_buffers: &[],
                            width,
                            height,
                            passes: std::slice::from_ref(pass),
                            time: frame.time,
                        },
                    )?;
                    Ok(Some((output, width, height)))
                }
            }
            PassOp::Compute => {
                let prepared = self.prepare_compute_program_op(
                    context,
                    frame,
                    pass,
                    frame_source,
                    aux,
                    width,
                    height,
                )?;
                let mut compute_pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("program-compute-pass"),
                    timestamp_writes: None,
                });
                prepared.record(&mut compute_pass);
                Ok(None)
            }
            PassOp::Copy => {
                let copy = pass.copy.as_ref().ok_or_else(|| {
                    CompositorError::ProgramResource(format!(
                        "copy pass '{}' has no copy payload",
                        pass.shader
                    ))
                })?;
                let target_key = resource_key(&namespace, copy.target.id());
                match &copy.target {
                    PassTarget::Buffer { .. } => {
                        // Buffers are only reachable by name; frame textures
                        // have no buffer identity.
                        let source_id = match copy.source.kind {
                            ResourceRefKind::Named | ResourceRefKind::Tap => {
                                copy.source.id().ok_or_else(|| {
                                    CompositorError::ProgramResource(
                                        "copy source buffer has no id".into(),
                                    )
                                })?
                            }
                            ResourceRefKind::FrameSource | ResourceRefKind::FrameAux => {
                                return Err(CompositorError::ProgramResource(
                                    "copy to a buffer requires a named source".into(),
                                ));
                            }
                        };
                        let source_key = resource_key(&namespace, source_id);
                        let target_buffer =
                            self.program.buffer(&target_key).cloned().ok_or_else(|| {
                                CompositorError::ProgramResource(format!(
                                    "copy target buffer '{target_key}' does not exist"
                                ))
                            })?;
                        let source_buffer =
                            self.program.buffer(&source_key).cloned().ok_or_else(|| {
                                CompositorError::ProgramResource(format!(
                                    "copy source buffer '{source_key}' does not exist"
                                ))
                            })?;
                        let available = source_buffer.size().saturating_sub(copy.offset);
                        let size = target_buffer.size().min(available).max(4);
                        encoder.copy_buffer_to_buffer(
                            &source_buffer,
                            copy.offset,
                            &target_buffer,
                            0,
                            size,
                        );
                        Ok(None)
                    }
                    PassTarget::Texture { .. } => {
                        let target =
                            self.program.texture(&target_key).cloned().ok_or_else(|| {
                                CompositorError::ProgramResource(format!(
                                    "copy target texture '{target_key}' does not exist"
                                ))
                            })?;
                        let source_texture =
                            self.resolve_texture_ref(&namespace, &copy.source, frame_source, aux)?;
                        if source_texture.format() != target.format()
                            || source_texture.width() != target.width()
                            || source_texture.height() != target.height()
                        {
                            let source_label = match copy.source.kind {
                                ResourceRefKind::FrameSource => "frame-source",
                                ResourceRefKind::FrameAux => "frame-aux",
                                ResourceRefKind::Named | ResourceRefKind::Tap => {
                                    copy.source.id().unwrap_or("named")
                                }
                            };
                            return Err(CompositorError::ProgramResource(format!(
                                "copy '{source_label}' -> '{target_key}' needs identical size and format"
                            )));
                        }
                        encoder.copy_texture_to_texture(
                            wgpu::TexelCopyTextureInfo {
                                texture: &source_texture,
                                mip_level: 0,
                                origin: wgpu::Origin3d::ZERO,
                                aspect: wgpu::TextureAspect::All,
                            },
                            wgpu::TexelCopyTextureInfo {
                                texture: &target,
                                mip_level: 0,
                                origin: wgpu::Origin3d::ZERO,
                                aspect: wgpu::TextureAspect::All,
                            },
                            wgpu::Extent3d {
                                width: target.width(),
                                height: target.height(),
                                depth_or_array_layers: 1,
                            },
                        );
                        Ok(Some((target.clone(), target.width(), target.height())))
                    }
                }
            }
            PassOp::Clear => {
                let clear = pass.clear.as_ref().ok_or_else(|| {
                    CompositorError::ProgramResource(format!(
                        "clear pass '{}' has no clear payload",
                        pass.shader
                    ))
                })?;
                let key = resource_key(&namespace, clear.target.id());
                match &clear.target {
                    PassTarget::Texture { .. } => {
                        let texture = self.program.texture(&key).cloned().ok_or_else(|| {
                            CompositorError::ProgramResource(format!(
                                "clear target texture '{key}' does not exist"
                            ))
                        })?;
                        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
                        let color = clear.color.unwrap_or([0.0, 0.0, 0.0, 0.0]);
                        let clear_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                            label: Some("program-clear-pass"),
                            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                                view: &view,
                                resolve_target: None,
                                depth_slice: None,
                                ops: wgpu::Operations {
                                    load: wgpu::LoadOp::Clear(wgpu::Color {
                                        r: color[0],
                                        g: color[1],
                                        b: color[2],
                                        a: color[3],
                                    }),
                                    store: wgpu::StoreOp::Store,
                                },
                            })],
                            depth_stencil_attachment: None,
                            occlusion_query_set: None,
                            timestamp_writes: None,
                            multiview_mask: None,
                        });
                        drop(clear_pass);
                        let width = texture.width();
                        let height = texture.height();
                        Ok(Some((texture, width, height)))
                    }
                    PassTarget::Buffer { .. } => {
                        let buffer = self.program.buffer(&key).cloned().ok_or_else(|| {
                            CompositorError::ProgramResource(format!(
                                "clear target buffer '{key}' does not exist"
                            ))
                        })?;
                        if clear.value.unwrap_or(0) != 0 {
                            return Err(CompositorError::ProgramResource(
                                "nonzero buffer clear values are not supported; write the value from a compute pass".into(),
                            ));
                        }
                        encoder.clear_buffer(&buffer, 0, None);
                        Ok(None)
                    }
                }
            }
            PassOp::Readback => Ok(None),
        }
    }

    fn resolve_render_target(
        &mut self,
        context: &GpuContext,
        namespace: &str,
        pass: &EffectPass,
        width: u32,
        height: u32,
    ) -> Result<(wgpu::Texture, u32, u32, wgpu::TextureFormat), CompositorError> {
        if let Some(PassTarget::Texture { id }) = &pass.target {
            let key = resource_key(namespace, id);
            let (target_width, target_height, format) =
                self.program.texture_size(&key).ok_or_else(|| {
                    CompositorError::ProgramResource(format!(
                        "render target '{key}' does not exist; declare it in resources[]"
                    ))
                })?;
            let texture = self.program.touch_texture(&key).cloned().ok_or_else(|| {
                CompositorError::ProgramResource(format!("render target '{key}' vanished"))
            })?;
            return Ok((
                texture,
                target_width,
                target_height,
                crate::program::wgpu_texture_format(format),
            ));
        }
        // Each implicit pass gets a distinct host transient target. Reusing
        // one named target would bind the previous pass's output for both
        // sampling and rendering in the next pass.
        let texture = self
            .texture_pool
            .acquire(context, width, height, "program-chain");
        let format = texture.format();
        Ok((texture, width, height, format))
    }

    fn render_helmet_gauge(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        motion: &MotionGaugeDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        if !motion.is_valid() {
            return Err(CompositorError::InvalidMotionGauge);
        }
        let size = motion
            .size()
            .min(context.device().limits().max_texture_dimension_2d);
        let helmet_index_count = self.helmet_resources(context).index_count;
        if helmet_index_count == 0 {
            return Err(CompositorError::EmbeddedHelmetMeshUnavailable);
        }
        let target = self
            .texture_pool
            .acquire(context, size, size, "compositor-helmet-gauge");
        if self
            .helmet_depth
            .as_ref()
            .is_none_or(|(cached_size, _)| *cached_size != size)
        {
            self.helmet_depth = Some((
                size,
                context.device().create_texture(&wgpu::TextureDescriptor {
                    label: Some("compositor-helmet-depth"),
                    size: wgpu::Extent3d {
                        width: size,
                        height: size,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Depth24Plus,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                }),
            ));
        }
        let Some((_, depth_texture)) = self.helmet_depth.as_ref() else {
            return Err(CompositorError::InvalidMotionGauge);
        };
        let uniforms = HelmetUniformBuffer {
            rotation: motion
                .rotation()
                .ok_or(CompositorError::InvalidMotionGauge)?,
            config: [motion.zoom(), size as f32, 0.0, 0.0],
            color: [0.82, 0.86, 0.92, 1.0],
        };
        if self.helmet_uniform_cursor == self.helmet_uniforms.len() {
            let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
                label: Some("compositor-helmet-uniform-buffer"),
                size: std::mem::size_of::<HelmetUniformBuffer>() as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let bind_group = context
                .device()
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("compositor-helmet-bind-group"),
                    layout: &self.helmet_uniform_layout,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: buffer.as_entire_binding(),
                    }],
                });
            self.helmet_uniforms
                .push(MotionUniformSlot { buffer, bind_group });
        }
        let slot = &self.helmet_uniforms[self.helmet_uniform_cursor];
        self.helmet_uniform_cursor += 1;
        context
            .queue()
            .write_buffer(&slot.buffer, 0, bytemuck::bytes_of(&uniforms));
        let view = target.create_view(&wgpu::TextureViewDescriptor::default());
        let depth_view = depth_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("compositor-helmet-render-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view,
                resolve_target: None,
                depth_slice: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: &depth_view,
                depth_ops: Some(wgpu::Operations {
                    load: wgpu::LoadOp::Clear(1.0),
                    store: wgpu::StoreOp::Store,
                }),
                stencil_ops: None,
            }),
            occlusion_query_set: None,
            timestamp_writes: None,
            multiview_mask: None,
        });
        let helmet = self.helmet_resources(context);
        pass.set_pipeline(&helmet.pipeline);
        pass.set_vertex_buffer(0, helmet.vertex_buffer.slice(..));
        pass.set_index_buffer(helmet.index_buffer.slice(..), wgpu::IndexFormat::Uint32);
        pass.set_bind_group(0, &slot.bind_group, &[]);
        pass.draw_indexed(0..helmet.index_count, 0, 0..1);
        drop(pass);
        let direction = motion.output_direction();
        if motion.show_axes.iter().any(|show| *show) || direction.is_some() {
            let [dx, dy, dz] = direction.unwrap_or([0.0; 3]);
            let uniforms = MotionUniformBuffer {
                rotation: motion
                    .rotation()
                    .ok_or(CompositorError::InvalidMotionGauge)?,
                config: [
                    motion.zoom(),
                    size as f32,
                    u32::from(motion.show_labels) as f32,
                    2.0,
                ],
                show_axes: [
                    u32::from(motion.show_axes[0]) as f32,
                    u32::from(motion.show_axes[1]) as f32,
                    u32::from(motion.show_axes[2]) as f32,
                    0.0,
                ],
                axis_colors: motion.axis_colors,
                output_direction: [dx, dy, dz, u32::from(direction.is_some()) as f32],
            };
            if self.motion_uniform_cursor == self.motion_uniforms.len() {
                let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
                    label: Some("compositor-motion-uniform-buffer"),
                    size: std::mem::size_of::<MotionUniformBuffer>() as u64,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                let bind_group = context
                    .device()
                    .create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("compositor-motion-bind-group"),
                        layout: &self.motion_uniform_layout,
                        entries: &[wgpu::BindGroupEntry {
                            binding: 0,
                            resource: buffer.as_entire_binding(),
                        }],
                    });
                self.motion_uniforms
                    .push(MotionUniformSlot { buffer, bind_group });
            }
            let axis_slot = &self.motion_uniforms[self.motion_uniform_cursor];
            self.motion_uniform_cursor += 1;
            context
                .queue()
                .write_buffer(&axis_slot.buffer, 0, bytemuck::bytes_of(&uniforms));
            let view = target.create_view(&wgpu::TextureViewDescriptor::default());
            let mut axis_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compositor-helmet-axis-render-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
            axis_pass.set_pipeline(self.motion_overlay_pipeline(context));
            axis_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            axis_pass.set_bind_group(0, &axis_slot.bind_group, &[]);
            axis_pass.draw(0..6, 0..1);
        }
        Ok(target)
    }

    fn render_motion_gauge(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        motion: &MotionGaugeDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        if motion.center_shape == "helmet" {
            return self.render_helmet_gauge(context, encoder, motion);
        }
        if !motion.is_valid() {
            return Err(CompositorError::InvalidMotionGauge);
        }
        let size = motion
            .size()
            .min(context.device().limits().max_texture_dimension_2d);
        let target = self
            .texture_pool
            .acquire(context, size, size, "compositor-motion-gauge");
        let direction = motion.output_direction();
        let [dx, dy, dz] = direction.unwrap_or([0.0; 3]);
        let uniforms = MotionUniformBuffer {
            rotation: motion
                .rotation()
                .ok_or(CompositorError::InvalidMotionGauge)?,
            config: [
                motion.zoom(),
                size as f32,
                u32::from(motion.show_labels) as f32,
                u32::from(motion.center_shape == "cube") as f32,
            ],
            show_axes: [
                u32::from(motion.show_axes[0]) as f32,
                u32::from(motion.show_axes[1]) as f32,
                u32::from(motion.show_axes[2]) as f32,
                0.0,
            ],
            axis_colors: motion.axis_colors,
            output_direction: [dx, dy, dz, u32::from(direction.is_some()) as f32],
        };
        // One persistent slot per draw, not one shared buffer: queue writes for
        // later layers must not change uniforms of earlier encoded draws.
        if self.motion_uniform_cursor == self.motion_uniforms.len() {
            let buffer = context.device().create_buffer(&wgpu::BufferDescriptor {
                label: Some("compositor-motion-uniform-buffer"),
                size: std::mem::size_of::<MotionUniformBuffer>() as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let bind_group = context
                .device()
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("compositor-motion-bind-group"),
                    layout: &self.motion_uniform_layout,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: buffer.as_entire_binding(),
                    }],
                });
            self.motion_uniforms
                .push(MotionUniformSlot { buffer, bind_group });
        }
        let slot = &self.motion_uniforms[self.motion_uniform_cursor];
        self.motion_uniform_cursor += 1;
        context
            .queue()
            .write_buffer(&slot.buffer, 0, bytemuck::bytes_of(&uniforms));
        let view = target.create_view(&wgpu::TextureViewDescriptor::default());
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("compositor-motion-render-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view,
                resolve_target: None,
                depth_slice: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            occlusion_query_set: None,
            timestamp_writes: None,
            multiview_mask: None,
        });
        pass.set_pipeline(self.motion_pipeline(context));
        pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
        pass.set_bind_group(0, &slot.bind_group, &[]);
        pass.draw(0..6, 0..1);
        drop(pass);
        Ok(target)
    }

    fn render_layer(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        layer: &LayerDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        let mut current =
            self.texture_pool
                .acquire(context, frame.width, frame.height, "compositor-layer");

        let (effective_source, is_procedural) = if let Some(motion) = &layer.motion {
            (self.render_motion_gauge(context, encoder, motion)?, true)
        } else if let Some(globe) = &layer.globe {
            let erp_texture = self.render_globe_source_erp(context, encoder, frame, globe)?;
            let sphere_texture = self.render_globe_sphere(context, encoder, &erp_texture, globe)?;
            (sphere_texture, true)
        } else {
            let source = self
                .textures
                .get(&layer.texture_id)
                .ok_or_else(|| CompositorError::MissingTexture {
                    texture_id: layer.texture_id.clone(),
                })?
                .texture()
                .clone();

            let eff = self.execute_pre_transform_passes(
                context,
                encoder,
                frame,
                &source,
                &layer.pre_transform_passes,
                frame.width,
                frame.height,
                None,
                None,
            )?;
            (eff.unwrap_or(source), false)
        };

        self.render_source_to_texture(
            context,
            encoder,
            &effective_source,
            &current,
            frame.width,
            frame.height,
            layer,
        );
        if is_procedural {
            self.texture_pool.release(&effective_source);
        }

        if !layer.effect_pass_groups.is_empty() {
            let previous = current;
            current = self.apply_effect_groups(
                context,
                encoder,
                &previous,
                frame.width,
                frame.height,
                &layer.effect_pass_groups,
                frame.time,
            )?;
            self.texture_pool.release(&previous);
        }

        if !layer.masks.is_empty() {
            let previous = current;
            current = self
                .apply_masks(
                    context,
                    encoder,
                    &previous,
                    &layer.masks,
                    frame.width,
                    frame.height,
                )?
                .ok_or_else(|| {
                    CompositorError::ProgramResource(
                        "nonempty mask list produced no union texture".into(),
                    )
                })?;
            self.texture_pool.release(&previous);
        }

        Ok(current)
    }

    fn render_transition(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        frame: &FrameDescriptor,
        transition: &TransitionDescriptor,
    ) -> Result<wgpu::Texture, CompositorError> {
        let source_a = self.render_layer(context, encoder, frame, &transition.layer_a)?;
        // `render_layer` may return one of `self.effects`'s shared ping-pong
        // textures when `layer_a` has unmasked effects. Stabilize `source_a`
        // into a pool-owned texture before `layer_b` renders on the same
        // encoder, otherwise `layer_b`'s effects or pre-transform passes
        // overwrite `source_a` in place.
        let source_a =
            self.stabilize_scene_output(context, encoder, source_a, frame.width, frame.height);
        let source_b = self.render_layer(context, encoder, frame, &transition.layer_b)?;

        let pass = map_transition_pass(transition);
        let result = self.transitions.apply_with_encoder(
            context,
            encoder,
            ApplyTransitionOptions {
                source_a: &source_a,
                source_b: &source_b,
                width: frame.width,
                height: frame.height,
                pass: &pass,
            },
        );
        self.texture_pool.release(&source_a);
        self.texture_pool.release(&source_b);
        Ok(result?)
    }

    fn apply_effect_groups(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        width: u32,
        height: u32,
        effect_pass_groups: &[Vec<EffectPass>],
        time: f32,
    ) -> Result<wgpu::Texture, CompositorError> {
        let mut all_passes: Vec<EffectPass> = Vec::new();
        let mut aux_textures_owned: Vec<Option<wgpu::Texture>> = Vec::new();

        for group in effect_pass_groups {
            let aux_id = group.iter().find_map(|pass| pass.aux_texture_id.as_ref());
            let group_aux = aux_id
                .and_then(|id| self.textures.get(id))
                .map(|entry| entry.texture().clone());
            for pass in group {
                all_passes.push(pass.clone());
                aux_textures_owned.push(group_aux.clone());
            }
        }

        if all_passes.is_empty() {
            return Err(CompositorError::Effects(
                effects::EffectsError::MissingEffectPasses,
            ));
        }

        let aux_refs: Vec<Option<&wgpu::Texture>> =
            aux_textures_owned.iter().map(|t| t.as_ref()).collect();

        Ok(self.effects.apply_with_encoder(
            context,
            encoder,
            ApplyEffectsOptions {
                source,
                aux_textures: &aux_refs,
                aux_textures_2: &[],
                aux_storage_buffers: &[],
                width,
                height,
                passes: &all_passes,
                time,
            },
        )?)
    }

    fn create_cleared_texture(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        width: u32,
        height: u32,
        clear_color: [f32; 4],
    ) -> wgpu::Texture {
        let texture =
            self.texture_pool
                .acquire(context, width, height, "compositor-cleared-texture");
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        {
            let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compositor-clear-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: clear_color[0] as f64,
                            g: clear_color[1] as f64,
                            b: clear_color[2] as f64,
                            a: clear_color[3] as f64,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
        }
        texture
    }

    fn copy_texture(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        width: u32,
        height: u32,
    ) -> wgpu::Texture {
        let texture = self
            .texture_pool
            .acquire(context, width, height, "compositor-copy-texture");
        self.blit_texture(context, encoder, source, &texture);
        texture
    }

    fn render_source_to_texture(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        target: &wgpu::Texture,
        width: u32,
        height: u32,
        layer: &LayerDescriptor,
    ) {
        let source_view = source.create_view(&wgpu::TextureViewDescriptor::default());
        let target_view = target.create_view(&wgpu::TextureViewDescriptor::default());
        let source_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("compositor-layer-source-bind-group"),
                layout: context.texture_sampler_bind_group_layout(),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&source_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });
        let uniform_bind_group = self.layer_uniforms.write(
            context,
            &self.layer_uniform_layout,
            "compositor-layer-uniform-buffer",
            &LayerUniformBuffer {
                resolution: [width as f32, height as f32],
                center: [layer.transform.center_x, layer.transform.center_y],
                size: [layer.transform.width, layer.transform.height],
                rotation_radians: layer.transform.rotation_degrees.to_radians(),
                opacity: layer.opacity,
                flip_x: if layer.transform.flip_x { 1.0 } else { 0.0 },
                flip_y: if layer.transform.flip_y { 1.0 } else { 0.0 },
                force_opaque: if layer.texture_id.starts_with("video:")
                    && layer.globe.is_none()
                    && layer.motion.is_none()
                {
                    1.0
                } else {
                    0.0
                },
                _padding: 0.0,
            },
        );

        {
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compositor-layer-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
            render_pass.set_pipeline(&self.layer_pipeline);
            render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            render_pass.set_bind_group(0, &source_bind_group, &[]);
            render_pass.set_bind_group(1, uniform_bind_group, &[]);
            render_pass.draw(0..6, 0..1);
        }
    }

    fn apply_mask(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        layer_texture: &wgpu::Texture,
        mask_texture: &wgpu::Texture,
        inverted: bool,
        width: u32,
        height: u32,
    ) -> wgpu::Texture {
        let target = self
            .texture_pool
            .acquire(context, width, height, "compositor-masked-texture");
        let layer_view = layer_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let mask_view = mask_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let target_view = target.create_view(&wgpu::TextureViewDescriptor::default());

        let layer_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("compositor-mask-layer-bind-group"),
                layout: context.texture_sampler_bind_group_layout(),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&layer_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });
        let mask_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("compositor-mask-mask-bind-group"),
                layout: context.texture_sampler_bind_group_layout(),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&mask_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });
        let mask_pipeline = Self::get_or_init_mask_pipeline(
            &self.mask_pipeline,
            context,
            &self.fullscreen_shader,
            &self.mask_uniform_layout,
        );
        let mask_uniform_bind_group = self.mask_uniforms.write(
            context,
            &self.mask_uniform_layout,
            "compositor-mask-uniform-buffer",
            &MaskUniformBuffer {
                inverted: if inverted { 1.0 } else { 0.0 },
                _padding: [0.0; 3],
            },
        );

        {
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compositor-mask-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
            render_pass.set_pipeline(mask_pipeline);
            render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            render_pass.set_bind_group(0, &layer_bind_group, &[]);
            render_pass.set_bind_group(1, &mask_bind_group, &[]);
            render_pass.set_bind_group(2, mask_uniform_bind_group, &[]);
            render_pass.draw(0..6, 0..1);
        }
        target
    }

    fn combine_masks(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        masks: &[crate::LayerMaskDescriptor],
        width: u32,
        height: u32,
    ) -> Result<Option<wgpu::Texture>, CompositorError> {
        let mut prepared = Vec::with_capacity(masks.len());
        for mask in masks {
            let source = self.textures.get(&mask.texture_id).ok_or_else(|| {
                CompositorError::MissingTexture {
                    texture_id: mask.texture_id.clone(),
                }
            })?;
            let source = source.texture().clone();
            let texture = if mask.feather > 0.0 {
                self.masks.apply_mask_feather_with_encoder(
                    context,
                    encoder,
                    ApplyMaskFeatherOptions {
                        mask: &source,
                        width,
                        height,
                        feather: mask.feather,
                    },
                )
            } else {
                self.copy_texture(context, encoder, &source, width, height)
            };
            prepared.push((texture, mask.inverted));
        }
        if prepared.is_empty() {
            return Ok(None);
        }
        let target = self
            .texture_pool
            .acquire(context, width, height, "compositor-mask-union");
        let target_view = target.create_view(&wgpu::TextureViewDescriptor::default());
        for (index, (mask_texture, inverted)) in prepared.iter().enumerate() {
            let mask_view = mask_texture.create_view(&wgpu::TextureViewDescriptor::default());
            let mask_bind_group = context
                .device()
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("compositor-mask-union-input-bind-group"),
                    layout: context.texture_sampler_bind_group_layout(),
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::TextureView(&mask_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                        },
                    ],
                });
            let mask_union_pipeline = Self::get_or_init_mask_union_pipeline(
                &self.mask_union_pipeline,
                context,
                &self.fullscreen_shader,
                &self.mask_uniform_layout,
            );
            let mask_uniform_bind_group = self.mask_uniforms.write(
                context,
                &self.mask_uniform_layout,
                "compositor-mask-union-uniform-buffer",
                &MaskUniformBuffer {
                    inverted: if *inverted { 1.0 } else { 0.0 },
                    _padding: [0.0; 3],
                },
            );
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compositor-mask-union-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: if index == 0 {
                            wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                        } else {
                            wgpu::LoadOp::Load
                        },
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
            render_pass.set_pipeline(mask_union_pipeline);
            render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            render_pass.set_bind_group(0, &mask_bind_group, &[]);
            render_pass.set_bind_group(1, mask_uniform_bind_group, &[]);
            render_pass.draw(0..6, 0..1);
        }
        for (texture, _) in prepared {
            self.texture_pool.release(&texture);
        }
        Ok(Some(target))
    }

    fn apply_masks(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        masks: &[crate::LayerMaskDescriptor],
        width: u32,
        height: u32,
    ) -> Result<Option<wgpu::Texture>, CompositorError> {
        let Some(union) = self.combine_masks(context, encoder, masks, width, height)? else {
            return Ok(None);
        };
        let output = self.apply_mask(context, encoder, source, &union, false, width, height);
        self.texture_pool.release(&union);
        Ok(Some(output))
    }

    fn composite_layer(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        scene: wgpu::Texture,
        layer: &wgpu::Texture,
        blend_mode: BlendMode,
        width: u32,
        height: u32,
    ) -> Result<wgpu::Texture, CompositorError> {
        if blend_mode == BlendMode::Normal {
            self.alpha_blend_onto(context, encoder, layer, &scene);
            Ok(scene)
        } else {
            self.blend_texture(context, encoder, &scene, layer, blend_mode, width, height)
        }
    }

    fn alpha_blend_onto(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        target: &wgpu::Texture,
    ) {
        self.blit_with_pipeline(
            context,
            encoder,
            source,
            target,
            &self.alpha_blend_pipeline,
            wgpu::LoadOp::Load,
        );
    }

    fn blit_with_pipeline(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        target: &wgpu::Texture,
        pipeline: &wgpu::RenderPipeline,
        load: wgpu::LoadOp<wgpu::Color>,
    ) {
        let source_view = source.create_view(&wgpu::TextureViewDescriptor::default());
        let target_view = target.create_view(&wgpu::TextureViewDescriptor::default());
        let source_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("compositor-alpha-blend-source-bind-group"),
                layout: context.texture_sampler_bind_group_layout(),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&source_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });

        {
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compositor-alpha-blend-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
            render_pass.set_pipeline(pipeline);
            render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            render_pass.set_bind_group(0, &source_bind_group, &[]);
            render_pass.draw(0..6, 0..1);
        }
    }

    fn blend_texture(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        base: &wgpu::Texture,
        layer: &wgpu::Texture,
        blend_mode: BlendMode,
        width: u32,
        height: u32,
    ) -> Result<wgpu::Texture, CompositorError> {
        let target =
            self.texture_pool
                .acquire(context, width, height, "compositor-blended-texture");
        let base_view = base.create_view(&wgpu::TextureViewDescriptor::default());
        let layer_view = layer.create_view(&wgpu::TextureViewDescriptor::default());
        let target_view = target.create_view(&wgpu::TextureViewDescriptor::default());
        let base_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("compositor-base-bind-group"),
                layout: context.texture_sampler_bind_group_layout(),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&base_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });
        let layer_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("compositor-layer-bind-group"),
                layout: context.texture_sampler_bind_group_layout(),
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&layer_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });
        let blend_pipeline = Self::get_or_init_blend_pipeline(
            &self.blend_pipeline,
            context,
            &self.fullscreen_shader,
            &self.blend_uniform_layout,
        );
        let blend_uniform_bind_group = self.blend_uniforms.write(
            context,
            &self.blend_uniform_layout,
            "compositor-blend-uniform-buffer",
            &BlendUniformBuffer {
                blend_mode: blend_mode.shader_code(),
                _padding: [0; 3],
            },
        );

        {
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("compositor-blend-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
            render_pass.set_pipeline(blend_pipeline);
            render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            render_pass.set_bind_group(0, &base_bind_group, &[]);
            render_pass.set_bind_group(1, &layer_bind_group, &[]);
            render_pass.set_bind_group(2, blend_uniform_bind_group, &[]);
            render_pass.draw(0..6, 0..1);
        }
        Ok(target)
    }

    fn blit_texture(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source: &wgpu::Texture,
        target: &wgpu::Texture,
    ) {
        self.blit_with_pipeline(
            context,
            encoder,
            source,
            target,
            &self.blit_pipeline,
            wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
        );
    }

    /// Encode + submit a downsampled RGBA readback of `scene` into
    /// `tap.readback_buffer`.
    ///
    /// Downsamples `scene` to `tap.width × tap.height` via a linear-sampler
    /// blit (reusing the workspace `blit.wgsl` shader — no new pipeline),
    /// then encodes a `copy_texture_to_buffer` into the caller-owned
    /// readback buffer, submits everything as one command buffer to the
    /// transfer queue, and returns.
    ///
    /// After this returns the caller MUST `map_async` the buffer to
    /// retrieve pixel bytes; the buffer will hold the previous frame's
    /// contents until then.
    ///
    /// # Errors
    ///
    /// Returns `CompositorError` only if internal encoder submission fails;
    /// in practice this call is infallible on a valid `GpuContext`.
    pub fn sample_scene_to_buffer(
        &mut self,
        context: &GpuContext,
        scene: &wgpu::Texture,
        tap: &ScopeTap<'_>,
    ) -> Result<(), CompositorError> {
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("compositor-scope-tap-encoder"),
                });

        // Downsample scene → tap-sized RGBA texture via linear-sampler blit.
        let downsample =
            self.output_pool
                .acquire(context, tap.width, tap.height, "scope-tap-downsample");
        let view = downsample.create_view(&wgpu::TextureViewDescriptor::default());
        context.encode_texture_blit_to_view(&mut encoder, scene, &view, "scope-tap-downsample");

        // Copy the downsampled texture into the caller-owned readback buffer.
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &downsample,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: tap.readback_buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(tap.padded_bytes_per_row),
                    rows_per_image: Some(tap.height),
                },
            },
            wgpu::Extent3d {
                width: tap.width,
                height: tap.height,
                depth_or_array_layers: 1,
            },
        );

        context.queue().submit([encoder.finish()]);
        self.output_pool.release(&downsample);
        Ok(())
    }
}

fn map_transition_pass(descriptor: &TransitionDescriptor) -> TransitionPass {
    TransitionPass {
        shader: descriptor.shader.clone(),
        progress: descriptor.progress,
        uniforms: descriptor.uniforms.clone(),
    }
}

#[cfg(test)]
mod direct_sdr_fast_path_tests {
    use super::*;

    #[test]
    fn single_opaque_video_layer_allocates_zero_hdr_or_output_pool_textures_and_transient_release_keeps_sources()
     {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut compositor = Compositor::new(&context);
        let source = context.create_render_texture(16, 16, "video-source");
        compositor.upsert_texture("video:export-frame:job:clip:frame".into(), source, 16, 16);

        let frame: FrameDescriptor = serde_json::from_value(serde_json::json!({
            "width": 16,
            "height": 16,
            "clear": { "color": [0.0, 0.0, 0.0, 1.0] },
            "time": 0.0,
            "items": [{
                "type": "layer",
                "textureId": "video:export-frame:job:clip:frame",
                "transform": {
                    "centerX": 8.0,
                    "centerY": 8.0,
                    "width": 16.0,
                    "height": 16.0,
                    "rotationDegrees": 0.0,
                    "flipX": false,
                    "flipY": false
                },
                "opacity": 1.0,
                "blendMode": "normal"
            }]
        }))
        .expect("frame");

        let target = context.create_render_texture(16, 16, "caller-export-target");
        let cmds = compositor
            .encode_frame_into_texture(&context, &frame, &target)
            .expect("direct encode");
        context.queue().submit([cmds]);
        assert_eq!(
            compositor.texture_pool.retained_count(),
            0,
            "single opaque video layer must not allocate RGBA16F intermediates"
        );
        assert_eq!(
            compositor.output_pool.retained_count(),
            0,
            "direct encode into caller target must not allocate pooled SDR output"
        );

        // Non-fast-path frame populates pools; `trim_transient_pools` drops them
        // without removing registered source textures.
        let general_frame: FrameDescriptor = serde_json::from_value(serde_json::json!({
            "width": 16,
            "height": 16,
            "clear": { "color": [0.0, 0.0, 0.0, 1.0] },
            "time": 0.0,
            "items": [{
                "type": "layer",
                "textureId": "video:export-frame:job:clip:frame",
                "transform": {
                    "centerX": 8.0,
                    "centerY": 8.0,
                    "width": 16.0,
                    "height": 16.0,
                    "rotationDegrees": 0.0,
                    "flipX": false,
                    "flipY": false
                },
                "opacity": 0.5,
                "blendMode": "normal"
            }]
        }))
        .expect("general frame");
        let _ = compositor
            .render_frame_to_texture(&context, &general_frame)
            .expect("general render");
        assert!(compositor.texture_pool.retained_count() > 0);
        assert!(compositor.output_pool.retained_count() > 0);

        compositor.trim_transient_pools();
        assert_eq!(compositor.texture_pool.retained_count(), 0);
        assert_eq!(compositor.output_pool.retained_count(), 0);
        assert!(
            compositor
                .reuse_texture("video:export-frame:job:clip:frame", 16, 16)
                .is_some(),
            "trim_transient_pools must preserve registered source textures"
        );
    }

    #[test]
    fn transition_between_two_effect_layers_does_not_alias_ping_pong_source_a() {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut compositor = Compositor::new(&context);

        let upload_solid = |compositor: &mut Compositor, id: &'static str, rgba: [u8; 4]| {
            let tex = context.create_render_texture(16, 16, id);
            let pixels = rgba.repeat(16 * 16);
            context.queue().write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &pixels,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(16 * 4),
                    rows_per_image: Some(16),
                },
                wgpu::Extent3d {
                    width: 16,
                    height: 16,
                    depth_or_array_layers: 1,
                },
            );
            compositor.upsert_texture(id.to_owned(), tex, 16, 16);
        };

        upload_solid(&mut compositor, "src-a-red", [255, 0, 0, 255]);
        upload_solid(&mut compositor, "src-b-blue", [0, 0, 255, 255]);

        let identity_pass = serde_json::json!({
            "shader": "effect-brightness",
            "uniforms": { "brightness": 0.0 }
        });

        for pass_count in [1usize, 2usize] {
            let passes: Vec<serde_json::Value> =
                (0..pass_count).map(|_| identity_pass.clone()).collect();
            let frame: FrameDescriptor = serde_json::from_value(serde_json::json!({
                "width": 16,
                "height": 16,
                "clear": { "color": [0.0, 0.0, 0.0, 1.0] },
                "time": 0.0,
                "items": [{
                    "type": "transition",
                    "shader": "transition-fade",
                    "progress": 0.0,
                    "uniforms": {},
                    "layerA": {
                        "textureId": "src-a-red",
                        "transform": {
                            "centerX": 8.0, "centerY": 8.0,
                            "width": 16.0, "height": 16.0,
                            "rotationDegrees": 0.0,
                            "flipX": false, "flipY": false
                        },
                        "opacity": 1.0,
                        "blendMode": "normal",
                        "effectPassGroups": [passes]
                    },
                    "layerB": {
                        "textureId": "src-b-blue",
                        "transform": {
                            "centerX": 8.0, "centerY": 8.0,
                            "width": 16.0, "height": 16.0,
                            "rotationDegrees": 0.0,
                            "flipX": false, "flipY": false
                        },
                        "opacity": 1.0,
                        "blendMode": "normal",
                        "effectPassGroups": [passes]
                    }
                }]
            }))
            .expect("transition frame");

            let rendered = compositor
                .render_frame_to_texture(&context, &frame)
                .expect("render transition");
            let bytes_per_row = 256u32; // 16 * 4 = 64, aligned up to 256 for wgpu copy_texture_to_buffer
            let readback = context.device().create_buffer(&wgpu::BufferDescriptor {
                label: Some("transition-test-readback"),
                size: (bytes_per_row * 16) as u64,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
            let mut encoder =
                context
                    .device()
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("transition-test-readback-encoder"),
                    });
            encoder.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &rendered,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &readback,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(bytes_per_row),
                        rows_per_image: Some(16),
                    },
                },
                wgpu::Extent3d {
                    width: 16,
                    height: 16,
                    depth_or_array_layers: 1,
                },
            );
            context.queue().submit([encoder.finish()]);
            let slice = readback.slice(..);
            let (tx, rx) = std::sync::mpsc::channel();
            slice.map_async(wgpu::MapMode::Read, move |res| {
                let _ = tx.send(res);
            });
            context
                .device()
                .poll(wgpu::PollType::wait_indefinitely())
                .expect("poll readback");
            rx.recv().expect("map callback").expect("map ok");
            let mapped = slice.get_mapped_range();
            let mut rgba = Vec::with_capacity(16 * 16 * 4);
            for y in 0..16usize {
                let start = y * bytes_per_row as usize;
                rgba.extend_from_slice(&mapped[start..start + 16 * 4]);
            }
            drop(mapped);
            readback.unmap();
            // At progress = 0.0, transition-fade must preserve layerA (red)
            // rather than aliasing layerB (blue) via effects ping-pong.
            let center = (8 * 16 + 8) * 4;
            assert!(
                rgba[center] > 200 && rgba[center + 2] < 30,
                "pass_count={pass_count}: expected red from layerA at progress=0.0, got {:?}",
                &rgba[center..center + 4]
            );
        }
    }

    #[test]
    fn fused_prepare_into_present_executes_single_submission_sweeps_transients_and_distinguishes_prepare_errors()
     {
        let Ok(context) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let mut compositor = Compositor::new(&context);
        compositor
            .register_plugin_shader_program(
                &context,
                &serde_json::from_value(serde_json::json!({
                    "id": "test-fused-compute-fill",
                    "stage": "compute",
                    "entryPoint": "main",
                    "bindings": [
                        { "group": 0, "binding": 0, "kind": "storage", "readOnly": true },
                        { "group": 0, "binding": 1, "kind": "storage", "readOnly": false }
                    ],
                    "wgslSource": "
                        @group(0) @binding(0) var<storage, read> src_vals: array<f32>;
                        @group(0) @binding(1) var<storage, read_write> dst_vals: array<f32>;
                        @compute @workgroup_size(1)
                        fn main() {
                            dst_vals[0] = dst_vals[0] + src_vals[0];
                        }
                    "
                }))
                .expect("compute shader signature"),
            )
            .expect("register compute shader");

        let source = context.create_render_texture(16, 16, "video-source");
        compositor.upsert_texture("video:clip:frame:0".into(), source, 16, 16);
        let target = context.create_render_texture(16, 16, "present-target");

        let frame: FrameDescriptor = serde_json::from_value(serde_json::json!({
            "width": 16,
            "height": 16,
            "clear": { "color": [0.0, 0.0, 0.0, 1.0] },
            "time": 0.0,
            "items": [{
                "type": "layer",
                "textureId": "video:clip:frame:0",
                "transform": {
                    "centerX": 8.0,
                    "centerY": 8.0,
                    "width": 16.0,
                    "height": 16.0,
                    "rotationDegrees": 0.0,
                    "flipX": false,
                    "flipY": false
                },
                "opacity": 1.0,
                "blendMode": "normal"
            }]
        }))
        .expect("frame");

        let make_prepare = |source_id: &str, value: f32| -> crate::ProgramPassSubmission {
            serde_json::from_value(serde_json::json!({
                "instanceKey": "occ",
                "frameIndex": 1,
                "sourceTextureId": source_id,
                "sourceWidth": 16,
                "sourceHeight": 16,
                "passes": [{
                    "op": "compute",
                    "shader": "test-fused-compute-fill",
                    "namespace": "fused-ns",
                    "dispatch": [1, 1, 1],
                    "resources": [
                        {
                            "kind": "buffer",
                            "id": "persistent-acc",
                            "sizeBytes": 16,
                            "persistent": true,
                            "zeroInitialize": true
                        },
                        {
                            "kind": "buffer",
                            "id": "scratch-temp",
                            "sizeBytes": 16,
                            "persistent": false,
                            "zeroInitialize": true
                        }
                    ],
                    "storage": [
                        {
                            "group": 0,
                            "binding": 0,
                            "buffer": { "kind": "inline", "data": [value, 0.0, 0.0, 0.0] }
                        },
                        {
                            "group": 0,
                            "binding": 1,
                            "buffer": { "kind": "named", "id": "persistent-acc" }
                        }
                    ]
                }]
            }))
            .expect("prepare submission")
        };

        // Two back-to-back prepare submissions with distinct inline storage payloads
        // must not alias offset 0 in EffectPipeline's storage arena, and transient
        // prepare scratch must be swept after the frame while persistent state survives.
        let submissions = [
            make_prepare("video:clip:frame:0", 10.0),
            make_prepare("video:clip:frame:0", 25.0),
        ];
        let commands = compositor
            .encode_frame_into_present_texture_with_prepare(&context, &submissions, &frame, &target)
            .expect("fused encode");
        context.queue().submit([commands]);
        assert_eq!(compositor.program_resource_counts(), (0, 1));

        let read_submission: crate::ProgramPassSubmission =
            serde_json::from_value(serde_json::json!({
                "instanceKey": "occ",
                "frameIndex": 2,
                "sourceTextureId": "video:clip:frame:0",
                "sourceWidth": 16,
                "sourceHeight": 16,
                "passes": [{
                    "op": "readback",
                    "shader": "",
                    "namespace": "fused-ns",
                    "readback": {
                        "id": "acc",
                        "source": { "kind": "named", "id": "persistent-acc" },
                        "size": 4
                    }
                }]
            }))
            .expect("readback submission");
        let readbacks = compositor
            .run_program_passes(&context, &read_submission)
            .expect("readback");
        assert_eq!(readbacks.len(), 1);
        assert_eq!(
            f32::from_le_bytes(readbacks[0].bytes[..4].try_into().expect("4 bytes")),
            35.0
        );

        // Prepare failure returns PresentEncodeError::Prepare, distinct from Render.
        let bad_prepare = [make_prepare("missing-prepare-source", 1.0)];
        let prepare_err = compositor
            .encode_frame_into_present_texture_with_prepare(&context, &bad_prepare, &frame, &target)
            .expect_err("missing prepare source must fail");
        assert!(matches!(
            prepare_err,
            PresentEncodeError::Prepare(CompositorError::MissingTexture { .. })
        ));

        let mut bad_render_frame = frame.clone();
        if let FrameItemDescriptor::Layer(layer) = &mut bad_render_frame.items[0] {
            layer.texture_id = "missing-render-layer".into();
        }
        let render_err = compositor
            .encode_frame_into_present_texture_with_prepare(
                &context,
                &[],
                &bad_render_frame,
                &target,
            )
            .expect_err("missing render texture must fail");
        assert!(matches!(
            render_err,
            PresentEncodeError::Render(CompositorError::MissingTexture { .. })
        ));
    }
}
