use std::collections::HashMap;
use std::sync::RwLock;

use bytemuck::{Pod, Zeroable};
use effects::UniformValue;
use gpu::{GpuContext, wgpu};
use thiserror::Error;
use wgpu::util::DeviceExt;

use crate::types::TransitionPass;

const TRANSITION_VERTEX_SOURCE: &str = include_str!("shaders/transition_vertex.wgsl");
const FADE_SHADER_SOURCE: &str = include_str!("shaders/fade.wgsl");
const WIPE_LEFT_SHADER_SOURCE: &str = include_str!("shaders/wipe_left.wgsl");
const DIRECTIONAL_WIPE_SHADER_SOURCE: &str = include_str!("shaders/directional_wipe.wgsl");
const CIRCLE_OPEN_SHADER_SOURCE: &str = include_str!("shaders/circle_open.wgsl");
const CROSS_ZOOM_SHADER_SOURCE: &str = include_str!("shaders/cross_zoom.wgsl");
const ADVANCED_MOSAIC_SHADER_SOURCE: &str = include_str!("shaders/advanced_mosaic.wgsl");
const ANGULAR_SHADER_SOURCE: &str = include_str!("shaders/angular.wgsl");
const BLOCK_DISSOLVE_SHADER_SOURCE: &str = include_str!("shaders/block_dissolve.wgsl");
const BOOK_FLIP_SHADER_SOURCE: &str = include_str!("shaders/book_flip.wgsl");
const BOUNCE_SHADER_SOURCE: &str = include_str!("shaders/bounce.wgsl");
const BOW_TIE_HORIZONTAL_SHADER_SOURCE: &str = include_str!("shaders/bow_tie_horizontal.wgsl");
const BOW_TIE_VERTICAL_SHADER_SOURCE: &str = include_str!("shaders/bow_tie_vertical.wgsl");
const BOW_TIE_WITH_PARAMETER_SHADER_SOURCE: &str =
    include_str!("shaders/bow_tie_with_parameter.wgsl");
const BOX_SHADER_SOURCE: &str = include_str!("shaders/box.wgsl");
const BURN_SHADER_SOURCE: &str = include_str!("shaders/burn.wgsl");
const BURN0_SHADER_SOURCE: &str = include_str!("shaders/burn0.wgsl");
const BUTTERFLY_WAVE_SCRAWLER_SHADER_SOURCE: &str =
    include_str!("shaders/butterfly_wave_scrawler.wgsl");
const CANNABISLEAF_SHADER_SOURCE: &str = include_str!("shaders/cannabisleaf.wgsl");
const CHESSBOARD_SHADER_SOURCE: &str = include_str!("shaders/chessboard.wgsl");
const CIRCLE_SHADER_SOURCE: &str = include_str!("shaders/circle.wgsl");
const CIRCLE_CROP_SHADER_SOURCE: &str = include_str!("shaders/circle_crop.wgsl");
const COLORPHASE_SHADER_SOURCE: &str = include_str!("shaders/colorphase.wgsl");
const COLOUR_DISTANCE_SHADER_SOURCE: &str = include_str!("shaders/colour_distance.wgsl");
const CRAZY_PARAMETRIC_FUN_SHADER_SOURCE: &str = include_str!("shaders/crazy_parametric_fun.wgsl");
const CROSSHATCH_SHADER_SOURCE: &str = include_str!("shaders/crosshatch.wgsl");
const CROSSWARP_SHADER_SOURCE: &str = include_str!("shaders/crosswarp.wgsl");
const CUBE_SHADER_SOURCE: &str = include_str!("shaders/cube.wgsl");
const DEFOCUS_BLUR_SHADER_SOURCE: &str = include_str!("shaders/defocus_blur.wgsl");
const DIRECTIONAL_SHADER_SOURCE: &str = include_str!("shaders/directional.wgsl");
const DIRECTIONAL_EASING_SHADER_SOURCE: &str = include_str!("shaders/directional_easing.wgsl");
const DIRECTIONAL_SCALED_SHADER_SOURCE: &str = include_str!("shaders/directional_scaled.wgsl");
const DIRECTIONALWARP_SHADER_SOURCE: &str = include_str!("shaders/directionalwarp.wgsl");
const DISSOLVE_SHADER_SOURCE: &str = include_str!("shaders/dissolve.wgsl");
const DOOM_SCREEN_TRANSITION_SHADER_SOURCE: &str =
    include_str!("shaders/doom_screen_transition.wgsl");
