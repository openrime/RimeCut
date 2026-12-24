use std::collections::HashMap;

use bytemuck::{Pod, Zeroable};
use gpu::{FULLSCREEN_SHADER_SOURCE, GpuContext};
use thiserror::Error;

use crate::{
    BindingDecl, BindingKind, EffectBindingData, EffectPass, ShaderSignature, ShaderStage,
    UniformValue, parse_cube,
};

const GAUSSIAN_BLUR_SHADER_ID: &str = "gaussian-blur";
const GAUSSIAN_BLUR_SHADER_SOURCE: &str = include_str!("shaders/gaussian_blur.wgsl");
const BAD_TV_SHADER_SOURCE: &str = include_str!("shaders/bad_tv.wgsl");
const BLEACH_BYPASS_SHADER_SOURCE: &str = include_str!("shaders/bleach_bypass.wgsl");
const BRIGHTNESS_SHADER_SOURCE: &str = include_str!("shaders/brightness.wgsl");
const BUMP_DISTORTION_SHADER_SOURCE: &str = include_str!("shaders/bump_distortion.wgsl");
const CHANNEL_SLIDE_SHADER_SOURCE: &str = include_str!("shaders/channel_slide.wgsl");
const CMYK_HALFTONE_SHADER_SOURCE: &str = include_str!("shaders/cmyk_halftone.wgsl");
const COLOR_ADJUST_SHADER_SOURCE: &str = include_str!("shaders/color_adjust.wgsl");
const COLOR_CONTROLS_SHADER_SOURCE: &str = include_str!("shaders/color_controls.wgsl");
const COLOR_INVERT_SHADER_SOURCE: &str = include_str!("shaders/color_invert.wgsl");
const COLOR_MONOCHROME_SHADER_SOURCE: &str = include_str!("shaders/color_monochrome.wgsl");
const COLOR_POSTERIZE_SHADER_SOURCE: &str = include_str!("shaders/color_posterize.wgsl");
const CONVERGENCE_SHADER_SOURCE: &str = include_str!("shaders/convergence.wgsl");
const CROSSHATCH_SHADER_SOURCE: &str = include_str!("shaders/crosshatch.wgsl");
const CRT_MASK_SHADER_SOURCE: &str = include_str!("shaders/crt_mask.wgsl");
const DITHER_BAYER_SHADER_SOURCE: &str = include_str!("shaders/dither_bayer.wgsl");
const DOUBLE_VISION_SHADER_SOURCE: &str = include_str!("shaders/double_vision.wgsl");
const EXPOSURE_ADJUST_SHADER_SOURCE: &str = include_str!("shaders/exposure_adjust.wgsl");
const FALSE_COLOR_SHADER_SOURCE: &str = include_str!("shaders/false_color.wgsl");
const FROSTED_GLASS_SHADER_SOURCE: &str = include_str!("shaders/frosted_glass.wgsl");
const GAMMA_CORRECTION_SHADER_SOURCE: &str = include_str!("shaders/gamma_correction.wgsl");
const HATCH_BLUR_SHADER_SOURCE: &str = include_str!("shaders/hatch_blur.wgsl");
const KALEIDOSCOPE_SHADER_SOURCE: &str = include_str!("shaders/kaleidoscope.wgsl");
const MIRROR_SHADER_SOURCE: &str = include_str!("shaders/mirror.wgsl");
const PIXELLATE_SHADER_SOURCE: &str = include_str!("shaders/pixellate.wgsl");
const POSTERIZE_SHADER_SOURCE: &str = include_str!("shaders/posterize.wgsl");
const RGB_HALFTONE_SHADER_SOURCE: &str = include_str!("shaders/rgb_halftone.wgsl");
const RIPPLES_SHADER_SOURCE: &str = include_str!("shaders/ripples.wgsl");
const SEPIA_SHADER_SOURCE: &str = include_str!("shaders/sepia.wgsl");
const SHOCKWAVE_SHADER_SOURCE: &str = include_str!("shaders/shockwave.wgsl");
const SOLARIZE_SHADER_SOURCE: &str = include_str!("shaders/solarize.wgsl");
const TECHNICOLOR_SHADER_SOURCE: &str = include_str!("shaders/technicolor.wgsl");
const TOON_SHADER_SOURCE: &str = include_str!("shaders/toon.wgsl");
const TWIRL_SHADER_SOURCE: &str = include_str!("shaders/twirl.wgsl");
const VHS_GLITCH_SHADER_SOURCE: &str = include_str!("shaders/vhs_glitch.wgsl");
const VIBRANCE_SHADER_SOURCE: &str = include_str!("shaders/vibrance.wgsl");
const VIGNETTE_SHADER_SOURCE: &str = include_str!("shaders/vignette.wgsl");
const ASCII_ART_SHADER_SOURCE: &str = include_str!("shaders/ascii_art.wgsl");
const BULGE_SHADER_SOURCE: &str = include_str!("shaders/bulge.wgsl");
const CHROMATIC_ABERRATION_SHADER_SOURCE: &str = include_str!("shaders/chromatic_aberration.wgsl");
const DATA_GLITCH_SHADER_SOURCE: &str = include_str!("shaders/data_glitch.wgsl");
const DIRECTIONAL_BLUR_SHADER_SOURCE: &str = include_str!("shaders/directional_blur.wgsl");
const DOT_SCREEN_SHADER_SOURCE: &str = include_str!("shaders/dot_screen.wgsl");
const EMBOSS_SHADER_SOURCE: &str = include_str!("shaders/emboss.wgsl");
const FILM_GRAIN_SHADER_SOURCE: &str = include_str!("shaders/film_grain.wgsl");
const GLITCH_ANALOG_SHADER_SOURCE: &str = include_str!("shaders/glitch_analog.wgsl");
const HALFTONE_SHADER_SOURCE: &str = include_str!("shaders/halftone.wgsl");
const HUE_SATURATION_SHADER_SOURCE: &str = include_str!("shaders/hue_saturation.wgsl");
const LEVELS_SHADER_SOURCE: &str = include_str!("shaders/levels.wgsl");
const LINE_SCREEN_SHADER_SOURCE: &str = include_str!("shaders/line_screen.wgsl");
const PINCH_SHADER_SOURCE: &str = include_str!("shaders/pinch.wgsl");
const RGB_SHIFT_SHADER_SOURCE: &str = include_str!("shaders/rgb_shift.wgsl");
const SHARPEN_SHADER_SOURCE: &str = include_str!("shaders/sharpen.wgsl");
const UNSHARP_MASK_SHADER_SOURCE: &str = include_str!("shaders/unsharp_mask.wgsl");
const ZOOM_BLUR_SHADER_SOURCE: &str = include_str!("shaders/zoom_blur.wgsl");
const BILATERAL_DENOISE_SHADER_SOURCE: &str = include_str!("shaders/bilateral_denoise.wgsl");
const FIBONACCI_BOKEH_SHADER_SOURCE: &str = include_str!("shaders/fibonacci_bokeh.wgsl");
const KUWAHARA_SHADER_SOURCE: &str = include_str!("shaders/kuwahara.wgsl");
const SMART_DENOISE_SHADER_SOURCE: &str = include_str!("shaders/smart_denoise.wgsl");
const TONEMAP_ACES_SHADER_SOURCE: &str = include_str!("shaders/tonemap_aces.wgsl");
const TONEMAP_REINHARD_SHADER_SOURCE: &str = include_str!("shaders/tonemap_reinhard.wgsl");
const LUT_SHADER_SOURCE: &str = include_str!("shaders/lut.wgsl");
const LUT_3D_SHADER_SOURCE: &str = include_str!("shaders/lut_3d.wgsl");

pub struct PreparedComputeDispatch {
    pipeline: wgpu::ComputePipeline,
    bind_groups: Vec<wgpu::BindGroup>,
    dispatch: [u32; 3],
}

impl PreparedComputeDispatch {
    pub fn record<'a>(&'a self, compute_pass: &mut wgpu::ComputePass<'a>) {
        compute_pass.set_pipeline(&self.pipeline);
        for (index, bind_group) in self.bind_groups.iter().enumerate() {
            compute_pass.set_bind_group(index as u32, bind_group, &[]);
        }
        compute_pass.dispatch_workgroups(self.dispatch[0], self.dispatch[1], self.dispatch[2]);
    }
}

pub struct ApplyEffectsOptions<'a> {
    pub source: &'a wgpu::Texture,
    pub aux_textures: &'a [Option<&'a wgpu::Texture>],
    pub aux_textures_2: &'a [Option<&'a wgpu::Texture>],
    pub aux_storage_buffers: &'a [Option<&'a wgpu::Buffer>],
    pub width: u32,
    pub height: u32,
    pub passes: &'a [EffectPass],
    pub time: f32,
}

struct PingPongCache {
    textures: [wgpu::Texture; 2],
    views: [wgpu::TextureView; 2],
    bind_groups: [wgpu::BindGroup; 2],
    width: u32,
    height: u32,
}

/// Byte alignment required by the platform's `min_uniform_buffer_offset_alignment`
/// (we conservatively hardcode the widest ABI value — 256 on desktop / WebGPU;
/// checked against `context.device().limits().min_uniform_buffer_offset_alignment`
/// in `begin_frame`).
const UNIFORM_ALIGN: u64 = 256;
/// Same for storage buffer dynamic offsets.
const STORAGE_ALIGN: u64 = 256;

struct Lut3dGpuAsset {
    _table_texture: wgpu::Texture,
    _shaper_texture: wgpu::Texture,
    table_bind_group: wgpu::BindGroup,
    shaper_bind_group: wgpu::BindGroup,
    size: usize,
    shaper_size: usize,
    domain_min: [f32; 3],
    domain_max: [f32; 3],
}

