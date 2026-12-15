use crate::{GpuContext, wgpu};

#[cfg(target_os = "windows")]
pub struct YuvConverter {
    pipeline: wgpu::RenderPipeline,
    full_range_pipeline: wgpu::RenderPipeline,
    luma_pipeline: wgpu::RenderPipeline,
    source_layout: wgpu::BindGroupLayout,
}

#[cfg(target_os = "windows")]
impl YuvConverter {
    pub fn new(context: &GpuContext) -> Self {
        let source_layout =
            context
                .device()
                .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                    label: Some("native-codec-yuv-source-layout"),
                    entries: &[
                        wgpu::BindGroupLayoutEntry {
                            binding: 0,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Texture {
                                multisampled: false,
                                view_dimension: wgpu::TextureViewDimension::D2,
                                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            },
                            count: None,
                        },
                        wgpu::BindGroupLayoutEntry {
                            binding: 1,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Texture {
                                multisampled: false,
                                view_dimension: wgpu::TextureViewDimension::D2,
                                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            },
                            count: None,
                        },
                        wgpu::BindGroupLayoutEntry {
                            binding: 2,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                            count: None,
                        },
                    ],
                });
        let layout = context
            .device()
            .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("native-codec-yuv-pipeline-layout"),
                bind_group_layouts: &[Some(&source_layout)],
                immediate_size: 0,
            });
        let shader = context.device().create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("native-codec-yuv-shader"),
            source: wgpu::ShaderSource::Wgsl(std::borrow::Cow::Borrowed(r#"
                struct VertexOutput {
                    @builtin(position) position: vec4f,
                    @location(0) uv: vec2f,
                }
                @vertex fn vertex_main(@builtin(vertex_index) index: u32) -> VertexOutput {
                    var positions = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(-1.0, 1.0), vec2f(3.0, 1.0));
                    var output: VertexOutput;
                    output.position = vec4f(positions[index], 0.0, 1.0);
                    output.uv = output.position.xy * vec2f(0.5, -0.5) + vec2f(0.5);
                    return output;
                }
                @group(0) @binding(0) var y_texture: texture_2d<f32>;
                @group(0) @binding(1) var uv_texture: texture_2d<f32>;
                @group(0) @binding(2) var source_sampler: sampler;
                // Decoded broadcast video is limited range: luma occupies
                // [16,235] and chroma [16,240] of the 8-bit span, so sampling
                // the planes directly lifts blacks to ~16/255 and caps whites
                // at ~235/255. The Web path hands `VideoFrame` to the browser,
                // which applies this expansion itself; the native path must
                // match it or the same media looks washed out whenever a
                // native codec backend is selected.
                //
                // One shader serves both NV12 (R8Unorm) and P010 (R16Unorm).
                // P010 carries 10-bit limited range ([64,940] of 1023) shifted
                // left by 6 into the 16-bit container, which normalises to
                // 0.0625/0.9180 against 8-bit's 0.0627/0.9216. Reusing the
                // 8-bit constants therefore leaves P010 white at 253.9/255
                // instead of 255 — a 0.4% shortfall, below an 8-bit step and
                // far smaller than the ~16/255 black lift this replaces.
                // Exact P010 handling needs a per-format uniform; add one if
                // HDR grading ever depends on that last step.
                override full_range: bool = false;
                @fragment fn luma_main(input: VertexOutput) -> @location(0) vec4f {
                    let y = textureLoad(y_texture, vec2i(input.position.xy), 0).r;
                    return vec4f(y, 0.0, 0.0, 1.0);
                }
                const LUMA_SCALE: f32 = 255.0 / 219.0;
                const LUMA_OFFSET: f32 = 16.0 / 255.0;
                const CHROMA_SCALE: f32 = 255.0 / 224.0;
                @fragment fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
                    let raw_y = textureSampleLevel(y_texture, source_sampler, input.uv, 0.0).r;
                    let raw_chroma = textureSampleLevel(uv_texture, source_sampler, input.uv, 0.0).rg;
                    let y = select((raw_y - LUMA_OFFSET) * LUMA_SCALE, raw_y, full_range);
                    let chroma_offset = select(0.5, 128.0 / 255.0, full_range);
                    let chroma = (raw_chroma - vec2f(chroma_offset)) *
                        select(CHROMA_SCALE, 1.0, full_range);
                    let rgb = vec3f(
                        y + 1.5748 * chroma.y,
                        y - 0.1873 * chroma.x - 0.4681 * chroma.y,
                        y + 1.8556 * chroma.x,
                    );
                    return vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), 1.0);
                }
            "#)),
        });
        let create_pipeline = |entry, format, constants: &[(&str, f64)]| {
            context
                .device()
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("native-codec-yuv-pipeline"),
                    layout: Some(&layout),
                    vertex: wgpu::VertexState {
                        module: &shader,
                        entry_point: Some("vertex_main"),
                        buffers: &[],
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: &shader,
                        entry_point: Some(entry),
                        targets: &[Some(wgpu::ColorTargetState {
                            format,
                            blend: None,
                            write_mask: wgpu::ColorWrites::ALL,
                        })],
                        compilation_options: wgpu::PipelineCompilationOptions {
                            constants,
                            ..Default::default()
                        },
                    }),
                    primitive: wgpu::PrimitiveState::default(),
                    depth_stencil: None,
                    multisample: wgpu::MultisampleState::default(),
                    multiview_mask: None,
                    cache: None,
                })
        };
        Self {
            pipeline: create_pipeline("fragment_main", context.texture_format(), &[]),
            full_range_pipeline: create_pipeline(
                "fragment_main",
                context.texture_format(),
                &[("full_range", 1.0)],
            ),
            luma_pipeline: create_pipeline("luma_main", wgpu::TextureFormat::R8Unorm, &[]),
            source_layout,
        }
    }

    pub fn convert(
        &self,
        context: &GpuContext,
        y_texture: &wgpu::Texture,
        uv_texture: &wgpu::Texture,
        width: u32,
        height: u32,
    ) -> wgpu::Texture {
        let output = context.create_render_texture(width, height, "native-codec-yuv-output");
        self.convert_into(context, y_texture, uv_texture, &output);
        output
    }

    pub fn convert_into(
        &self,
        context: &GpuContext,
        y_texture: &wgpu::Texture,
        uv_texture: &wgpu::Texture,
        output: &wgpu::Texture,
    ) {
        let y_view = y_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let uv_view = uv_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("native-codec-yuv-conversion"),
                });
        self.encode_views_into(context, &mut encoder, &y_view, &uv_view, output);
        context.queue().submit([encoder.finish()]);
    }

    /// Convert borrowed plane views, including views into the original NV12
    /// decoder array. The caller submits and returns external resource states
    /// in the same encoder before releasing the producer's lease.
    pub fn encode_views_into(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        y_view: &wgpu::TextureView,
        uv_view: &wgpu::TextureView,
        output: &wgpu::Texture,
    ) {
        self.encode_publication(context, encoder, y_view, uv_view, output, false, None);
    }

    /// Publish the RGB frame and optionally keep its NV12 luma in an owned texture.
    /// Both reads of the decoder planes finish under the caller's original lease.
    #[allow(clippy::too_many_arguments)]
    pub fn encode_publication(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        y_view: &wgpu::TextureView,
        uv_view: &wgpu::TextureView,
        output: &wgpu::Texture,
        full_range: bool,
        luma: Option<&wgpu::Texture>,
    ) {
        let bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("native-codec-yuv-bind-group"),
                layout: &self.source_layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(y_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(uv_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });
        let pipeline = if full_range {
            &self.full_range_pipeline
        } else {
            &self.pipeline
        };
        Self::draw(encoder, &bind_group, pipeline, output);
        if let Some(luma) = luma {
            Self::draw(encoder, &bind_group, &self.luma_pipeline, luma);
        }
    }

    fn draw(
        encoder: &mut wgpu::CommandEncoder,
        bind_group: &wgpu::BindGroup,
        pipeline: &wgpu::RenderPipeline,
        output: &wgpu::Texture,
    ) {
        let output_view = output.create_view(&wgpu::TextureViewDescriptor::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("native-codec-yuv-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &output_view,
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
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, bind_group, &[]);
            pass.draw(0..3, 0..1);
        }
    }
}