const DREAMY_SHADER_SOURCE: &str = include_str!("shaders/dreamy.wgsl");
const DREAMY_ZOOM_SHADER_SOURCE: &str = include_str!("shaders/dreamy_zoom.wgsl");
const EDGE_TRANSITION_SHADER_SOURCE: &str = include_str!("shaders/edge_transition.wgsl");
const FADECOLOR_SHADER_SOURCE: &str = include_str!("shaders/fadecolor.wgsl");
const FADEGRAYSCALE_SHADER_SOURCE: &str = include_str!("shaders/fadegrayscale.wgsl");
const FILM_BURN_SHADER_SOURCE: &str = include_str!("shaders/film_burn.wgsl");
const FLYEYE_SHADER_SOURCE: &str = include_str!("shaders/flyeye.wgsl");
const FOLD_SHADER_SOURCE: &str = include_str!("shaders/fold.wgsl");
const FRAGMENT_SHADER_SOURCE: &str = include_str!("shaders/fragment.wgsl");
const GLITCH_DISPLACE_SHADER_SOURCE: &str = include_str!("shaders/glitch_displace.wgsl");
const GLITCH_MEMORIES_SHADER_SOURCE: &str = include_str!("shaders/glitch_memories.wgsl");
const GRID_FLIP_SHADER_SOURCE: &str = include_str!("shaders/grid_flip.wgsl");
const HEART_SHADER_SOURCE: &str = include_str!("shaders/heart.wgsl");
const HEXAGONALIZE_SHADER_SOURCE: &str = include_str!("shaders/hexagonalize.wgsl");
const HORIZONTAL_CLOSE_SHADER_SOURCE: &str = include_str!("shaders/horizontal_close.wgsl");
const HORIZONTAL_OPEN_SHADER_SOURCE: &str = include_str!("shaders/horizontal_open.wgsl");
const HS_VFADE_SHADER_SOURCE: &str = include_str!("shaders/hs_vfade.wgsl");
const KALEIDOSCOPE_SHADER_SOURCE: &str = include_str!("shaders/kaleidoscope.wgsl");
const LEFT_RIGHT_SHADER_SOURCE: &str = include_str!("shaders/left_right.wgsl");
const LINEAR_BLUR_SHADER_SOURCE: &str = include_str!("shaders/linear_blur.wgsl");
const LUMINANCE_MELT_SHADER_SOURCE: &str = include_str!("shaders/luminance_melt.wgsl");
const MORPH_SHADER_SOURCE: &str = include_str!("shaders/morph.wgsl");
const MOSAIC_TRANSITION_SHADER_SOURCE: &str = include_str!("shaders/mosaic_transition.wgsl");
const MULTIPLY_BLEND_SHADER_SOURCE: &str = include_str!("shaders/multiply_blend.wgsl");
const OVEREXPOSURE_SHADER_SOURCE: &str = include_str!("shaders/overexposure.wgsl");
const PARAMETRIC_GLITCH_SHADER_SOURCE: &str = include_str!("shaders/parametric_glitch.wgsl");
const PERLIN_SHADER_SOURCE: &str = include_str!("shaders/perlin.wgsl");
const PINWHEEL_SHADER_SOURCE: &str = include_str!("shaders/pinwheel.wgsl");
const PIXELIZE_SHADER_SOURCE: &str = include_str!("shaders/pixelize.wgsl");
const POLAR_FUNCTION_SHADER_SOURCE: &str = include_str!("shaders/polar_function.wgsl");
const POLKA_DOTS_CURTAIN_SHADER_SOURCE: &str = include_str!("shaders/polka_dots_curtain.wgsl");
const PUZZLE_RIGHT_SHADER_SOURCE: &str = include_str!("shaders/puzzle_right.wgsl");
const RADIAL_SHADER_SOURCE: &str = include_str!("shaders/radial.wgsl");
const RANDOM_NOISEX_SHADER_SOURCE: &str = include_str!("shaders/random_noisex.wgsl");
const RANDOMSQUARES_SHADER_SOURCE: &str = include_str!("shaders/randomsquares.wgsl");
const RECTANGLE_SHADER_SOURCE: &str = include_str!("shaders/rectangle.wgsl");
const RECTANGLE_CROP_SHADER_SOURCE: &str = include_str!("shaders/rectangle_crop.wgsl");
const RIPPLE_SHADER_SOURCE: &str = include_str!("shaders/ripple.wgsl");
const ROLLS_SHADER_SOURCE: &str = include_str!("shaders/rolls.wgsl");
const ROTATE_SCALE_FADE_SHADER_SOURCE: &str = include_str!("shaders/rotate_scale_fade.wgsl");
const ROTATE_SCALE_VANISH_SHADER_SOURCE: &str = include_str!("shaders/rotate_scale_vanish.wgsl");
const ROTATE_TRANSITION_SHADER_SOURCE: &str = include_str!("shaders/rotate_transition.wgsl");
const SCALE_IN_SHADER_SOURCE: &str = include_str!("shaders/scale_in.wgsl");
const SIMPLE_FLIP_SHADER_SOURCE: &str = include_str!("shaders/simple_flip.wgsl");
const SIMPLE_ZOOM_SHADER_SOURCE: &str = include_str!("shaders/simple_zoom.wgsl");
const SIMPLE_ZOOM_OUT_SHADER_SOURCE: &str = include_str!("shaders/simple_zoom_out.wgsl");
const SLIDES_SHADER_SOURCE: &str = include_str!("shaders/slides.wgsl");
const SPLIT_SLIDE_IN_HORIZONTAL_SHADER_SOURCE: &str =
    include_str!("shaders/split_slide_in_horizontal.wgsl");