pub struct EffectPipeline {
    #[allow(dead_code)]
    uniform_bind_group_layout: wgpu::BindGroupLayout,
    texture_sampler_bind_group_layout: wgpu::BindGroupLayout,
    aux_texture_bind_group_layout: wgpu::BindGroupLayout,
    lut_3d_bind_group_layout: wgpu::BindGroupLayout,
    lut_shaper_bind_group_layout: wgpu::BindGroupLayout,
    aux_storage_bind_group_layout: wgpu::BindGroupLayout,
    linear_sampler: wgpu::Sampler,
    vertex_module: wgpu::ShaderModule,
    pipeline_layout: wgpu::PipelineLayout,
    pipeline_layout_with_aux: wgpu::PipelineLayout,
    pipeline_layout_with_two_aux: wgpu::PipelineLayout,
    pipeline_layout_with_aux_storage: wgpu::PipelineLayout,
    pipeline_layout_with_lut3d: wgpu::PipelineLayout,
    pipelines: HashMap<String, wgpu::RenderPipeline>,
    deferred_shaders: HashMap<String, String>,
    lut3d_shaders: std::collections::HashSet<String>,
    lut3d_assets: HashMap<String, Lut3dGpuAsset>,
    aux_requiring_shaders: std::collections::HashSet<String>,
    two_aux_requiring_shaders: std::collections::HashSet<String>,
    aux_storage_requiring_shaders: std::collections::HashSet<String>,
    ping_pong: Option<PingPongCache>,
    uniform_buffer: wgpu::Buffer,
    /// Total bytes of `uniform_buffer`. Grows on demand via
    /// `ensure_uniform_capacity`; never shrinks (workloads oscillate cheaply,
    /// and holding memory is fine — worst case is a large project after a
    /// once-only spike).
    uniform_capacity: u64,
    storage_buffer: wgpu::Buffer,
    storage_capacity: u64,
    /// Whether this adapter exposes shader storage-buffer bindings at all.
    /// Some Android WebView adapters report zero while still supporting
    /// ordinary uniform-buffer effects.
    supports_storage_buffers: bool,
    /// Rolling byte offset into `uniform_buffer` for the current frame. Reset
    /// to 0 by [`begin_frame`]. Advanced by each `apply_with_encoder` call so
    /// the pre-transform pass and the post-transform effect pass of the same
    /// layer land at DIFFERENT offsets. Before this cursor existed both passes
    /// wrote at offset 0; `queue.write_buffer` is staged (last write wins)
    /// so the pre-transform pass silently read the effect pass's uniforms.
    uniform_cursor: u64,
    /// Same idea for the storage buffer (panorama calibration, gyro stab
    /// per-frame transforms, anything else bound via `f32_storage`).
    storage_cursor: u64,
    fallback_aux_bind_group: wgpu::BindGroup,
    /// The 1×1 texture behind `fallback_aux_bind_group`, kept for the
    /// program pass path which binds raw texture values instead of bind groups.
    fallback_aux_texture: wgpu::Texture,
    /// Declarative program shaders (fragment + compute) keyed by id. This is
    /// the single registry both Direct and any other provider register into.
    program_shaders: HashMap<String, ProgramShader>,
    /// Compiled WGSL modules shared across multi-entry-point program shaders.
    program_shader_modules: HashMap<String, wgpu::ShaderModule>,
}

/// A host-owned pipeline built from a [`ShaderSignature`].
struct ProgramShader {
    stage: ShaderStage,
    entry_point: String,
    wgsl_source: String,
    bindings: Vec<BindingDecl>,
    bind_group_layouts: Vec<wgpu::BindGroupLayout>,
    layout: wgpu::PipelineLayout,
    module: wgpu::ShaderModule,
    compute: Option<wgpu::ComputePipeline>,
    render_by_format: HashMap<(wgpu::TextureFormat, bool), wgpu::RenderPipeline>,
}

/// A caller-resolved value for one declared texture-or-buffer binding.
pub struct ProgramBindingValue<'a> {
    pub group: u32,
    pub binding: u32,
    pub texture: Option<&'a wgpu::Texture>,
    pub buffer: Option<&'a wgpu::Buffer>,
    pub buffer_offset: u64,
    pub buffer_size: Option<wgpu::BufferSize>,
}

impl<'a> ProgramBindingValue<'a> {
    pub fn texture(group: u32, binding: u32, texture: &'a wgpu::Texture) -> Self {
        Self {
            group,
            binding,
            texture: Some(texture),
            buffer: None,
            buffer_offset: 0,
            buffer_size: None,
        }
    }

    pub fn buffer(group: u32, binding: u32, buffer: &'a wgpu::Buffer) -> Self {
        Self {
            group,
            binding,
            texture: None,
            buffer: Some(buffer),
            buffer_offset: 0,
            buffer_size: None,
        }
    }

    pub fn buffer_window(
        group: u32,
        binding: u32,
        buffer: &'a wgpu::Buffer,
        offset: u64,
        size: u64,
    ) -> Self {
        Self {
            buffer_offset: offset,
            buffer_size: wgpu::BufferSize::new(size),
            ..Self::buffer(group, binding, buffer)
        }
    }

    fn buffer_binding(&self) -> Option<wgpu::BindingResource<'a>> {
        self.buffer.map(|buffer| {
            wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                buffer,
                offset: self.buffer_offset,
                size: self.buffer_size,
            })
        })
    }
}

#[derive(Debug, Error)]
pub enum EffectsError {
    #[error("At least one effect pass is required")]
    MissingEffectPasses,
    #[error("Unknown effect shader '{shader}'")]
    UnknownEffectShader { shader: String },
    #[error("effect shader is missing its auxiliary storage buffer")]
    MissingAuxStorageBuffer,
    #[error("PNG LUT effect is missing its 2D texture")]
    MissingLut2dTexture,
    #[error("cube LUT asset '{id}' is not registered")]
    MissingLut3dAsset { id: String },
    #[error("invalid cube LUT asset: {0}")]
    InvalidLut3dAsset(String),
    #[error("cube LUT size {size} exceeds the adapter 3D texture limit {limit}")]
    Lut3dSizeUnsupported { size: u32, limit: u32 },
    #[error("Unknown program shader '{shader}'")]
    UnknownProgramShader { shader: String },
    #[error(
        "Program shader '{shader}' has no declared binding at group({group}) binding({binding})"
    )]
    MissingProgramBinding {
        shader: String,
        group: u32,
        binding: u32,
    },
    #[error(
        "Program pass is missing the value for declared binding '{shader}' group({group}) binding({binding})"
    )]
    MissingProgramValue {
        shader: String,
        group: u32,
        binding: u32,
    },
    #[error("Invalid program pass: {0}")]
    InvalidProgramPass(String),
    #[error(
        "Compute shader '{shader}' requires storage-buffer support, which this adapter does not expose"
    )]
    ComputeUnsupported { shader: String },
}

fn aux_storage_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only: true },
            has_dynamic_offset: false,
            min_binding_size: wgpu::BufferSize::new(32),
        },
        count: None,
    }
}

