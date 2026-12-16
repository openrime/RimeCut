#![cfg(target_arch = "wasm32")]

use gpu::{GpuContext, wgpu};
use wasm_bindgen::JsValue;

#[derive(Default)]
pub(crate) struct VideoUploadCorrection {
    pipeline: Option<wgpu::RenderPipeline>,
    staging: Option<wgpu::Texture>,
}

impl VideoUploadCorrection {
    pub(crate) fn release_staging(&mut self) {
        self.staging = None;
    }

    pub(crate) fn write(
        &mut self,
        context: &GpuContext,
        frame: &web_sys::VideoFrame,
        target: &wgpu::Texture,
        width: u32,
        height: u32,
    ) -> Result<(), JsValue> {
        let staging = self.staging.get_or_insert_with(|| {
            context.create_render_texture(width, height, "video-upload-encoded-rgb")
        });
        if staging.width() != width || staging.height() != height {
            *staging = context.create_render_texture(width, height, "video-upload-encoded-rgb");
        }
        context.write_video_frame_to_texture(frame, staging, width, height)?;

        let pipeline = self.pipeline.get_or_insert_with(|| {
            let shader = context
                .device()
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("video-upload-srgb-to-gamma22"),
                    source: wgpu::ShaderSource::Wgsl(include_str!("video_upload.wgsl").into()),
                });
            context
                .device()
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("video-upload-srgb-to-gamma22"),
                    layout: None,
                    vertex: wgpu::VertexState {
                        module: &shader,
                        entry_point: Some("vertex_main"),
                        compilation_options: Default::default(),
                        buffers: &[],
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: &shader,
                        entry_point: Some("fragment_main"),
                        compilation_options: Default::default(),
                        targets: &[Some(wgpu::ColorTargetState {
                            format: context.texture_format(),
                            blend: None,
                            write_mask: wgpu::ColorWrites::ALL,
                        })],
                    }),
                    primitive: Default::default(),
                    depth_stencil: None,
                    multisample: Default::default(),
                    multiview_mask: None,
                    cache: None,
                })
        });
        let staging_view = staging.create_view(&Default::default());
        let bindings = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("video-upload-source"),
                layout: &pipeline.get_bind_group_layout(0),
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&staging_view),
                }],
            });
        let target_view = target.create_view(&Default::default());
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("video-upload-correct"),
                });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("video-upload-correct"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &bindings, &[]);
            pass.draw(0..3, 0..1);
        }
        context.queue().submit([encoder.finish()]);
        Ok(())
    }
}