const SPLIT_SLIDE_IN_OUT_HORIZONTAL_SHADER_SOURCE: &str =
    include_str!("shaders/split_slide_in_out_horizontal.wgsl");
const SPLIT_SLIDE_IN_OUT_VERTICAL_SHADER_SOURCE: &str =
    include_str!("shaders/split_slide_in_out_vertical.wgsl");
const SPLIT_SLIDE_IN_VERTICAL_SHADER_SOURCE: &str =
    include_str!("shaders/split_slide_in_vertical.wgsl");
const SPLIT_SLIDE_OUT_HORIZONTAL_SHADER_SOURCE: &str =
    include_str!("shaders/split_slide_out_horizontal.wgsl");
const SPLIT_SLIDE_OUT_VERTICAL_SHADER_SOURCE: &str =
    include_str!("shaders/split_slide_out_vertical.wgsl");
const SQUARESWIRE_SHADER_SOURCE: &str = include_str!("shaders/squareswire.wgsl");
const SQUEEZE_SHADER_SOURCE: &str = include_str!("shaders/squeeze.wgsl");
const STAR_WIPE_SHADER_SOURCE: &str = include_str!("shaders/star_wipe.wgsl");
const STATIC_FADE_SHADER_SOURCE: &str = include_str!("shaders/static_fade.wgsl");
const STATIC_WIPE_SHADER_SOURCE: &str = include_str!("shaders/static_wipe.wgsl");
const STEREO_VIEWER_SHADER_SOURCE: &str = include_str!("shaders/stereo_viewer.wgsl");
const SWAP_SHADER_SOURCE: &str = include_str!("shaders/swap.wgsl");
const SWIRL_SHADER_SOURCE: &str = include_str!("shaders/swirl.wgsl");
const TILES_WAVE_SHADER_SOURCE: &str = include_str!("shaders/tiles_wave.wgsl");
const TOP_BOTTOM_SHADER_SOURCE: &str = include_str!("shaders/top_bottom.wgsl");
const TV_STATIC_SHADER_SOURCE: &str = include_str!("shaders/tv_static.wgsl");
const UNDULATING_BURN_OUT_SHADER_SOURCE: &str = include_str!("shaders/undulating_burn_out.wgsl");
const VERTICAL_CLOSE_SHADER_SOURCE: &str = include_str!("shaders/vertical_close.wgsl");
const VERTICAL_OPEN_SHADER_SOURCE: &str = include_str!("shaders/vertical_open.wgsl");
const WATER_DROP_SHADER_SOURCE: &str = include_str!("shaders/water_drop.wgsl");
const WIND_SHADER_SOURCE: &str = include_str!("shaders/wind.wgsl");
const WINDOWBLINDS_SHADER_SOURCE: &str = include_str!("shaders/windowblinds.wgsl");
const WINDOWSLICE_SHADER_SOURCE: &str = include_str!("shaders/windowslice.wgsl");
const WIPE_DOWN_SHADER_SOURCE: &str = include_str!("shaders/wipe_down.wgsl");
const WIPE_RIGHT_SHADER_SOURCE: &str = include_str!("shaders/wipe_right.wgsl");
const WIPE_UP_SHADER_SOURCE: &str = include_str!("shaders/wipe_up.wgsl");
const X_AXIS_TRANSLATION_SHADER_SOURCE: &str = include_str!("shaders/x_axis_translation.wgsl");
const ZOOM_IN_CIRCLES_SHADER_SOURCE: &str = include_str!("shaders/zoom_in_circles.wgsl");
const ZOOM_IN_OUT_SHADER_SOURCE: &str = include_str!("shaders/zoom_in_out.wgsl");
const ZOOM_LEFT_WIPE_SHADER_SOURCE: &str = include_str!("shaders/zoom_left_wipe.wgsl");
const ZOOM_RIGHT_WIPE_SHADER_SOURCE: &str = include_str!("shaders/zoom_right_wipe.wgsl");