fn supports_storage_buffers(limits: &wgpu::Limits) -> bool {
    limits.max_storage_buffers_per_shader_stage > 0
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct EffectUniformBuffer {
    resolution: [f32; 2],
    time: f32,
    _pad: f32,
    params: [f32; 40],
}

impl EffectPipeline {
    pub fn new(context: &GpuContext) -> Self {
        let device = context.device();
        let limits = device.limits();
        let supports_storage_buffers = supports_storage_buffers(&limits);

        let mut uniform_bind_group_entries = vec![wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: true,
                min_binding_size: wgpu::BufferSize::new(
                    std::mem::size_of::<EffectUniformBuffer>() as u64
                ),
            },
            count: None,
        }];
        if supports_storage_buffers {
            uniform_bind_group_entries.push(wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: true,
                    min_binding_size: wgpu::BufferSize::new(4),
                },
                count: None,
            });
        }

        let uniform_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("effects-uniform-bind-group-layout"),
                entries: &uniform_bind_group_entries,
            });

        let vertex_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("effects-fullscreen-shader"),
            source: wgpu::ShaderSource::Wgsl(FULLSCREEN_SHADER_SOURCE.into()),
        });

        let texture_sampler_bind_group_layout = context.texture_sampler_bind_group_layout().clone();
        let linear_sampler = context.linear_sampler().clone();

        let aux_texture_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("effects-aux-texture-bind-group-layout"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            view_dimension: wgpu::TextureViewDimension::D2,
                            multisampled: false,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        count: None,
                    },
                ],
            });
        let lut_3d_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("effects-lut-3d-bind-group-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D3,
                        multisampled: false,
                    },
                    count: None,
                }],
            });
        let lut_shaper_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("effects-lut-shaper-bind-group-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                }],
            });
        let aux_storage_bind_group_entries = if supports_storage_buffers {
            vec![aux_storage_entry(0)]
        } else {
            Vec::new()
        };
        let aux_storage_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("effects-aux-storage-bind-group-layout"),
                entries: &aux_storage_bind_group_entries,
            });

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("effects-pipeline-layout"),
            bind_group_layouts: &[
                Some(&texture_sampler_bind_group_layout),
                Some(&uniform_bind_group_layout),
            ],
            immediate_size: 0,
        });

        let pipeline_layout_with_aux =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("effects-pipeline-layout-with-aux"),
                bind_group_layouts: &[
                    Some(&texture_sampler_bind_group_layout),
                    Some(&uniform_bind_group_layout),
                    Some(&aux_texture_bind_group_layout),
                ],
                immediate_size: 0,
            });
        let pipeline_layout_with_two_aux =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("effects-pipeline-layout-with-two-aux"),
                bind_group_layouts: &[
                    Some(&texture_sampler_bind_group_layout),
                    Some(&uniform_bind_group_layout),
                    Some(&aux_texture_bind_group_layout),
                    Some(&aux_texture_bind_group_layout),
                ],
                immediate_size: 0,
            });
        let pipeline_layout_with_aux_storage =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("effects-pipeline-layout-with-aux-storage"),
                bind_group_layouts: &[
                    Some(&texture_sampler_bind_group_layout),
                    Some(&uniform_bind_group_layout),
                    Some(&aux_texture_bind_group_layout),
                    Some(&aux_storage_bind_group_layout),
                ],
                immediate_size: 0,
            });
        let pipeline_layout_with_lut3d =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("effects-pipeline-layout-with-lut3d"),
                bind_group_layouts: &[
                    Some(&texture_sampler_bind_group_layout),
                    Some(&uniform_bind_group_layout),
                    Some(&lut_3d_bind_group_layout),
                    Some(&lut_shaper_bind_group_layout),
                ],
                immediate_size: 0,
            });

        // Initial capacity holds one pass; grows on demand via
        // `ensure_uniform_capacity` / `ensure_storage_capacity`. Bind groups
        // are created per-`apply_with_encoder` call so a mid-frame resize
        // never invalidates a bind_group already recorded into an encoder.
        let uniform_capacity = UNIFORM_ALIGN;
        let uniform_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("effects-uniform-buffer"),
            size: uniform_capacity,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let storage_capacity = STORAGE_ALIGN;
        let storage_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("effects-storage-buffer"),
            size: storage_capacity,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let fallback_aux_texture = context.create_render_texture(1, 1, "effects-fallback-aux");
        let fallback_aux_view =
            fallback_aux_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let fallback_aux_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("effects-fallback-aux-bind-group"),
            layout: &aux_texture_bind_group_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&fallback_aux_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&linear_sampler),
                },
            ],
        });

        let mut aux_requiring_shaders = std::collections::HashSet::new();
        aux_requiring_shaders.insert("effect-lut".to_string());
        let mut lut3d_shaders = std::collections::HashSet::new();
        lut3d_shaders.insert("effect-lut-3d".to_string());

        Self {
            uniform_bind_group_layout,
            texture_sampler_bind_group_layout,
            aux_texture_bind_group_layout,
            aux_storage_bind_group_layout,
            linear_sampler,
            vertex_module,
            pipeline_layout,
            pipeline_layout_with_aux,
            pipeline_layout_with_two_aux,
            lut_3d_bind_group_layout,
            lut_shaper_bind_group_layout,
            pipeline_layout_with_aux_storage,
            pipelines: HashMap::new(),
            deferred_shaders: HashMap::new(),
            aux_requiring_shaders,
            two_aux_requiring_shaders: std::collections::HashSet::new(),
            aux_storage_requiring_shaders: std::collections::HashSet::new(),
            ping_pong: None,
            pipeline_layout_with_lut3d,
            uniform_buffer,
            lut3d_shaders,
            lut3d_assets: HashMap::new(),
            uniform_capacity,
            storage_buffer,
            storage_capacity,
            supports_storage_buffers,
            uniform_cursor: 0,
            storage_cursor: 0,
            fallback_aux_bind_group,
            fallback_aux_texture,
            program_shaders: HashMap::new(),
            program_shader_modules: HashMap::new(),
        }
    }

    /// Reset per-frame cursors. **Must be called by the compositor at the
    /// top of every `render_frame`** so pass offsets start fresh; without
    /// this, multi-frame accumulation would eventually overflow the buffer
    /// even under a normal workload.
    pub fn begin_frame(&mut self) {
        self.uniform_cursor = 0;
        self.storage_cursor = 0;
    }

    /// Ensure `uniform_buffer` has at least `required` bytes. Grows by
    /// doubling so amortised cost stays O(1). Never shrinks. Bind groups
    /// referencing the old buffer stay valid because wgpu holds an internal
    /// Arc — the old buffer lives until the GPU drops the last reference.
    fn ensure_uniform_capacity(&mut self, device: &wgpu::Device, required: u64) {
        if required <= self.uniform_capacity {
            return;
        }
        let mut new_capacity = self.uniform_capacity.max(UNIFORM_ALIGN);
        while new_capacity < required {
            new_capacity *= 2;
        }
        self.uniform_capacity = new_capacity;
        self.uniform_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("effects-uniform-buffer"),
            size: new_capacity,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
    }

    /// Same as `ensure_uniform_capacity` for the storage buffer.
    fn ensure_storage_capacity(&mut self, device: &wgpu::Device, required: u64) {
        if required <= self.storage_capacity {
            return;
        }
        let mut new_capacity = self.storage_capacity.max(STORAGE_ALIGN);
        while new_capacity < required {
            new_capacity *= 2;
        }
        self.storage_capacity = new_capacity;
        self.storage_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("effects-storage-buffer"),
            size: new_capacity,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
    }

    /// Build a bind group over the CURRENT `uniform_buffer` / `storage_buffer`
    /// with the specified storage binding window. Called once per
    /// `apply_with_encoder` invocation — never cached — so mid-frame buffer
    /// re-creations never leave a stale bind_group recorded in an encoder.
    ///
    /// `storage_binding_size` sizes the `<storage>` binding window; a
    /// non-zero value is required by the WGSL layout even when no pass in
    /// this call actually uses storage, hence the `.max(STORAGE_ALIGN)`.
    fn build_pass_bind_group(
        &self,
        device: &wgpu::Device,
        storage_binding_size: u64,
    ) -> wgpu::BindGroup {
        let mut entries = vec![wgpu::BindGroupEntry {
            binding: 0,
            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                buffer: &self.uniform_buffer,
                offset: 0,
                size: wgpu::BufferSize::new(std::mem::size_of::<EffectUniformBuffer>() as u64),
            }),
        }];
        if self.supports_storage_buffers {
            entries.push(wgpu::BindGroupEntry {
                binding: 1,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &self.storage_buffer,
                    offset: 0,
                    size: wgpu::BufferSize::new(storage_binding_size.max(STORAGE_ALIGN)),
                }),
            });
        }
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("effects-uniform-bind-group"),
            layout: &self.uniform_bind_group_layout,
            entries: &entries,
        })
    }

    /// Reserve storage-buffer space for `passes` starting at the current
    /// `storage_cursor`, write each pass's storage payload (if any), and
    /// return the byte offset of each pass (suitable for use as a wgpu
    /// dynamic offset — hence `u32`).
    ///
    /// Uses one common `binding_size` per call (the largest payload in this
    /// call, aligned to `STORAGE_ALIGN`) so a single dynamic-offset stride
    /// walks every pass — matches the WGSL binding layout, which fixes the
    /// storage binding window at bind-group creation time.
    ///
    /// Advances `storage_cursor` for the next call's reservation.
    fn prepare_storage(&mut self, context: &GpuContext, passes: &[EffectPass]) -> (Vec<u32>, u64) {
        if !self.supports_storage_buffers {
            return (vec![0; passes.len()], 0);
        }
        let binding_size = passes
            .iter()
            .filter_map(collect_storage_data)
            .map(|data| (data.len() * 4).max(4) as u64)
            .max()
            .unwrap_or(4)
            .div_ceil(STORAGE_ALIGN)
            * STORAGE_ALIGN;
        let required_total = self.storage_cursor + binding_size * passes.len().max(1) as u64;
        self.ensure_storage_capacity(context.device(), required_total);

        let base = self.storage_cursor;
        let offsets: Vec<u32> = (0..passes.len())
            .map(|index| (base + index as u64 * binding_size) as u32)
            .collect();
        for (index, pass) in passes.iter().enumerate() {
            if let Some(data) = collect_storage_data(pass) {
                context.queue().write_buffer(
                    &self.storage_buffer,
                    offsets[index] as u64,
                    bytemuck::cast_slice(data),
                );
            }
        }
        self.storage_cursor += binding_size * passes.len() as u64;
        (offsets, binding_size)
    }

    /// Records a standard effect shader to compile on first execution rather
    /// than during GPU initialization.
    pub fn register_deferred_shader(&mut self, id: &str, wgsl_source: &str) {
        self.pipelines.remove(id);
        self.deferred_shaders
            .insert(id.to_string(), wgsl_source.to_string());
    }

    fn ensure_builtin_pipeline(&mut self, context: &GpuContext, id: &str) {
        if self.pipelines.contains_key(id) {
            return;
        }
        if let Some(source) = self.deferred_shaders.get(id).cloned() {
            self.register_shader(context, id, &source);
            return;
        }
        let Some((kind, source)) = builtin_effect_spec(id) else {
            return;
        };
        match kind {
            BuiltinEffectKind::Standard => self.register_shader(context, id, source),
            BuiltinEffectKind::WithAux => self.register_shader_with_aux(context, id, source),
            BuiltinEffectKind::WithLut3d => self.register_shader_with_lut3d(context, id, source),
        }
    }

    pub fn register_shader(&mut self, context: &GpuContext, id: &str, wgsl_source: &str) {
        let device = context.device();
        let fragment_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(&format!("effects-{id}-shader")),
            source: wgpu::ShaderSource::Wgsl(wgsl_source.into()),
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(&format!("effects-{id}-pipeline")),
            layout: Some(&self.pipeline_layout),
            vertex: wgpu::VertexState {
                module: &self.vertex_module,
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
                module: &fragment_module,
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
        self.pipelines.insert(id.to_string(), pipeline);
    }

    pub fn register_shader_with_aux(&mut self, context: &GpuContext, id: &str, wgsl_source: &str) {
        let device = context.device();
        let fragment_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(&format!("effects-{id}-aux-shader")),
            source: wgpu::ShaderSource::Wgsl(wgsl_source.into()),
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(&format!("effects-{id}-aux-pipeline")),
            layout: Some(&self.pipeline_layout_with_aux),
            vertex: wgpu::VertexState {
                module: &self.vertex_module,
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
                module: &fragment_module,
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
        self.aux_requiring_shaders.insert(id.to_string());
        self.pipelines.insert(id.to_string(), pipeline);
    }
    pub fn register_shader_with_two_aux_textures(
        &mut self,
        context: &GpuContext,
        id: &str,
        wgsl_source: &str,
    ) {
        let device = context.device();
        let fragment_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(&format!("effects-{id}-two-aux-shader")),
            source: wgpu::ShaderSource::Wgsl(wgsl_source.into()),
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(&format!("effects-{id}-two-aux-pipeline")),
            layout: Some(&self.pipeline_layout_with_two_aux),
            vertex: wgpu::VertexState {
                module: &self.vertex_module,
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
                module: &fragment_module,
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
        self.aux_requiring_shaders.insert(id.to_string());
        self.two_aux_requiring_shaders.insert(id.to_string());
        self.pipelines.insert(id.to_string(), pipeline);
    }

    pub fn register_shader_with_lut3d(
        &mut self,
        context: &GpuContext,
        id: &str,
        wgsl_source: &str,
    ) {
        let device = context.device();
        let fragment_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(&format!("effects-{id}-lut3d-shader")),
            source: wgpu::ShaderSource::Wgsl(wgsl_source.into()),
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(&format!("effects-{id}-lut3d-pipeline")),
            layout: Some(&self.pipeline_layout_with_lut3d),
            vertex: wgpu::VertexState {
                module: &self.vertex_module,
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
                module: &fragment_module,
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
        self.lut3d_shaders.insert(id.to_owned());
        self.pipelines.insert(id.to_owned(), pipeline);
    }

    pub fn register_lut3d_asset(
        &mut self,
        context: &GpuContext,
        id: &str,
        bytes: &[u8],
    ) -> Result<(), EffectsError> {
        if id.is_empty() {
            return Err(EffectsError::InvalidLut3dAsset("asset id is empty".into()));
        }
        let lut = parse_cube(bytes)
            .map_err(|error| EffectsError::InvalidLut3dAsset(error.to_string()))?;
        let size = u32::try_from(lut.size)
            .map_err(|_| EffectsError::InvalidLut3dAsset("size overflows u32".into()))?;
        let limit = context.device().limits().max_texture_dimension_3d;
        if size > limit {
            return Err(EffectsError::Lut3dSizeUnsupported { size, limit });
        }

        let extent = wgpu::Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: size,
        };
        let table_texture = context.device().create_texture(&wgpu::TextureDescriptor {
            label: Some("effects-lut3d-table"),
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D3,
            format: wgpu::TextureFormat::Rgba32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let table_values = padded_rgba32_lut_values(&lut.table, lut.size);
        context.queue().write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &table_texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            bytemuck::cast_slice(&table_values),
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded_row_bytes(size * 16)),
                rows_per_image: Some(size),
            },
            extent,
        );
        let table_view = table_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let table_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("effects-lut3d-table-bind-group"),
                layout: &self.lut_3d_bind_group_layout,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&table_view),
                }],
            });

        let identity_shaper = [[0.0, 0.0, 0.0], [1.0, 1.0, 1.0]];
        let shaper_rows = if lut.shaper.is_empty() {
            &identity_shaper[..]
        } else {
            &lut.shaper
        };
        let shaper_size = u32::try_from(shaper_rows.len())
            .map_err(|_| EffectsError::InvalidLut3dAsset("shaper size overflows u32".into()))?;
        let shaper_texture = context.device().create_texture(&wgpu::TextureDescriptor {
            label: Some("effects-lut3d-shaper"),
            size: wgpu::Extent3d {
                width: shaper_size,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let shaper_values = padded_rgba32_lut_values(shaper_rows, shaper_rows.len());
        context.queue().write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &shaper_texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            bytemuck::cast_slice(&shaper_values),
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded_row_bytes(shaper_size * 16)),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: shaper_size,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let shaper_view = shaper_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let shaper_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("effects-lut3d-shaper-bind-group"),
                layout: &self.lut_shaper_bind_group_layout,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&shaper_view),
                }],
            });

        self.lut3d_assets.insert(
            id.to_owned(),
            Lut3dGpuAsset {
                _table_texture: table_texture,
                _shaper_texture: shaper_texture,
                table_bind_group,
                shaper_bind_group,
                size: lut.size,
                shaper_size: lut.shaper.len(),
                domain_min: lut.domain_min,
                domain_max: lut.domain_max,
            },
        );
        Ok(())
    }

    pub fn release_lut3d_asset(&mut self, id: &str) {
        self.lut3d_assets.remove(id);
    }

    pub fn register_shader_with_aux_storage(
        &mut self,
        context: &GpuContext,
        id: &str,
        wgsl_source: &str,
    ) {
        let device = context.device();
        let fragment_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(&format!("effects-{id}-aux-storage-shader")),
            source: wgpu::ShaderSource::Wgsl(wgsl_source.into()),
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(&format!("effects-{id}-aux-storage-pipeline")),
            layout: Some(&self.pipeline_layout_with_aux_storage),
            vertex: wgpu::VertexState {
                module: &self.vertex_module,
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
                module: &fragment_module,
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
        self.aux_requiring_shaders.insert(id.to_string());
        self.aux_storage_requiring_shaders.insert(id.to_string());
        self.pipelines.insert(id.to_string(), pipeline);
    }

    fn ensure_ping_pong(&mut self, context: &GpuContext, width: u32, height: u32) {
        let needs_recreate = match &self.ping_pong {
            Some(pp) => pp.width != width || pp.height != height,
            None => true,
        };
        if needs_recreate {
            let textures = [
                context.create_intermediate_texture(width, height, "effects-ping"),
                context.create_intermediate_texture(width, height, "effects-pong"),
            ];
            let views = [
                textures[0].create_view(&wgpu::TextureViewDescriptor::default()),
                textures[1].create_view(&wgpu::TextureViewDescriptor::default()),
            ];
            let bind_groups = [
                context
                    .device()
                    .create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("effects-ping-bind-group"),
                        layout: &self.texture_sampler_bind_group_layout,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::TextureView(&views[0]),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                            },
                        ],
                    }),
                context
                    .device()
                    .create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("effects-pong-bind-group"),
                        layout: &self.texture_sampler_bind_group_layout,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::TextureView(&views[1]),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                            },
                        ],
                    }),
            ];
            self.ping_pong = Some(PingPongCache {
                textures,
                views,
                bind_groups,
                width,
                height,
            });
        }
    }

    pub fn apply(
        &mut self,
        context: &GpuContext,
        options: ApplyEffectsOptions<'_>,
    ) -> Result<wgpu::Texture, EffectsError> {
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("effects-command-encoder"),
                });
        let output = self.apply_with_encoder(context, &mut encoder, options)?;
        context.queue().submit([encoder.finish()]);
        Ok(output)
    }

    pub fn apply_with_encoder(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        ApplyEffectsOptions {
            source,
            aux_textures,
            aux_textures_2,
            aux_storage_buffers,
            width,
            height,
            passes,
            time,
        }: ApplyEffectsOptions<'_>,
    ) -> Result<wgpu::Texture, EffectsError> {
        if passes.is_empty() {
            return Err(EffectsError::MissingEffectPasses);
        }

        self.ensure_ping_pong(context, width, height);

        // Reserve a contiguous window in the uniform buffer starting from
        // this frame's cursor. Grow the buffer up front if this call would
        // overflow; each pass then uses `uniform_base + i * UNIFORM_ALIGN`
        // as its dynamic offset (see the inner draw loop below).
        let uniform_base = self.uniform_cursor;
        let uniform_required = uniform_base + (passes.len() as u64) * UNIFORM_ALIGN;
        self.ensure_uniform_capacity(context.device(), uniform_required);

        for (i, pass) in passes.iter().enumerate() {
            let offset = uniform_base + (i as u64) * UNIFORM_ALIGN;
            if pass.shader == "effect-lut"
                && aux_textures.get(i).and_then(|texture| *texture).is_none()
            {
                return Err(EffectsError::MissingLut2dTexture);
            }
            let lut_asset = if self.lut3d_shaders.contains(&pass.shader) {
                let id = pass
                    .lut3d_asset_id
                    .as_deref()
                    .ok_or_else(|| EffectsError::MissingLut3dAsset { id: String::new() })?;
                Some(
                    self.lut3d_assets
                        .get(id)
                        .ok_or_else(|| EffectsError::MissingLut3dAsset { id: id.into() })?,
                )
            } else {
                None
            };
            let packed = pack_effect_uniforms(pass, width, height, time, lut_asset);
            context
                .queue()
                .write_buffer(&self.uniform_buffer, offset, bytemuck::bytes_of(&packed));
        }
        self.uniform_cursor += (passes.len() as u64) * UNIFORM_ALIGN;

        let (storage_offsets, storage_binding_size) = self.prepare_storage(context, passes);

        // Bind group is built AFTER both buffers are final for this call —
        // it holds Arc references to the current buffer instances, which
        // stay live until this encoder's submit completes.
        let pass_bind_group = self.build_pass_bind_group(context.device(), storage_binding_size);

        let mut write_to_first = {
            let pp = self.ping_pong.as_ref().ok_or_else(|| {
                EffectsError::InvalidProgramPass(
                    "effect ping-pong textures are not initialized".into(),
                )
            })?;
            *source != pp.textures[0]
        };

        let source_view = source.create_view(&wgpu::TextureViewDescriptor::default());
        let source_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("effects-source-bind-group"),
                layout: &self.texture_sampler_bind_group_layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&source_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                    },
                ],
            });

        let aux_bind_groups: Vec<Option<wgpu::BindGroup>> = (0..passes.len())
            .map(|i| {
                aux_textures.get(i).and_then(|t| *t).map(|tex| {
                    let aux_view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                    context
                        .device()
                        .create_bind_group(&wgpu::BindGroupDescriptor {
                            label: Some("effects-aux-bind-group"),
                            layout: &self.aux_texture_bind_group_layout,
                            entries: &[
                                wgpu::BindGroupEntry {
                                    binding: 0,
                                    resource: wgpu::BindingResource::TextureView(&aux_view),
                                },
                                wgpu::BindGroupEntry {
                                    binding: 1,
                                    resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                                },
                            ],
                        })
                })
            })
            .collect();
        let aux_bind_groups_2: Vec<Option<wgpu::BindGroup>> = (0..passes.len())
            .map(|i| {
                aux_textures_2.get(i).and_then(|t| *t).map(|tex| {
                    let aux_view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                    context
                        .device()
                        .create_bind_group(&wgpu::BindGroupDescriptor {
                            label: Some("effects-second-aux-bind-group"),
                            layout: &self.aux_texture_bind_group_layout,
                            entries: &[
                                wgpu::BindGroupEntry {
                                    binding: 0,
                                    resource: wgpu::BindingResource::TextureView(&aux_view),
                                },
                                wgpu::BindGroupEntry {
                                    binding: 1,
                                    resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                                },
                            ],
                        })
                })
            })
            .collect();

        let aux_storage_bind_groups: Vec<Option<wgpu::BindGroup>> = if self.supports_storage_buffers
        {
            (0..passes.len())
                .map(|i| {
                    aux_storage_buffers
                        .get(i)
                        .and_then(|buffer| *buffer)
                        .map(|buffer| {
                            context
                                .device()
                                .create_bind_group(&wgpu::BindGroupDescriptor {
                                    label: Some("effects-aux-storage-bind-group"),
                                    layout: &self.aux_storage_bind_group_layout,
                                    entries: &[wgpu::BindGroupEntry {
                                        binding: 0,
                                        resource: buffer.as_entire_binding(),
                                    }],
                                })
                        })
                })
                .collect()
        } else {
            (0..passes.len()).map(|_| None).collect()
        };

        for (i, pass) in passes.iter().enumerate() {
            // Snapshot this step's input and HDR output handles. The program
            // path needs `&mut self`, so it cannot hold a `ping_pong` borrow
            // across the call; wgpu handles are cheap Arc clones.
            let (input_texture, input_bind_group, output_view, output_format) = {
                let pp = self.ping_pong.as_ref().ok_or_else(|| {
                    EffectsError::InvalidProgramPass(
                        "effect ping-pong textures are not initialized".into(),
                    )
                })?;
                let (input_texture, input_bind_group) = if i == 0 {
                    (source.clone(), source_bind_group.clone())
                } else if write_to_first {
                    (pp.textures[1].clone(), pp.bind_groups[1].clone())
                } else {
                    (pp.textures[0].clone(), pp.bind_groups[0].clone())
                };
                let (output_view, output_format) = if write_to_first {
                    (pp.views[0].clone(), pp.textures[0].format())
                } else {
                    (pp.views[1].clone(), pp.textures[1].format())
                };
                (input_texture, input_bind_group, output_view, output_format)
            };

            if matches!(pass.op, crate::PassOp::Render)
                && self.program_shaders.contains_key(&pass.shader)
            {
                // Declarative shaders registered through
                // `register_shader_program` also serve ordinary
                // post-transform effect groups. Draw into the same RGBA16F
                // ping-pong target the legacy shaders use, so HDR survives
                // between registered and built-in passes.
                let fallback_aux = self.fallback_aux_texture.clone();
                let aux = aux_textures
                    .get(i)
                    .and_then(|texture| *texture)
                    .unwrap_or(&fallback_aux);
                let values = [
                    ProgramBindingValue::texture(0, 0, &input_texture),
                    ProgramBindingValue::texture(2, 0, aux),
                ];
                self.encode_program_render_pass(
                    context,
                    encoder,
                    pass,
                    &values,
                    &output_view,
                    output_format,
                    width,
                    height,
                    time,
                )?;
                write_to_first = !write_to_first;
                continue;
            }

            self.ensure_builtin_pipeline(context, &pass.shader);
            let pipeline = self.pipelines.get(&pass.shader).ok_or_else(|| {
                EffectsError::UnknownEffectShader {
                    shader: pass.shader.clone(),
                }
            })?;

            let dynamic_offset = (uniform_base + i as u64 * UNIFORM_ALIGN) as u32;
            let storage_offset = storage_offsets[i];
            {
                let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("effects-render-pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &output_view,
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
                render_pass.set_pipeline(pipeline);
                render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
                render_pass.set_bind_group(0, &input_bind_group, &[]);
                if self.supports_storage_buffers {
                    render_pass.set_bind_group(
                        1,
                        &pass_bind_group,
                        &[dynamic_offset, storage_offset],
                    );
                } else {
                    render_pass.set_bind_group(1, &pass_bind_group, &[dynamic_offset]);
                }
                if self.lut3d_shaders.contains(&pass.shader) {
                    let id = pass
                        .lut3d_asset_id
                        .as_deref()
                        .ok_or_else(|| EffectsError::MissingLut3dAsset { id: String::new() })?;
                    let asset = self
                        .lut3d_assets
                        .get(id)
                        .ok_or_else(|| EffectsError::MissingLut3dAsset { id: id.into() })?;
                    render_pass.set_bind_group(2, &asset.table_bind_group, &[]);
                    render_pass.set_bind_group(3, &asset.shaper_bind_group, &[]);
                } else {
                    if let Some(abg) = &aux_bind_groups[i] {
                        render_pass.set_bind_group(2, abg, &[]);
                    } else if self.aux_requiring_shaders.contains(&pass.shader) {
                        render_pass.set_bind_group(2, &self.fallback_aux_bind_group, &[]);
                    }
                    if self.two_aux_requiring_shaders.contains(&pass.shader) {
                        render_pass.set_bind_group(
                            3,
                            aux_bind_groups_2[i]
                                .as_ref()
                                .unwrap_or(&self.fallback_aux_bind_group),
                            &[],
                        );
                    } else if let Some(storage) = &aux_storage_bind_groups[i] {
                        render_pass.set_bind_group(3, storage, &[]);
                    } else if self.aux_storage_requiring_shaders.contains(&pass.shader) {
                        return Err(EffectsError::MissingAuxStorageBuffer);
                    }
                }
                render_pass.draw(0..6, 0..1);
            }

            write_to_first = !write_to_first;
        }

        let final_texture = {
            let pp = self.ping_pong.as_ref().ok_or_else(|| {
                EffectsError::InvalidProgramPass(
                    "effect ping-pong textures are not initialized".into(),
                )
            })?;
            if !write_to_first {
                &pp.textures[0]
            } else {
                &pp.textures[1]
            }
        };
        Ok(final_texture.clone())
    }

    // ── Declarative program registry ────────────────────────────────────
    //
    // Direct and every other provider share this registry: a provider only
    // supplies WGSL + binding declarations, the host owns layout, pipeline,
    // uniform windows and bind groups.

    /// Register a shader from declarations. Legacy Direct registrations
    /// (`withAux` / `requiresStorage`, no `bindings`) synthesize the same
    /// fixed layout they use today, so Direct is an ordinary entry here.
    pub fn register_shader_program(
        &mut self,
        context: &GpuContext,
        signature: &ShaderSignature,
    ) -> Result<(), EffectsError> {
        let device = context.device();
        if signature.stage == ShaderStage::Compute && !self.supports_storage_buffers {
            return Err(EffectsError::ComputeUnsupported {
                shader: signature.id.clone(),
            });
        }
        let bindings = if signature.is_declared() {
            signature.bindings.clone()
        } else {
            legacy_program_bindings(signature, self.supports_storage_buffers)
        };
        let max_group = bindings.iter().map(|decl| decl.group).max().unwrap_or(0);
        let mut bind_group_layouts = Vec::with_capacity(max_group as usize + 1);
        for group in 0..=max_group {
            let entries: Vec<wgpu::BindGroupLayoutEntry> = bindings
                .iter()
                .filter(|decl| decl.group == group)
                .map(|decl| binding_layout_entry(decl, signature.stage))
                .collect();
            bind_group_layouts.push(device.create_bind_group_layout(
                &wgpu::BindGroupLayoutDescriptor {
                    label: Some(&format!("program-{}-group-{group}", signature.id)),
                    entries: &entries,
                },
            ));
        }
        let layout_refs: Vec<Option<&wgpu::BindGroupLayout>> =
            bind_group_layouts.iter().map(Some).collect();
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some(&format!("program-{}-pipeline-layout", signature.id)),
            bind_group_layouts: &layout_refs,
            immediate_size: 0,
        });
        let module = if let Some(cached) = self.program_shader_modules.get(&signature.wgsl_source) {
            cached.clone()
        } else {
            let compiled = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(&format!("program-{}-shader", signature.id)),
                source: wgpu::ShaderSource::Wgsl(signature.wgsl_source.as_str().into()),
            });
            self.program_shader_modules
                .insert(signature.wgsl_source.clone(), compiled.clone());
            compiled
        };
        let mut shader = ProgramShader {
            stage: signature.stage,
            entry_point: signature.entry_point().to_owned(),
            wgsl_source: signature.wgsl_source.clone(),
            bindings,
            bind_group_layouts,
            layout: pipeline_layout,
            module,
            compute: None,
            render_by_format: HashMap::new(),
        };
        if signature.stage == ShaderStage::Compute {
            shader.compute = Some(device.create_compute_pipeline(
                &wgpu::ComputePipelineDescriptor {
                    label: Some(&format!("program-{}-compute-pipeline", signature.id)),
                    layout: Some(&shader.layout),
                    module: &shader.module,
                    entry_point: Some(shader.entry_point.as_str()),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    cache: None,
                },
            ));
        }
        let replaced = self.program_shaders.insert(signature.id.clone(), shader);
        if let Some(previous) = replaced {
            if previous.wgsl_source != signature.wgsl_source {
                self.prune_unused_program_shader_module(&previous.wgsl_source);
            }
        }
        Ok(())
    }

    pub fn release_shader_program(&mut self, id: &str) {
        if let Some(removed) = self.program_shaders.remove(id) {
            self.prune_unused_program_shader_module(&removed.wgsl_source);
        }
    }

    fn prune_unused_program_shader_module(&mut self, wgsl_source: &str) {
        if !self
            .program_shaders
            .values()
            .any(|entry| entry.wgsl_source == wgsl_source)
        {
            self.program_shader_modules.remove(wgsl_source);
        }
    }

    /// Drop session-owned GPU payloads (LUT tables and the effect ping-pong
    /// targets) while keeping layouts, pipelines, buffers and registered shader
    /// programs. The device survives a codec/session switch and the next frame
    /// re-uploads what it needs.
    /// Drop session-scoped LUT assets and transient ping-pong textures while
    /// preserving pipelines, shader programs and reusable uniform/storage arenas.
    pub fn release_session_resources(&mut self) {
        self.lut3d_assets.clear();
        self.ping_pong = None;
    }

    /// Drop transient ping-pong textures while preserving pipelines, shader
    /// programs and LUT assets (for example when a high-resolution export
    /// returns to lower-resolution preview rendering).
    pub fn trim_transient_buffers(&mut self) {
        self.ping_pong = None;
    }

    pub fn has_shader_program(&self, id: &str) -> bool {
        self.program_shaders.contains_key(id)
    }

    /// Run a declared fragment pass into an explicit target view.
    #[allow(clippy::too_many_arguments)]
    pub fn encode_program_render_pass(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        pass: &EffectPass,
        values: &[ProgramBindingValue<'_>],
        target_view: &wgpu::TextureView,
        target_format: wgpu::TextureFormat,
        width: u32,
        height: u32,
        time: f32,
    ) -> Result<(), EffectsError> {
        self.encode_program_render_pass_with_mode(
            context,
            encoder,
            pass,
            values,
            target_view,
            target_format,
            width,
            height,
            time,
            false,
        )
    }

    /// Run a declared fragment pass directly into an opaque SDR output target,
    /// clearing to opaque black and writing RGB only so alpha stays `1.0`
    /// (matching `layer.wgsl` `force_opaque` semantics without extra HDR passes).
    #[allow(clippy::too_many_arguments)]
    pub fn encode_program_render_pass_opaque(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        pass: &EffectPass,
        values: &[ProgramBindingValue<'_>],
        target_view: &wgpu::TextureView,
        target_format: wgpu::TextureFormat,
        width: u32,
        height: u32,
        time: f32,
    ) -> Result<(), EffectsError> {
        self.encode_program_render_pass_with_mode(
            context,
            encoder,
            pass,
            values,
            target_view,
            target_format,
            width,
            height,
            time,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_program_render_pass_with_mode(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        pass: &EffectPass,
        values: &[ProgramBindingValue<'_>],
        target_view: &wgpu::TextureView,
        target_format: wgpu::TextureFormat,
        width: u32,
        height: u32,
        time: f32,
        opaque_color_only: bool,
    ) -> Result<(), EffectsError> {
        let shader = self.program_shaders.get(&pass.shader).ok_or_else(|| {
            EffectsError::UnknownProgramShader {
                shader: pass.shader.clone(),
            }
        })?;
        if shader.stage != ShaderStage::Fragment {
            return Err(EffectsError::InvalidProgramPass(format!(
                "'{}' is a compute shader and cannot run as a render pass",
                pass.shader
            )));
        }
        let bindings = shader.bindings.clone();
        let bind_groups =
            self.prepare_program_bindings(context, pass, &bindings, values, width, height, time)?;
        self.ensure_program_render_pipeline(
            context,
            &pass.shader,
            target_format,
            opaque_color_only,
        )?;
        let shader = self.program_shaders.get(&pass.shader).ok_or_else(|| {
            EffectsError::UnknownProgramShader {
                shader: pass.shader.clone(),
            }
        })?;
        let pipeline = shader
            .render_by_format
            .get(&(target_format, opaque_color_only))
            .ok_or_else(|| {
                EffectsError::InvalidProgramPass(format!(
                    "shader '{}' has no pipeline for {target_format:?}",
                    pass.shader
                ))
            })?;
        let clear = if opaque_color_only {
            wgpu::Color::BLACK
        } else {
            wgpu::Color::TRANSPARENT
        };
        let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("program-render-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target_view,
                resolve_target: None,
                depth_slice: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(clear),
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
        for (index, bind_group) in bind_groups.iter().enumerate() {
            render_pass.set_bind_group(index as u32, bind_group, &[]);
        }
        render_pass.draw(0..6, 0..1);
        Ok(())
    }

    /// Prepare a declared compute pass for execution so callers can batch
    /// consecutive compute dispatches into a single `wgpu::ComputePass`.
    pub fn prepare_program_compute_pass(
        &mut self,
        context: &GpuContext,
        pass: &EffectPass,
        values: &[ProgramBindingValue<'_>],
        width: u32,
        height: u32,
        time: f32,
    ) -> Result<PreparedComputeDispatch, EffectsError> {
        let dispatch = pass.dispatch.ok_or_else(|| {
            EffectsError::InvalidProgramPass(format!(
                "compute pass '{}' has no dispatch size",
                pass.shader
            ))
        })?;
        let shader = self.program_shaders.get(&pass.shader).ok_or_else(|| {
            EffectsError::UnknownProgramShader {
                shader: pass.shader.clone(),
            }
        })?;
        if shader.stage != ShaderStage::Compute {
            return Err(EffectsError::InvalidProgramPass(format!(
                "'{}' is a fragment shader and cannot dispatch",
                pass.shader
            )));
        }
        let bindings = shader.bindings.clone();
        let bind_groups =
            self.prepare_program_bindings(context, pass, &bindings, values, width, height, time)?;
        let shader = self.program_shaders.get(&pass.shader).ok_or_else(|| {
            EffectsError::UnknownProgramShader {
                shader: pass.shader.clone(),
            }
        })?;
        let pipeline = shader
            .compute
            .as_ref()
            .ok_or_else(|| {
                EffectsError::InvalidProgramPass(format!(
                    "shader '{}' has no compute pipeline",
                    pass.shader
                ))
            })?
            .clone();
        Ok(PreparedComputeDispatch {
            pipeline,
            bind_groups,
            dispatch,
        })
    }

    /// Run a declared compute pass.
    pub fn encode_program_compute_pass(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        pass: &EffectPass,
        values: &[ProgramBindingValue<'_>],
        width: u32,
        height: u32,
        time: f32,
    ) -> Result<(), EffectsError> {
        let prepared =
            self.prepare_program_compute_pass(context, pass, values, width, height, time)?;
        let mut compute_pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("program-compute-pass"),
            timestamp_writes: None,
        });
        prepared.record(&mut compute_pass);
        Ok(())
    }

    fn ensure_program_render_pipeline(
        &mut self,
        context: &GpuContext,
        shader_id: &str,
        format: wgpu::TextureFormat,
        opaque_color_only: bool,
    ) -> Result<(), EffectsError> {
        let shader = self.program_shaders.get_mut(shader_id).ok_or_else(|| {
            EffectsError::UnknownProgramShader {
                shader: shader_id.to_owned(),
            }
        })?;
        let key = (format, opaque_color_only);
        if shader.render_by_format.contains_key(&key) {
            return Ok(());
        }
        let device = context.device();
        let vertex_module = &self.vertex_module;
        let write_mask = if opaque_color_only {
            wgpu::ColorWrites::COLOR
        } else {
            wgpu::ColorWrites::ALL
        };
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(&format!(
                "program-{shader_id}-{format:?}{}-pipeline",
                if opaque_color_only { "-opaque" } else { "" }
            )),
            layout: Some(&shader.layout),
            vertex: wgpu::VertexState {
                module: vertex_module,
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
                module: &shader.module,
                entry_point: Some(shader.entry_point.as_str()),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: None,
                    write_mask,
                })],
                compilation_options: wgpu::PipelineCompilationOptions::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        shader.render_by_format.insert(key, pipeline);
        Ok(())
    }

    fn alloc_uniform_window(&mut self, device: &wgpu::Device) -> u64 {
        let offset = self.uniform_cursor;
        self.ensure_uniform_capacity(device, offset + UNIFORM_ALIGN);
        self.uniform_cursor += UNIFORM_ALIGN;
        offset
    }

    fn alloc_storage_window(&mut self, device: &wgpu::Device, bytes: u64) -> (u64, u64) {
        let size = bytes.max(4).div_ceil(STORAGE_ALIGN) * STORAGE_ALIGN;
        let offset = self.storage_cursor;
        self.ensure_storage_capacity(device, offset + size);
        self.storage_cursor += size;
        (offset, size)
    }

    /// Upload inline pass data into the frame's shared storage arena.
    /// Each window stays distinct until submission; cloned handles retain
    /// earlier buffers if the arena grows while encoding the same frame.
    pub fn upload_program_storage(
        &mut self,
        context: &GpuContext,
        data: &[f32],
    ) -> (wgpu::Buffer, u64, u64) {
        let size = (data.len() as u64 * 4).max(4);
        let (offset, _) = self.alloc_storage_window(context.device(), size);
        let bytes = if data.is_empty() {
            &[0u8; 4][..]
        } else {
            bytemuck::cast_slice(data)
        };
        context
            .queue()
            .write_buffer(&self.storage_buffer, offset, bytes);
        (self.storage_buffer.clone(), offset, size)
    }

    /// Write this pass's uniform/calibration payload and build one bind group
    /// per declared group. Windows are 256-byte aligned in the shared buffers,
    /// so no dynamic offsets are needed and every pass owns its own values.
    fn prepare_program_bindings(
        &mut self,
        context: &GpuContext,
        pass: &EffectPass,
        bindings: &[BindingDecl],
        values: &[ProgramBindingValue<'_>],
        width: u32,
        height: u32,
        time: f32,
    ) -> Result<Vec<wgpu::BindGroup>, EffectsError> {
        let device = context.device();
        let has_uniform = bindings.iter().any(|decl| decl.kind.uniform());
        let uniform_offset = if has_uniform {
            let offset = self.alloc_uniform_window(device);
            let packed = pack_program_uniforms(pass, width, height, time);
            context
                .queue()
                .write_buffer(&self.uniform_buffer, offset, bytemuck::bytes_of(&packed));
            Some(offset)
        } else {
            None
        };
        let calibration_offset = if bindings.iter().any(|decl| decl.kind.calibration()) {
            let data = pass
                .calibration_data()
                .or_else(|| collect_storage_data(pass))
                .unwrap_or(&[0.0]);
            let bytes = (data.len() as u64) * 4;
            let (offset, _) = self.alloc_storage_window(device, bytes);
            if !data.is_empty() {
                context.queue().write_buffer(
                    &self.storage_buffer,
                    offset,
                    bytemuck::cast_slice(data),
                );
            }
            Some((offset, bytes.max(4)))
        } else {
            None
        };

        let shader = self.program_shaders.get(&pass.shader).ok_or_else(|| {
            EffectsError::UnknownProgramShader {
                shader: pass.shader.clone(),
            }
        })?;
        let max_group = bindings.iter().map(|decl| decl.group).max().unwrap_or(0);
        // Texture views must stay alive until every bind group referencing
        // them is created, so keep them for the whole call.
        let mut views: Vec<(u32, u32, wgpu::TextureView)> = Vec::new();
        for decl in bindings {
            if !decl.kind.is_texture() {
                continue;
            }
            let texture = values
                .iter()
                .find(|value| {
                    value.group == decl.group
                        && value.binding == decl.binding
                        && value.texture.is_some()
                })
                .and_then(|value| value.texture)
                .ok_or_else(|| EffectsError::MissingProgramValue {
                    shader: pass.shader.clone(),
                    group: decl.group,
                    binding: decl.binding,
                })?;
            views.push((
                decl.group,
                decl.binding,
                texture.create_view(&wgpu::TextureViewDescriptor::default()),
            ));
        }
        let mut bind_groups = Vec::with_capacity(max_group as usize + 1);
        for group in 0..=max_group {
            let layout = &shader.bind_group_layouts[group as usize];
            let mut entries = Vec::new();
            for decl in bindings.iter().filter(|decl| decl.group == group) {
                match &decl.kind {
                    BindingKind::Uniform => {
                        let offset = uniform_offset.ok_or_else(|| {
                            EffectsError::InvalidProgramPass(format!(
                                "shader '{}' has no uniform window",
                                pass.shader
                            ))
                        })?;
                        entries.push(wgpu::BindGroupEntry {
                            binding: decl.binding,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &self.uniform_buffer,
                                offset,
                                size: wgpu::BufferSize::new(
                                    std::mem::size_of::<EffectUniformBuffer>() as u64,
                                ),
                            }),
                        });
                    }
                    BindingKind::Sampler => entries.push(wgpu::BindGroupEntry {
                        binding: decl.binding,
                        resource: wgpu::BindingResource::Sampler(&self.linear_sampler),
                    }),
                    BindingKind::Calibration => {
                        let supplied = values
                            .iter()
                            .find(|value| {
                                value.group == decl.group && value.binding == decl.binding
                            })
                            .and_then(ProgramBindingValue::buffer_binding);
                        let resource = if let Some(binding) = supplied {
                            binding
                        } else {
                            let (offset, size) = calibration_offset.ok_or_else(|| {
                                EffectsError::InvalidProgramPass(format!(
                                    "shader '{}' has no calibration payload",
                                    pass.shader
                                ))
                            })?;
                            wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &self.storage_buffer,
                                offset,
                                size: wgpu::BufferSize::new(size),
                            })
                        };
                        entries.push(wgpu::BindGroupEntry {
                            binding: decl.binding,
                            resource,
                        });
                    }
                    BindingKind::Texture { .. } => {
                        let view = views
                            .iter()
                            .find(|(g, b, _)| *g == decl.group && *b == decl.binding)
                            .map(|(_, _, view)| view)
                            .ok_or_else(|| EffectsError::MissingProgramValue {
                                shader: pass.shader.clone(),
                                group: decl.group,
                                binding: decl.binding,
                            })?;
                        entries.push(wgpu::BindGroupEntry {
                            binding: decl.binding,
                            resource: wgpu::BindingResource::TextureView(view),
                        });
                    }
                    BindingKind::Storage { .. } => {
                        let resource = values
                            .iter()
                            .find(|value| {
                                value.group == decl.group && value.binding == decl.binding
                            })
                            .and_then(ProgramBindingValue::buffer_binding)
                            .ok_or_else(|| EffectsError::MissingProgramValue {
                                shader: pass.shader.clone(),
                                group: decl.group,
                                binding: decl.binding,
                            })?;
                        entries.push(wgpu::BindGroupEntry {
                            binding: decl.binding,
                            resource,
                        });
                    }
                }
            }
            bind_groups.push(device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("program-bind-group"),
                layout,
                entries: &entries,
            }));
        }
        Ok(bind_groups)
    }
}

