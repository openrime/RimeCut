//! Bounded, single-exposure GPU scopes on the caller's shared device.
use gpu::{GpuContext, wgpu};
use wgpu::util::DeviceExt;

/// Maximum sampled input dimension and each atlas tile dimension.
pub const SCOPE_SIZE: u32 = 320;
/// Atlas order: Parade, Overlay, Vectorscope; height is [`SCOPE_SIZE`].
pub const SCOPE_ATLAS_WIDTH: u32 = 960;
/// RGB Parade subscription bit.
pub const SCOPE_PARADE: u32 = 1;
/// RGB Overlay subscription bit.
pub const SCOPE_OVERLAY: u32 = 2;
/// BT.601 full-range CbCr subscription bit.
pub const SCOPE_VECTORSCOPE: u32 = 4;
/// All supported subscription bits.
pub const SCOPE_ALL: u32 = 7;
const BIN_BYTES: u64 = (3 * 320 * 256 + 256 * 256) * 4;

/// Synchronous capability/input errors; device loss/validation remains wgpu-owned.
#[derive(Debug, thiserror::Error)]
pub enum ScopeGpuError {
    #[error("GPU scopes require compute, fragment storage and a 1245184-byte storage binding")]
    UnsupportedDevice,
    #[error(
        "scope input must be single-sampled 2D RGBA8Unorm, one layer, 1..=320 per axis, with TEXTURE_BINDING usage"
    )]
    InvalidInput,
    #[error("unknown scope subscription bits: {0:#x}")]
    InvalidMask(u32),
}

