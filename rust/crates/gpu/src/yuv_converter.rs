use crate::{GpuContext, wgpu};
#[cfg(target_os = "windows")]
use std::sync::OnceLock;

#[cfg(target_os = "windows")]
pub struct YuvConverter {
    pipeline_layout: wgpu::PipelineLayout,
    shader: wgpu::ShaderModule,
    texture_format: wgpu::TextureFormat,
    pipeline: OnceLock<wgpu::RenderPipeline>,
    full_range_pipeline: OnceLock<wgpu::RenderPipeline>,
    p010_pipeline: OnceLock<wgpu::RenderPipeline>,
    p010_full_range_pipeline: OnceLock<wgpu::RenderPipeline>,
    luma_full_pipeline: OnceLock<wgpu::RenderPipeline>,
    luma_limited_pipeline: OnceLock<wgpu::RenderPipeline>,
    luma_p010_pipeline: OnceLock<wgpu::RenderPipeline>,
    luma_p010_full_pipeline: OnceLock<wgpu::RenderPipeline>,
    rgb_luma_limited_pipeline: OnceLock<wgpu::RenderPipeline>,
    rgb_luma_full_pipeline: OnceLock<wgpu::RenderPipeline>,
    rgb_luma_p010_pipeline: OnceLock<wgpu::RenderPipeline>,
    rgb_luma_p010_full_pipeline: OnceLock<wgpu::RenderPipeline>,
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
                // P010 stores each 10-bit sample in the high bits of a 16-bit word.
                override full_range: bool = false;
                override p010: bool = false;
                const P010_TO_CODE: f32 = 65535.0 / 64.0;
                fn p010_y(raw_y: f32) -> f32 {
                    let y = raw_y * P010_TO_CODE;
                    return select((y - 64.0) / 876.0, y / 1023.0, full_range);
                }
                @fragment fn luma_main(input: VertexOutput) -> @location(0) vec4f {
                    let raw_y = textureLoad(y_texture, vec2i(input.position.xy), 0).r;
                    let y8 = (raw_y * 255.0 - 16.0) / 219.0;
                    let y = select(select(y8, raw_y, full_range), p010_y(raw_y), p010);
                    return vec4f(clamp(y, 0.0, 1.0), 0.0, 0.0, 1.0);
                }
                const LUMA_SCALE: f32 = 255.0 / 219.0;
                const LUMA_OFFSET: f32 = 16.0 / 255.0;
                const CHROMA_SCALE: f32 = 255.0 / 224.0;
                @fragment fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
                    let raw_y = textureSampleLevel(y_texture, source_sampler, input.uv, 0.0).r;
                    let raw_chroma = textureSampleLevel(uv_texture, source_sampler, input.uv, 0.0).rg;
                    let y8 = select((raw_y - LUMA_OFFSET) * LUMA_SCALE, raw_y, full_range);
                    let chroma_offset = select(0.5, 128.0 / 255.0, full_range);
                    let chroma8 = (raw_chroma - vec2f(chroma_offset)) *
                        select(CHROMA_SCALE, 1.0, full_range);
                    let chroma10 = (raw_chroma * P010_TO_CODE - vec2f(512.0)) /
                        select(896.0, 1023.0, full_range);
                    let y = select(y8, p010_y(raw_y), p010);
                    let chroma = select(chroma8, chroma10, p010);
                    let rgb = vec3f(
                        y + 1.5748 * chroma.y,
                        y - 0.1873 * chroma.x - 0.4681 * chroma.y,
                        y + 1.8556 * chroma.x,
                    );
                    return vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), 1.0);
                }
                struct RgbLumaOutput {
                    @location(0) rgb: vec4f,
                    @location(1) luma: vec4f,
                }
                @fragment fn fragment_with_luma_main(input: VertexOutput) -> RgbLumaOutput {
                    let raw_y = textureLoad(y_texture, vec2i(input.position.xy), 0).r;
                    let raw_chroma = textureSampleLevel(uv_texture, source_sampler, input.uv, 0.0).rg;
                    let y8 = select((raw_y * 255.0 - 16.0) / 219.0, raw_y, full_range);
                    let chroma_offset = select(0.5, 128.0 / 255.0, full_range);
                    let chroma8 = (raw_chroma - vec2f(chroma_offset)) *
                        select(CHROMA_SCALE, 1.0, full_range);
                    let chroma10 = (raw_chroma * P010_TO_CODE - vec2f(512.0)) /
                        select(896.0, 1023.0, full_range);
                    let y = select(y8, p010_y(raw_y), p010);
                    let chroma = select(chroma8, chroma10, p010);
                    let rgb = vec3f(
                        y + 1.5748 * chroma.y,
                        y - 0.1873 * chroma.x - 0.4681 * chroma.y,
                        y + 1.8556 * chroma.x,
                    );
                    return RgbLumaOutput(
                        vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), 1.0),
                        vec4f(clamp(y, 0.0, 1.0), 0.0, 0.0, 1.0),
                    );
                }
            "#)),
        });
        Self {
            pipeline_layout: layout,
            shader,
            texture_format: context.texture_format(),
            pipeline: OnceLock::new(),
            full_range_pipeline: OnceLock::new(),
            p010_pipeline: OnceLock::new(),
            p010_full_range_pipeline: OnceLock::new(),
            luma_full_pipeline: OnceLock::new(),
            luma_limited_pipeline: OnceLock::new(),
            luma_p010_pipeline: OnceLock::new(),
            luma_p010_full_pipeline: OnceLock::new(),
            rgb_luma_limited_pipeline: OnceLock::new(),
            rgb_luma_full_pipeline: OnceLock::new(),
            rgb_luma_p010_pipeline: OnceLock::new(),
            rgb_luma_p010_full_pipeline: OnceLock::new(),
            source_layout,
        }
    }

    fn get_or_create_mrt_pipeline<'a>(
        &'a self,
        context: &GpuContext,
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        luma_format: wgpu::TextureFormat,
        constants: &[(&str, f64)],
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            context
                .device()
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("native-codec-yuv-mrt-pipeline"),
                    layout: Some(&self.pipeline_layout),
                    vertex: wgpu::VertexState {
                        module: &self.shader,
                        entry_point: Some("vertex_main"),
                        buffers: &[],
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: &self.shader,
                        entry_point: Some("fragment_with_luma_main"),
                        targets: &[
                            Some(wgpu::ColorTargetState {
                                format: self.texture_format,
                                blend: None,
                                write_mask: wgpu::ColorWrites::ALL,
                            }),
                            Some(wgpu::ColorTargetState {
                                format: luma_format,
                                blend: None,
                                write_mask: wgpu::ColorWrites::ALL,
                            }),
                        ],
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
        })
    }

    fn get_or_create_pipeline<'a>(
        &'a self,
        context: &GpuContext,
        slot: &'a OnceLock<wgpu::RenderPipeline>,
        entry: &'static str,
        format: wgpu::TextureFormat,
        constants: &[(&str, f64)],
    ) -> &'a wgpu::RenderPipeline {
        slot.get_or_init(|| {
            context
                .device()
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("native-codec-yuv-pipeline"),
                    layout: Some(&self.pipeline_layout),
                    vertex: wgpu::VertexState {
                        module: &self.shader,
                        entry_point: Some("vertex_main"),
                        buffers: &[],
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: &self.shader,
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
        })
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
        self.encode_publication(
            context, encoder, y_view, uv_view, output, false, false, None,
        );
    }

    /// Publish RGB and optionally retain normalized decoder luma for analysis.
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
        p010: bool,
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
        if let Some(luma) = luma {
            if luma.width() == output.width() && luma.height() == output.height() {
                let mrt_pipeline = match (p010, full_range) {
                    (false, false) => self.get_or_create_mrt_pipeline(
                        context,
                        &self.rgb_luma_limited_pipeline,
                        wgpu::TextureFormat::R16Float,
                        &[],
                    ),
                    (false, true) => self.get_or_create_mrt_pipeline(
                        context,
                        &self.rgb_luma_full_pipeline,
                        wgpu::TextureFormat::R8Unorm,
                        &[("full_range", 1.0)],
                    ),
                    (true, false) => self.get_or_create_mrt_pipeline(
                        context,
                        &self.rgb_luma_p010_pipeline,
                        wgpu::TextureFormat::R16Float,
                        &[("p010", 1.0)],
                    ),
                    (true, true) => self.get_or_create_mrt_pipeline(
                        context,
                        &self.rgb_luma_p010_full_pipeline,
                        wgpu::TextureFormat::R16Float,
                        &[("p010", 1.0), ("full_range", 1.0)],
                    ),
                };
                Self::draw_mrt(encoder, &bind_group, mrt_pipeline, output, luma);
                return;
            }
        }
        let rgb_pipeline = match (p010, full_range) {
            (false, false) => self.get_or_create_pipeline(
                context,
                &self.pipeline,
                "fragment_main",
                self.texture_format,
                &[],
            ),
            (false, true) => self.get_or_create_pipeline(
                context,
                &self.full_range_pipeline,
                "fragment_main",
                self.texture_format,
                &[("full_range", 1.0)],
            ),
            (true, false) => self.get_or_create_pipeline(
                context,
                &self.p010_pipeline,
                "fragment_main",
                self.texture_format,
                &[("p010", 1.0)],
            ),
            (true, true) => self.get_or_create_pipeline(
                context,
                &self.p010_full_range_pipeline,
                "fragment_main",
                self.texture_format,
                &[("p010", 1.0), ("full_range", 1.0)],
            ),
        };
        Self::draw(encoder, &bind_group, rgb_pipeline, output);
        if let Some(luma) = luma {
            let luma_pipeline = match (p010, full_range) {
                (false, false) => self.get_or_create_pipeline(
                    context,
                    &self.luma_limited_pipeline,
                    "luma_main",
                    wgpu::TextureFormat::R16Float,
                    &[],
                ),
                (false, true) => self.get_or_create_pipeline(
                    context,
                    &self.luma_full_pipeline,
                    "luma_main",
                    wgpu::TextureFormat::R8Unorm,
                    &[("full_range", 1.0)],
                ),
                (true, false) => self.get_or_create_pipeline(
                    context,
                    &self.luma_p010_pipeline,
                    "luma_main",
                    wgpu::TextureFormat::R16Float,
                    &[("p010", 1.0)],
                ),
                (true, true) => self.get_or_create_pipeline(
                    context,
                    &self.luma_p010_full_pipeline,
                    "luma_main",
                    wgpu::TextureFormat::R16Float,
                    &[("p010", 1.0), ("full_range", 1.0)],
                ),
            };
            Self::draw(encoder, &bind_group, luma_pipeline, luma);
        }
    }

    fn draw_mrt(
        encoder: &mut wgpu::CommandEncoder,
        bind_group: &wgpu::BindGroup,
        pipeline: &wgpu::RenderPipeline,
        output: &wgpu::Texture,
        luma: &wgpu::Texture,
    ) {
        let output_view = output.create_view(&wgpu::TextureViewDescriptor::default());
        let luma_view = luma.create_view(&wgpu::TextureViewDescriptor::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("native-codec-yuv-mrt-pass"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &output_view,
                        resolve_target: None,
                        depth_slice: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &luma_view,
                        resolve_target: None,
                        depth_slice: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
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

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    fn read_texture_bytes(
        context: &GpuContext,
        texture: &wgpu::Texture,
        bytes_per_pixel: u32,
    ) -> Vec<u8> {
        let width = texture.width();
        let height = texture.height();
        let unpadded = width * bytes_per_pixel;
        let padded = unpadded.div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT)
            * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let staging = context.device().create_buffer(&wgpu::BufferDescriptor {
            label: Some("yuv-mrt-test-readback"),
            size: u64::from(padded) * u64::from(height),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = context
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        encoder.copy_texture_to_buffer(
            texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        context.queue().submit([encoder.finish()]);
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = context.device().poll(wgpu::PollType::wait_indefinitely());
        rx.recv().unwrap().unwrap();
        let mapped = slice.get_mapped_range();
        let mut out = Vec::with_capacity((unpadded * height) as usize);
        for row in 0..height as usize {
            let start = row * padded as usize;
            out.extend_from_slice(&mapped[start..start + unpadded as usize]);
        }
        drop(mapped);
        staging.unmap();
        out
    }

    #[test]
    fn mrt_publication_matches_rgb_only_and_produces_expected_luma_for_all_variants() {
        let Ok(context) = pollster::block_on(GpuContext::new_native()) else {
            return;
        };
        let converter = YuvConverter::new(&context);
        let (w, h) = (8u32, 8u32);

        for (p010, full_range) in [(false, false), (false, true), (true, false), (true, true)] {
            let y_format = if p010 {
                wgpu::TextureFormat::R16Unorm
            } else {
                wgpu::TextureFormat::R8Unorm
            };
            let uv_format = if p010 {
                wgpu::TextureFormat::Rg16Unorm
            } else {
                wgpu::TextureFormat::Rg8Unorm
            };
            let y_tex = context.device().create_texture(&wgpu::TextureDescriptor {
                label: Some("test-y"),
                size: wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: y_format,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let uv_tex = context.device().create_texture(&wgpu::TextureDescriptor {
                label: Some("test-uv"),
                size: wgpu::Extent3d {
                    width: w / 2,
                    height: h / 2,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: uv_format,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });

            if p010 {
                let y_code: u16 = 512 << 6;
                let uv_code: u16 = 512 << 6;
                let y_data: Vec<u16> = vec![y_code; (w * h) as usize];
                let uv_data: Vec<u16> = vec![uv_code; ((w / 2) * (h / 2) * 2) as usize];
                context.queue().write_texture(
                    y_tex.as_image_copy(),
                    bytemuck::cast_slice(&y_data),
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(w * 2),
                        rows_per_image: Some(h),
                    },
                    wgpu::Extent3d {
                        width: w,
                        height: h,
                        depth_or_array_layers: 1,
                    },
                );
                context.queue().write_texture(
                    uv_tex.as_image_copy(),
                    bytemuck::cast_slice(&uv_data),
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some((w / 2) * 4),
                        rows_per_image: Some(h / 2),
                    },
                    wgpu::Extent3d {
                        width: w / 2,
                        height: h / 2,
                        depth_or_array_layers: 1,
                    },
                );
            } else {
                let y_data = vec![128u8; (w * h) as usize];
                let uv_data = vec![128u8; ((w / 2) * (h / 2) * 2) as usize];
                context.queue().write_texture(
                    y_tex.as_image_copy(),
                    &y_data,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(w),
                        rows_per_image: Some(h),
                    },
                    wgpu::Extent3d {
                        width: w,
                        height: h,
                        depth_or_array_layers: 1,
                    },
                );
                context.queue().write_texture(
                    uv_tex.as_image_copy(),
                    &uv_data,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some((w / 2) * 2),
                        rows_per_image: Some(h / 2),
                    },
                    wgpu::Extent3d {
                        width: w / 2,
                        height: h / 2,
                        depth_or_array_layers: 1,
                    },
                );
            }

            let y_view = y_tex.create_view(&wgpu::TextureViewDescriptor::default());
            let uv_view = uv_tex.create_view(&wgpu::TextureViewDescriptor::default());
            let rgb_only = context.create_render_texture(w, h, "test-rgb-only");
            let rgb_mrt = context.create_render_texture(w, h, "test-rgb-mrt");
            let luma_format = if !p010 && full_range {
                wgpu::TextureFormat::R8Unorm
            } else {
                wgpu::TextureFormat::R16Float
            };
            let luma_mrt = context.device().create_texture(&wgpu::TextureDescriptor {
                label: Some("test-luma-mrt"),
                size: wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: luma_format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            });
            let mut encoder = context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
            converter.encode_publication(
                &context,
                &mut encoder,
                &y_view,
                &uv_view,
                &rgb_only,
                full_range,
                p010,
                None,
            );
            converter.encode_publication(
                &context,
                &mut encoder,
                &y_view,
                &uv_view,
                &rgb_mrt,
                full_range,
                p010,
                Some(&luma_mrt),
            );
            context.queue().submit([encoder.finish()]);

            let rgb_only_bytes = read_texture_bytes(&context, &rgb_only, 4);
            let rgb_mrt_bytes = read_texture_bytes(&context, &rgb_mrt, 4);
            assert_eq!(
                rgb_mrt_bytes, rgb_only_bytes,
                "MRT RGB output must match RGB-only output (p010={p010}, full_range={full_range})"
            );

            let luma_bpp = if luma_format == wgpu::TextureFormat::R8Unorm {
                1
            } else {
                2
            };
            let luma_bytes = read_texture_bytes(&context, &luma_mrt, luma_bpp);
            assert!(
                luma_bytes.iter().any(|&b| b != 0),
                "MRT luma attachment must be populated (p010={p010}, full_range={full_range})"
            );
            if luma_format == wgpu::TextureFormat::R8Unorm {
                assert_eq!(luma_bytes[0], 128, "NV12 full-range luma must match 128");
            }
        }
    }
}