#[cfg(test)]
mod tests {
    use super::{padded_rgba32_lut_values, supports_storage_buffers};

    #[test]
    fn lut_upload_keeps_all_depth_layers_and_single_row_shapers() {
        let values = [
            [-1.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 0.0, 1.0],
            [1.0, 0.0, 1.0],
            [0.0, 1.0, 1.0],
            [1.0, 1.0, 2.0],
        ];
        let bytes = padded_rgba32_lut_values(&values, 2);
        assert_eq!(bytes.len(), 4 * 256);
        for (index, rgb) in values.iter().enumerate() {
            let offset = (index / 2) * 256 + (index % 2) * 16;
            assert_eq!(
                &bytes[offset..offset + 16],
                bytemuck::bytes_of(&[rgb[0], rgb[1], rgb[2], 1.0f32]),
            );
        }
        let shaper = padded_rgba32_lut_values(&values[..3], 3);
        assert_eq!(shaper.len(), 256);
        assert_eq!(
            &shaper[32..48],
            bytemuck::bytes_of(&[0.0f32, 1.0, 0.0, 1.0])
        );
    }

    #[test]
    fn storage_bindings_follow_adapter_limit() {
        let mut limits = wgpu::Limits::downlevel_webgl2_defaults();
        limits.max_storage_buffers_per_shader_stage = 0;
        limits.max_dynamic_storage_buffers_per_pipeline_layout = 0;
        assert!(!supports_storage_buffers(&limits));

        limits.max_storage_buffers_per_shader_stage = 1;
        assert!(supports_storage_buffers(&limits));
    }