pub struct ApplyTransitionOptions<'a> {
    pub source_a: &'a wgpu::Texture,
    pub source_b: &'a wgpu::Texture,
    pub width: u32,
    pub height: u32,
    pub pass: &'a TransitionPass,
}

pub struct TransitionPipeline {
    uniform_layout: wgpu::BindGroupLayout,
    texture_layout: wgpu::BindGroupLayout,
    vertex_module: wgpu::ShaderModule,
    pipeline_layout: wgpu::PipelineLayout,
    pipelines: RwLock<HashMap<String, wgpu::RenderPipeline>>,
}

#[derive(Debug, Error)]
pub enum TransitionError {
    #[error("Unknown transition shader '{shader}'")]
    UnknownShader { shader: String },
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct TransitionUniformBuffer {
    resolution: [f32; 2],
    progress: f32,
    ratio: f32,
    params: [f32; 16],
}

impl TransitionPipeline {
    pub fn new(context: &GpuContext) -> Self {
        let device = context.device();

        let uniform_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("transition-uniform-layout"),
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

        let texture_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("transition-texture-layout"),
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
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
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

        let vertex_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("transition-vertex-shader"),
            source: wgpu::ShaderSource::Wgsl(TRANSITION_VERTEX_SOURCE.into()),
        });

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("transition-pipeline-layout"),
            bind_group_layouts: &[Some(&uniform_layout), Some(&texture_layout)],
            immediate_size: 0,
        });

        Self {
            uniform_layout,
            texture_layout,
            vertex_module,
            pipeline_layout,
            pipelines: RwLock::new(HashMap::new()),
        }
    }

    pub fn register_shader(&mut self, context: &GpuContext, id: &str, wgsl_source: &str) {
        let pipeline = self.compile_pipeline(context, id, wgsl_source);
        self.pipelines
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id.to_string(), pipeline);
    }

    fn compile_pipeline(
        &self,
        context: &GpuContext,
        id: &str,
        wgsl_source: &str,
    ) -> wgpu::RenderPipeline {
        let device = context.device();
        let fragment_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(&format!("transition-{id}-shader")),
            source: wgpu::ShaderSource::Wgsl(wgsl_source.into()),
        });
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(&format!("transition-{id}-pipeline")),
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
        })
    }

    fn resolve_pipeline(
        &self,
        context: &GpuContext,
        shader_id: &str,
    ) -> Result<wgpu::RenderPipeline, TransitionError> {
        if let Some(pipeline) = self
            .pipelines
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(shader_id)
            .cloned()
        {
            return Ok(pipeline);
        }
        let source =
            builtin_transition_source(shader_id).ok_or_else(|| TransitionError::UnknownShader {
                shader: shader_id.to_owned(),
            })?;
        let compiled = self.compile_pipeline(context, shader_id, source);
        let mut cache = self
            .pipelines
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(cache
            .entry(shader_id.to_owned())
            .or_insert(compiled)
            .clone())
    }

    pub fn apply(
        &self,
        context: &GpuContext,
        options: ApplyTransitionOptions<'_>,
    ) -> Result<wgpu::Texture, TransitionError> {
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("transition-command-encoder"),
                });
        let output = self.apply_with_encoder(context, &mut encoder, options)?;
        context.queue().submit([encoder.finish()]);
        Ok(output)
    }

    pub fn apply_with_encoder(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        ApplyTransitionOptions {
            source_a,
            source_b,
            width,
            height,
            pass,
        }: ApplyTransitionOptions<'_>,
    ) -> Result<wgpu::Texture, TransitionError> {
        let pipeline = self.resolve_pipeline(context, &pass.shader)?;

        let output = context.create_intermediate_texture(width, height, "transition-output");
        let output_view = output.create_view(&wgpu::TextureViewDescriptor::default());

        let uniform_buffer = pack_transition_uniforms(pass, width, height);
        let uniform_gpu_buffer =
            context
                .device()
                .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("transition-uniform-buffer"),
                    contents: bytemuck::bytes_of(&uniform_buffer),
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                });
        let uniform_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("transition-uniform-bind-group"),
                layout: &self.uniform_layout,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_gpu_buffer.as_entire_binding(),
                }],
            });

        let view_a = source_a.create_view(&wgpu::TextureViewDescriptor::default());
        let view_b = source_b.create_view(&wgpu::TextureViewDescriptor::default());
        let texture_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("transition-texture-bind-group"),
                layout: &self.texture_layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view_a),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&view_b),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Sampler(context.linear_sampler()),
                    },
                ],
            });

        {
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("transition-render-pass"),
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
            render_pass.set_pipeline(&pipeline);
            render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            render_pass.set_bind_group(0, &uniform_bind_group, &[]);
            render_pass.set_bind_group(1, &texture_bind_group, &[]);
            render_pass.draw(0..6, 0..1);
        }

        Ok(output)
    }
}