/// Reusable bins/pipelines; no device creation, submission, waiting or CPU readback.
/// All arguments must belong to the same shared device used at construction.
/// Encodes may share one submission: immutable mask bindings avoid uniform races.
/// Drop after the caller drains in-flight work to release scope-owned resources.
pub struct ScopeGpuPipeline {
    bins: wgpu::Buffer,
    peaks: wgpu::Buffer,
    compute_groups: Vec<wgpu::BindGroup>,
    render_groups: Vec<wgpu::BindGroup>,
    input_layout: wgpu::BindGroupLayout,
    input: Option<(wgpu::Texture, wgpu::BindGroup)>,
    accumulate: wgpu::ComputePipeline,
    reduce: wgpu::ComputePipeline,
    render: wgpu::RenderPipeline,
}
impl ScopeGpuPipeline {
    /// Allocate fixed-size resources once on `context`; unsupported devices error.
    pub fn new(context: &GpuContext) -> Result<Self, ScopeGpuError> {
        let device = context.device();
        let limits = device.limits();
        if limits.max_storage_buffers_per_shader_stage < 2
            || limits.max_storage_buffer_binding_size < BIN_BYTES
            || limits.max_buffer_size < BIN_BYTES
            || limits.max_compute_invocations_per_workgroup < 64
            || limits.max_compute_workgroup_size_x < 64
            || limits.max_compute_workgroup_size_y < 8
            || limits.max_compute_workgroups_per_dimension < 3840
            || !context
                .adapter()
                .get_downlevel_capabilities()
                .flags
                .contains(
                    wgpu::DownlevelFlags::COMPUTE_SHADERS | wgpu::DownlevelFlags::FRAGMENT_STORAGE,
                )
        {
            return Err(ScopeGpuError::UnsupportedDevice);
        }
        let buffer = |size| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("scope-statistics"),
                size,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };
        let bins = buffer(BIN_BYTES);
        let peaks = buffer(12);
        let layout = |read_only, visibility| {
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("scope-statistics-layout"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Storage { read_only },
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Storage { read_only },
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 2,
                        visibility,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Uniform,
                            has_dynamic_offset: false,
                            min_binding_size: None,
                        },
                        count: None,
                    },
                ],
            })
        };
        let compute_layout = layout(false, wgpu::ShaderStages::COMPUTE);
        let render_layout = layout(true, wgpu::ShaderStages::FRAGMENT);
        let input_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("scope-input-layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::COMPUTE,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let mut compute_groups = Vec::with_capacity(8);
        let mut render_groups = Vec::with_capacity(8);
        for mask in 0u32..8 {
            let uniform = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("scope-mask"),
                contents: bytemuck::cast_slice(&[mask, 0, 0, 0]),
                usage: wgpu::BufferUsages::UNIFORM,
            });
            let group = |layout| {
                device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("scope-statistics-group"),
                    layout,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: bins.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: peaks.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: uniform.as_entire_binding(),
                        },
                    ],
                })
            };
            compute_groups.push(group(&compute_layout));
            render_groups.push(group(&render_layout));
        }
        let compute_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("scope-compute"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shaders/scope_compute.wgsl").into()),
        });
        let compute_pipeline_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: None,
                bind_group_layouts: &[Some(&compute_layout), Some(&input_layout)],
                immediate_size: 0,
            });
        let compute = |entry| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: Some(&compute_pipeline_layout),
                module: &compute_shader,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        let accumulate = compute("accumulate");
        let reduce = compute("reduce");
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("scope-render"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shaders/scope_render.wgsl").into()),
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[Some(&render_layout)],
            immediate_size: 0,
        });
        let render = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("scope-atlas"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vertex_main"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fragment_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        Ok(Self {
            bins,
            peaks,
            compute_groups,
            render_groups,
            input_layout,
            input: None,
            accumulate,
            reduce,
            render,
        })
    }
    /// Encode clear → accumulate → peak reduction → atlas rendering.
    /// Input is already sampled/quantized RGBA8, alpha ignored (no gamma transform).
    /// Output must be a 960×320 single-sampled RGBA8Unorm render attachment view.
    /// Unknown mask bits and invalid input return before recording any commands.
    /// Mask zero clears the atlas to opaque black; disabled tiles are opaque black.
    /// RGB level = floor((319-y)*255/319); Parade widths are 106/107/107,
    /// merging base bins by floor(base_x*channel_width/320). Cb right, Cr up.
    /// Reuses the input binding until texture identity changes; no large frame allocations.
    pub fn encode(
        &mut self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        input: &wgpu::Texture,
        output: &wgpu::TextureView,
        kinds_mask: u32,
    ) -> Result<(), ScopeGpuError> {
        if kinds_mask & !SCOPE_ALL != 0 {
            return Err(ScopeGpuError::InvalidMask(kinds_mask));
        }
        if input.dimension() != wgpu::TextureDimension::D2
            || input.depth_or_array_layers() != 1
            || input.sample_count() != 1
            || input.format() != wgpu::TextureFormat::Rgba8Unorm
            || input.width() == 0
            || input.height() == 0
            || input.width() > SCOPE_SIZE
            || input.height() > SCOPE_SIZE
            || !input.usage().contains(wgpu::TextureUsages::TEXTURE_BINDING)
        {
            return Err(ScopeGpuError::InvalidInput);
        }
        if !self
            .input
            .as_ref()
            .is_some_and(|(texture, _)| texture == input)
        {
            let view = input.create_view(&wgpu::TextureViewDescriptor {
                mip_level_count: Some(1),
                ..Default::default()
            });
            let group = context
                .device()
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("scope-input"),
                    layout: &self.input_layout,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    }],
                });
            self.input = Some((input.clone(), group));
        }
        let Some((_, input_group)) = &self.input else {
            return Err(ScopeGpuError::InvalidInput);
        };
        encoder.clear_buffer(&self.bins, 0, None);
        encoder.clear_buffer(&self.peaks, 0, None);
        {
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("scope-accumulate-reduce"),
                timestamp_writes: None,
            });
            pass.set_bind_group(0, &self.compute_groups[kinds_mask as usize], &[]);
            pass.set_bind_group(1, input_group, &[]);
            pass.set_pipeline(&self.accumulate);
            pass.dispatch_workgroups(input.width().div_ceil(8), input.height().div_ceil(8), 1);
            pass.set_pipeline(&self.reduce);
            pass.dispatch_workgroups(3840, 1, 1);
        }
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("scope-atlas"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: output,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.render);
            pass.set_bind_group(0, &self.render_groups[kinds_mask as usize], &[]);
            pass.set_viewport(0.0, 0.0, 960.0, 320.0, 0.0, 1.0);
            pass.draw(0..3, 0..1);
        }
        Ok(())
    }
}