    #[test]
    fn builtin_effect_spec_resolves_standard_aux_lut3d_and_rejects_unknown() {
        use super::{BuiltinEffectKind, builtin_effect_spec};

        assert!(matches!(
            builtin_effect_spec("effect-brightness"),
            Some((BuiltinEffectKind::Standard, _))
        ));
        assert!(matches!(
            builtin_effect_spec("effect-lut"),
            Some((BuiltinEffectKind::WithAux, _))
        ));
        assert!(matches!(
            builtin_effect_spec("effect-lut-3d"),
            Some((BuiltinEffectKind::WithLut3d, _))
        ));
        assert!(builtin_effect_spec("effect-does-not-exist").is_none());
    }
}

#[derive(Clone, Copy)]
enum BuiltinEffectKind {
    Standard,
    WithAux,
    WithLut3d,
}

fn builtin_effect_spec(id: &str) -> Option<(BuiltinEffectKind, &'static str)> {
    match id {
        GAUSSIAN_BLUR_SHADER_ID => Some((BuiltinEffectKind::Standard, GAUSSIAN_BLUR_SHADER_SOURCE)),
        "effect-bad-tv" => Some((BuiltinEffectKind::Standard, BAD_TV_SHADER_SOURCE)),
        "effect-bleach-bypass" => Some((BuiltinEffectKind::Standard, BLEACH_BYPASS_SHADER_SOURCE)),
        "effect-brightness" => Some((BuiltinEffectKind::Standard, BRIGHTNESS_SHADER_SOURCE)),
        "effect-bump-distortion" => {
            Some((BuiltinEffectKind::Standard, BUMP_DISTORTION_SHADER_SOURCE))
        }
        "effect-channel-slide" => Some((BuiltinEffectKind::Standard, CHANNEL_SLIDE_SHADER_SOURCE)),
        "effect-cmyk-halftone" => Some((BuiltinEffectKind::Standard, CMYK_HALFTONE_SHADER_SOURCE)),
        "effect-color-adjust" => Some((BuiltinEffectKind::Standard, COLOR_ADJUST_SHADER_SOURCE)),
        "effect-color-controls" => {
            Some((BuiltinEffectKind::Standard, COLOR_CONTROLS_SHADER_SOURCE))
        }
        "effect-color-invert" => Some((BuiltinEffectKind::Standard, COLOR_INVERT_SHADER_SOURCE)),
        "effect-color-monochrome" => {
            Some((BuiltinEffectKind::Standard, COLOR_MONOCHROME_SHADER_SOURCE))
        }
        "effect-color-posterize" => {
            Some((BuiltinEffectKind::Standard, COLOR_POSTERIZE_SHADER_SOURCE))
        }
        "effect-convergence" => Some((BuiltinEffectKind::Standard, CONVERGENCE_SHADER_SOURCE)),
        "effect-crosshatch" => Some((BuiltinEffectKind::Standard, CROSSHATCH_SHADER_SOURCE)),
        "effect-crt-mask" => Some((BuiltinEffectKind::Standard, CRT_MASK_SHADER_SOURCE)),
        "effect-dither-bayer" => Some((BuiltinEffectKind::Standard, DITHER_BAYER_SHADER_SOURCE)),
        "effect-double-vision" => Some((BuiltinEffectKind::Standard, DOUBLE_VISION_SHADER_SOURCE)),
        "effect-exposure-adjust" => {
            Some((BuiltinEffectKind::Standard, EXPOSURE_ADJUST_SHADER_SOURCE))
        }
        "effect-false-color" => Some((BuiltinEffectKind::Standard, FALSE_COLOR_SHADER_SOURCE)),
        "effect-frosted-glass" => Some((BuiltinEffectKind::Standard, FROSTED_GLASS_SHADER_SOURCE)),
        "effect-gamma-correction" => {
            Some((BuiltinEffectKind::Standard, GAMMA_CORRECTION_SHADER_SOURCE))
        }
        "effect-hatch-blur" => Some((BuiltinEffectKind::Standard, HATCH_BLUR_SHADER_SOURCE)),
        "effect-kaleidoscope" => Some((BuiltinEffectKind::Standard, KALEIDOSCOPE_SHADER_SOURCE)),
        "effect-mirror" => Some((BuiltinEffectKind::Standard, MIRROR_SHADER_SOURCE)),
        "effect-pixellate" => Some((BuiltinEffectKind::Standard, PIXELLATE_SHADER_SOURCE)),
        "effect-posterize" => Some((BuiltinEffectKind::Standard, POSTERIZE_SHADER_SOURCE)),
        "effect-rgb-halftone" => Some((BuiltinEffectKind::Standard, RGB_HALFTONE_SHADER_SOURCE)),
        "effect-ripples" => Some((BuiltinEffectKind::Standard, RIPPLES_SHADER_SOURCE)),
        "effect-sepia" => Some((BuiltinEffectKind::Standard, SEPIA_SHADER_SOURCE)),
        "effect-shockwave" => Some((BuiltinEffectKind::Standard, SHOCKWAVE_SHADER_SOURCE)),
        "effect-solarize" => Some((BuiltinEffectKind::Standard, SOLARIZE_SHADER_SOURCE)),
        "effect-technicolor" => Some((BuiltinEffectKind::Standard, TECHNICOLOR_SHADER_SOURCE)),
        "effect-toon" => Some((BuiltinEffectKind::Standard, TOON_SHADER_SOURCE)),
        "effect-twirl" => Some((BuiltinEffectKind::Standard, TWIRL_SHADER_SOURCE)),
        "effect-vhs-glitch" => Some((BuiltinEffectKind::Standard, VHS_GLITCH_SHADER_SOURCE)),
        "effect-vibrance" => Some((BuiltinEffectKind::Standard, VIBRANCE_SHADER_SOURCE)),
        "effect-vignette" => Some((BuiltinEffectKind::Standard, VIGNETTE_SHADER_SOURCE)),
        "effect-ascii-art" => Some((BuiltinEffectKind::Standard, ASCII_ART_SHADER_SOURCE)),
        "effect-bulge" => Some((BuiltinEffectKind::Standard, BULGE_SHADER_SOURCE)),
        "effect-chromatic-aberration" => Some((
            BuiltinEffectKind::Standard,
            CHROMATIC_ABERRATION_SHADER_SOURCE,
        )),
        "effect-data-glitch" => Some((BuiltinEffectKind::Standard, DATA_GLITCH_SHADER_SOURCE)),
        "effect-directional-blur" => {
            Some((BuiltinEffectKind::Standard, DIRECTIONAL_BLUR_SHADER_SOURCE))
        }
        "effect-dot-screen" => Some((BuiltinEffectKind::Standard, DOT_SCREEN_SHADER_SOURCE)),
        "effect-emboss" => Some((BuiltinEffectKind::Standard, EMBOSS_SHADER_SOURCE)),
        "effect-film-grain" => Some((BuiltinEffectKind::Standard, FILM_GRAIN_SHADER_SOURCE)),
        "effect-glitch-analog" => Some((BuiltinEffectKind::Standard, GLITCH_ANALOG_SHADER_SOURCE)),
        "effect-halftone" => Some((BuiltinEffectKind::Standard, HALFTONE_SHADER_SOURCE)),
        "effect-hue-saturation" => {
            Some((BuiltinEffectKind::Standard, HUE_SATURATION_SHADER_SOURCE))
        }
        "effect-levels" => Some((BuiltinEffectKind::Standard, LEVELS_SHADER_SOURCE)),
        "effect-line-screen" => Some((BuiltinEffectKind::Standard, LINE_SCREEN_SHADER_SOURCE)),
        "effect-pinch" => Some((BuiltinEffectKind::Standard, PINCH_SHADER_SOURCE)),
        "effect-rgb-shift" => Some((BuiltinEffectKind::Standard, RGB_SHIFT_SHADER_SOURCE)),
        "effect-sharpen" => Some((BuiltinEffectKind::Standard, SHARPEN_SHADER_SOURCE)),
        "effect-unsharp-mask" => Some((BuiltinEffectKind::Standard, UNSHARP_MASK_SHADER_SOURCE)),
        "effect-zoom-blur" => Some((BuiltinEffectKind::Standard, ZOOM_BLUR_SHADER_SOURCE)),
        "effect-bilateral-denoise" => {
            Some((BuiltinEffectKind::Standard, BILATERAL_DENOISE_SHADER_SOURCE))
        }
        "effect-fibonacci-bokeh" => {
            Some((BuiltinEffectKind::Standard, FIBONACCI_BOKEH_SHADER_SOURCE))
        }
        "effect-kuwahara" => Some((BuiltinEffectKind::Standard, KUWAHARA_SHADER_SOURCE)),
        "effect-smart-denoise" => Some((BuiltinEffectKind::Standard, SMART_DENOISE_SHADER_SOURCE)),
        "effect-tonemap-aces" => Some((BuiltinEffectKind::Standard, TONEMAP_ACES_SHADER_SOURCE)),
        "effect-tonemap-reinhard" => {
            Some((BuiltinEffectKind::Standard, TONEMAP_REINHARD_SHADER_SOURCE))
        }
        "effect-lut" => Some((BuiltinEffectKind::WithAux, LUT_SHADER_SOURCE)),
        "effect-lut-3d" => Some((BuiltinEffectKind::WithLut3d, LUT_3D_SHADER_SOURCE)),
        _ => None,
    }
}