fn pack_transition_uniforms(
    pass: &TransitionPass,
    width: u32,
    height: u32,
) -> TransitionUniformBuffer {
    let mut params = [0.0f32; 16];
    let mut sorted_keys: Vec<&String> = pass.uniforms.keys().collect();
    sorted_keys.sort();
    let mut slot = 0usize;
    for key in &sorted_keys {
        if slot >= 16 {
            break;
        }
        match &pass.uniforms[*key] {
            UniformValue::Number(v) => {
                params[slot] = *v;
                slot += 1;
            }
            UniformValue::Vector(v) => {
                for val in v {
                    if slot >= 16 {
                        break;
                    }
                    params[slot] = *val;
                    slot += 1;
                }
            }
        }
    }

    TransitionUniformBuffer {
        resolution: [width as f32, height as f32],
        progress: pass.progress,
        ratio: width as f32 / height as f32,
        params,
    }
}

pub(crate) fn builtin_transition_source(id: &str) -> Option<&'static str> {
    match id {
        "transition-fade" => Some(FADE_SHADER_SOURCE),
        "transition-wipe-left" => Some(WIPE_LEFT_SHADER_SOURCE),
        "transition-directional-wipe" => Some(DIRECTIONAL_WIPE_SHADER_SOURCE),
        "transition-circle-open" => Some(CIRCLE_OPEN_SHADER_SOURCE),
        "transition-cross-zoom" => Some(CROSS_ZOOM_SHADER_SOURCE),
        "transition-advanced-mosaic" => Some(ADVANCED_MOSAIC_SHADER_SOURCE),
        "transition-angular" => Some(ANGULAR_SHADER_SOURCE),
        "transition-block-dissolve" => Some(BLOCK_DISSOLVE_SHADER_SOURCE),
        "transition-book-flip" => Some(BOOK_FLIP_SHADER_SOURCE),
        "transition-bounce" => Some(BOUNCE_SHADER_SOURCE),
        "transition-bow-tie-horizontal" => Some(BOW_TIE_HORIZONTAL_SHADER_SOURCE),
        "transition-bow-tie-vertical" => Some(BOW_TIE_VERTICAL_SHADER_SOURCE),
        "transition-bow-tie-with-parameter" => Some(BOW_TIE_WITH_PARAMETER_SHADER_SOURCE),
        "transition-box" => Some(BOX_SHADER_SOURCE),
        "transition-burn" => Some(BURN_SHADER_SOURCE),
        "transition-burn0" => Some(BURN0_SHADER_SOURCE),
        "transition-butterfly-wave-scrawler" => Some(BUTTERFLY_WAVE_SCRAWLER_SHADER_SOURCE),
        "transition-cannabisleaf" => Some(CANNABISLEAF_SHADER_SOURCE),
        "transition-chessboard" => Some(CHESSBOARD_SHADER_SOURCE),
        "transition-circle" => Some(CIRCLE_SHADER_SOURCE),
        "transition-circle-crop" => Some(CIRCLE_CROP_SHADER_SOURCE),
        "transition-colorphase" => Some(COLORPHASE_SHADER_SOURCE),
        "transition-colour-distance" => Some(COLOUR_DISTANCE_SHADER_SOURCE),
        "transition-crazy-parametric-fun" => Some(CRAZY_PARAMETRIC_FUN_SHADER_SOURCE),
        "transition-crosshatch" => Some(CROSSHATCH_SHADER_SOURCE),
        "transition-crosswarp" => Some(CROSSWARP_SHADER_SOURCE),
        "transition-cube" => Some(CUBE_SHADER_SOURCE),
        "transition-defocus-blur" => Some(DEFOCUS_BLUR_SHADER_SOURCE),
        "transition-directional" => Some(DIRECTIONAL_SHADER_SOURCE),
        "transition-directional-easing" => Some(DIRECTIONAL_EASING_SHADER_SOURCE),
        "transition-directional-scaled" => Some(DIRECTIONAL_SCALED_SHADER_SOURCE),
        "transition-directionalwarp" => Some(DIRECTIONALWARP_SHADER_SOURCE),
        "transition-dissolve" => Some(DISSOLVE_SHADER_SOURCE),
        "transition-doom-screen-transition" => Some(DOOM_SCREEN_TRANSITION_SHADER_SOURCE),
        "transition-dreamy" => Some(DREAMY_SHADER_SOURCE),
        "transition-dreamy-zoom" => Some(DREAMY_ZOOM_SHADER_SOURCE),
        "transition-edge-transition" => Some(EDGE_TRANSITION_SHADER_SOURCE),
        "transition-fadecolor" => Some(FADECOLOR_SHADER_SOURCE),
        "transition-fadegrayscale" => Some(FADEGRAYSCALE_SHADER_SOURCE),
        "transition-film-burn" => Some(FILM_BURN_SHADER_SOURCE),
        "transition-flyeye" => Some(FLYEYE_SHADER_SOURCE),
        "transition-fold" => Some(FOLD_SHADER_SOURCE),
        "transition-fragment" => Some(FRAGMENT_SHADER_SOURCE),
        "transition-glitch-displace" => Some(GLITCH_DISPLACE_SHADER_SOURCE),
        "transition-glitch-memories" => Some(GLITCH_MEMORIES_SHADER_SOURCE),
        "transition-grid-flip" => Some(GRID_FLIP_SHADER_SOURCE),
        "transition-heart" => Some(HEART_SHADER_SOURCE),
        "transition-hexagonalize" => Some(HEXAGONALIZE_SHADER_SOURCE),
        "transition-horizontal-close" => Some(HORIZONTAL_CLOSE_SHADER_SOURCE),
        "transition-horizontal-open" => Some(HORIZONTAL_OPEN_SHADER_SOURCE),
        "transition-hs-vfade" => Some(HS_VFADE_SHADER_SOURCE),
        "transition-kaleidoscope" => Some(KALEIDOSCOPE_SHADER_SOURCE),
        "transition-left-right" => Some(LEFT_RIGHT_SHADER_SOURCE),
        "transition-linear-blur" => Some(LINEAR_BLUR_SHADER_SOURCE),
        "transition-luminance-melt" => Some(LUMINANCE_MELT_SHADER_SOURCE),
        "transition-morph" => Some(MORPH_SHADER_SOURCE),
        "transition-mosaic-transition" => Some(MOSAIC_TRANSITION_SHADER_SOURCE),
        "transition-multiply-blend" => Some(MULTIPLY_BLEND_SHADER_SOURCE),
        "transition-overexposure" => Some(OVEREXPOSURE_SHADER_SOURCE),
        "transition-parametric-glitch" => Some(PARAMETRIC_GLITCH_SHADER_SOURCE),
        "transition-perlin" => Some(PERLIN_SHADER_SOURCE),
        "transition-pinwheel" => Some(PINWHEEL_SHADER_SOURCE),
        "transition-pixelize" => Some(PIXELIZE_SHADER_SOURCE),
        "transition-polar-function" => Some(POLAR_FUNCTION_SHADER_SOURCE),
        "transition-polka-dots-curtain" => Some(POLKA_DOTS_CURTAIN_SHADER_SOURCE),
        "transition-puzzle-right" => Some(PUZZLE_RIGHT_SHADER_SOURCE),
        "transition-radial" => Some(RADIAL_SHADER_SOURCE),
        "transition-random-noisex" => Some(RANDOM_NOISEX_SHADER_SOURCE),
        "transition-randomsquares" => Some(RANDOMSQUARES_SHADER_SOURCE),
        "transition-rectangle" => Some(RECTANGLE_SHADER_SOURCE),
        "transition-rectangle-crop" => Some(RECTANGLE_CROP_SHADER_SOURCE),
        "transition-ripple" => Some(RIPPLE_SHADER_SOURCE),
        "transition-rolls" => Some(ROLLS_SHADER_SOURCE),
        "transition-rotate-scale-fade" => Some(ROTATE_SCALE_FADE_SHADER_SOURCE),
        "transition-rotate-scale-vanish" => Some(ROTATE_SCALE_VANISH_SHADER_SOURCE),
        "transition-rotate-transition" => Some(ROTATE_TRANSITION_SHADER_SOURCE),
        "transition-scale-in" => Some(SCALE_IN_SHADER_SOURCE),
        "transition-simple-flip" => Some(SIMPLE_FLIP_SHADER_SOURCE),
        "transition-simple-zoom" => Some(SIMPLE_ZOOM_SHADER_SOURCE),
        "transition-simple-zoom-out" => Some(SIMPLE_ZOOM_OUT_SHADER_SOURCE),
        "transition-slides" => Some(SLIDES_SHADER_SOURCE),
        "transition-split-slide-in-horizontal" => Some(SPLIT_SLIDE_IN_HORIZONTAL_SHADER_SOURCE),
        "transition-split-slide-in-out-horizontal" => {
            Some(SPLIT_SLIDE_IN_OUT_HORIZONTAL_SHADER_SOURCE)
        }
        "transition-split-slide-in-out-vertical" => Some(SPLIT_SLIDE_IN_OUT_VERTICAL_SHADER_SOURCE),
        "transition-split-slide-in-vertical" => Some(SPLIT_SLIDE_IN_VERTICAL_SHADER_SOURCE),
        "transition-split-slide-out-horizontal" => Some(SPLIT_SLIDE_OUT_HORIZONTAL_SHADER_SOURCE),
        "transition-split-slide-out-vertical" => Some(SPLIT_SLIDE_OUT_VERTICAL_SHADER_SOURCE),
        "transition-squareswire" => Some(SQUARESWIRE_SHADER_SOURCE),
        "transition-squeeze" => Some(SQUEEZE_SHADER_SOURCE),
        "transition-star-wipe" => Some(STAR_WIPE_SHADER_SOURCE),
        "transition-static-fade" => Some(STATIC_FADE_SHADER_SOURCE),
        "transition-static-wipe" => Some(STATIC_WIPE_SHADER_SOURCE),
        "transition-stereo-viewer" => Some(STEREO_VIEWER_SHADER_SOURCE),
        "transition-swap" => Some(SWAP_SHADER_SOURCE),
        "transition-swirl" => Some(SWIRL_SHADER_SOURCE),
        "transition-tiles-wave" => Some(TILES_WAVE_SHADER_SOURCE),
        "transition-top-bottom" => Some(TOP_BOTTOM_SHADER_SOURCE),
        "transition-tv-static" => Some(TV_STATIC_SHADER_SOURCE),
        "transition-undulating-burn-out" => Some(UNDULATING_BURN_OUT_SHADER_SOURCE),
        "transition-vertical-close" => Some(VERTICAL_CLOSE_SHADER_SOURCE),
        "transition-vertical-open" => Some(VERTICAL_OPEN_SHADER_SOURCE),
        "transition-water-drop" => Some(WATER_DROP_SHADER_SOURCE),
        "transition-wind" => Some(WIND_SHADER_SOURCE),
        "transition-windowblinds" => Some(WINDOWBLINDS_SHADER_SOURCE),
        "transition-windowslice" => Some(WINDOWSLICE_SHADER_SOURCE),
        "transition-wipe-down" => Some(WIPE_DOWN_SHADER_SOURCE),
        "transition-wipe-right" => Some(WIPE_RIGHT_SHADER_SOURCE),
        "transition-wipe-up" => Some(WIPE_UP_SHADER_SOURCE),
        "transition-x-axis-translation" => Some(X_AXIS_TRANSLATION_SHADER_SOURCE),
        "transition-zoom-in-circles" => Some(ZOOM_IN_CIRCLES_SHADER_SOURCE),
        "transition-zoom-in-out" => Some(ZOOM_IN_OUT_SHADER_SOURCE),
        "transition-zoom-left-wipe" => Some(ZOOM_LEFT_WIPE_SHADER_SOURCE),
        "transition-zoom-right-wipe" => Some(ZOOM_RIGHT_WIPE_SHADER_SOURCE),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::builtin_transition_source;

    #[test]
    fn builtin_transition_lookup_resolves_known_and_rejects_unknown_ids() {
        assert!(builtin_transition_source("transition-fade").is_some());
        assert!(builtin_transition_source("transition-zoom-right-wipe").is_some());
        assert!(builtin_transition_source("transition-does-not-exist").is_none());
    }
}