fn pack_effect_uniforms(
    pass: &EffectPass,
    width: u32,
    height: u32,
    time: f32,
    lut3d_asset: Option<&Lut3dGpuAsset>,
) -> EffectUniformBuffer {
    let mut params = [0.0f32; 40];

    if let Some(packed) = &pass.packed_params {
        for (i, val) in packed.iter().enumerate().take(40) {
            params[i] = *val;
        }
    } else {
        let mut sorted_keys: Vec<&String> = pass.uniforms.keys().collect();
        sorted_keys.sort();
        let mut slot = 0usize;
        for key in &sorted_keys {
            if slot >= 40 {
                break;
            }
            match &pass.uniforms[*key] {
                UniformValue::Number(v) => {
                    params[slot] = *v;
                    slot += 1;
                }
                UniformValue::Vector(v) => {
                    for val in v {
                        if slot >= 40 {
                            break;
                        }
                        params[slot] = *val;
                        slot += 1;
                    }
                }
            }
        }
    }

    if let Some(asset) = lut3d_asset {
        params[1..4].copy_from_slice(&asset.domain_min);
        params[4..7].copy_from_slice(&asset.domain_max);
        params[7] = asset.size as f32;
        params[8] = asset.shaper_size as f32;
    }

    EffectUniformBuffer {
        resolution: [width as f32, height as f32],
        time,
        _pad: 0.0,
        params,
    }
}

fn padded_row_bytes(row_bytes: u32) -> u32 {
    row_bytes.div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT) * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT
}

fn padded_rgba32_lut_values(rgb_values: &[[f32; 3]], size: usize) -> Vec<u8> {
    let row_bytes = padded_row_bytes((size * 16) as u32) as usize;
    let mut bytes = vec![0u8; row_bytes * rgb_values.len().div_ceil(size)];
    for (index, rgb) in rgb_values.iter().enumerate() {
        let offset = (index / size) * row_bytes + (index % size) * 16;
        bytes[offset..offset + 16]
            .copy_from_slice(bytemuck::bytes_of(&[rgb[0], rgb[1], rgb[2], 1.0f32]));
    }
    bytes
}

fn collect_storage_data(pass: &EffectPass) -> Option<&[f32]> {
    for binding in pass.bindings.values() {
        match binding {
            EffectBindingData::F32Storage { data } => {
                if !data.is_empty() {
                    return Some(data);
                }
            }
        }
    }
    None
}

/// Uniforms for a declared program pass. Same ABI as the legacy path; the
/// LUT overrides do not apply because LUT assets are legacy-only.
fn pack_program_uniforms(
    pass: &EffectPass,
    width: u32,
    height: u32,
    time: f32,
) -> EffectUniformBuffer {
    pack_effect_uniforms(pass, width, height, time, None)
}

/// Synthesize the fixed Direct layout for a legacy registration so Direct is
/// an ordinary entry of the same registry rather than a second code path.
fn legacy_program_bindings(
    signature: &ShaderSignature,
    supports_storage_buffers: bool,
) -> Vec<BindingDecl> {
    let mut bindings = vec![
        BindingDecl {
            group: 0,
            binding: 0,
            kind: BindingKind::Texture { filterable: true },
        },
        BindingDecl {
            group: 0,
            binding: 1,
            kind: BindingKind::Sampler,
        },
        BindingDecl {
            group: 1,
            binding: 0,
            kind: BindingKind::Uniform,
        },
    ];
    if supports_storage_buffers {
        bindings.push(BindingDecl {
            group: 1,
            binding: 1,
            kind: BindingKind::Calibration,
        });
    }
    if signature.with_aux {
        bindings.push(BindingDecl {
            group: 2,
            binding: 0,
            kind: BindingKind::Texture { filterable: true },
        });
        bindings.push(BindingDecl {
            group: 2,
            binding: 1,
            kind: BindingKind::Sampler,
        });
    }
    bindings
}

fn binding_layout_entry(decl: &BindingDecl, stage: ShaderStage) -> wgpu::BindGroupLayoutEntry {
    let visibility = match stage {
        ShaderStage::Fragment => wgpu::ShaderStages::FRAGMENT,
        ShaderStage::Compute => wgpu::ShaderStages::COMPUTE,
    };
    let ty = match &decl.kind {
        BindingKind::Uniform => wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: false,
            min_binding_size: wgpu::BufferSize::new(
                std::mem::size_of::<EffectUniformBuffer>() as u64
            ),
        },
        BindingKind::Texture { filterable } => wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float {
                filterable: *filterable,
            },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        BindingKind::Sampler => wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
        BindingKind::Calibration => wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only: true },
            has_dynamic_offset: false,
            min_binding_size: wgpu::BufferSize::new(4),
        },
        // Declared storage sizes are advisory. A fixed floor below the element
        // size of the shader's buffer struct makes wgpu reject an otherwise
        // valid program ("Buffer structure size 48 ... greater than the given
        // `min_binding_size`"), which is exactly what the Adaptive panorama
        // compute programs declare. Leave the minimum to the shader so wgpu
        // validates the bound buffers against what the WGSL actually reads.
        BindingKind::Storage {
            read_only,
            min_size: _,
        } => wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage {
                read_only: *read_only,
            },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
    };
    wgpu::BindGroupLayoutEntry {
        binding: decl.binding,
        visibility,
        ty,
        count: None,
    }
}
