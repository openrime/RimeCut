//! Frame rendering: build the canonical scene frame (`build_scene_frame`,
//! the same evaluator Web preview/native export use), materialize its
//! texture requests on the in-process GPU context, composite, read back,
//! and encode a PNG.
//!
//! Media decode stays a provider seam: video elements fail explicitly without
//! a decode provider (browser-engine worker / native codec plugin), while
//! image elements decode through the `image` crate and
//! texture recipes (text/gradient/mask/css-background) rasterize through
//! the shared `compositor::TextureRasterizer`.

use compositor::Compositor;
use gpu::{wgpu, GpuContext};
use rimecut_headless::ProjectDocument;
use rimecut_timeline::scene_frame::{build_scene_frame, SceneFrameRequest, SceneFrameTexture};
use rimecut_timeline::{MediaTime, TScene};

use crate::error::CliError;
use crate::scene_io::{current_scene_ref, load_document};

const TICKS_PER_SECOND: f64 = 120_000.0;

pub struct RenderReport {
    pub path: String,
    pub width: u32,
    pub height: u32,
}

/// Session-scoped GPU ownership: one device and one compositor serve every
/// frame this process renders. Creating a `GpuContext` and compiling the
/// compositor's pipelines costs seconds, so a per-frame context makes
/// `render.frame` unusable for repeated/interactive use (AGENTS §9: reuse
/// the session's context; never recreate pipelines per frame).
pub struct FrameRenderer {
    context: GpuContext,
    compositor: Compositor,
}

impl FrameRenderer {
    pub fn new() -> Result<Self, CliError> {
        // Use the native shell's backend policy (D3D12 first on Windows),
        // rather than enumerating every backend in the portable constructor.
        eprintln!("[cli-render] acquiring native GPU context");
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|error| CliError::GpuUnavailable(error.to_string()))?;
        let compositor = Compositor::new(&context);
        Ok(Self {
            context,
            compositor,
        })
    }
}

pub fn render_frame(
    project: &str,
    time_seconds: f64,
    output: &str,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<(), CliError> {
    let document = load_document(project)?;
    let scene = decode_native_scene(current_scene_ref(&document)?)?;
    let mut renderer = FrameRenderer::new()?;
    render_frame_in_session(
        &mut renderer,
        &document,
        &scene,
        time_seconds,
        output,
        width,
        height,
    )
    .map(|_| ())
}

/// Native evaluation is an explicit capability boundary, not a condition for
/// opening/querying/editing a raw project. Decode before any media/GPU/file work.
pub(crate) fn decode_native_scene(
    reference: &rimecut_headless::ProjectSceneRef,
) -> Result<TScene, CliError> {
    rimecut_timeline::scene_from_payload(&reference.payload).map_err(|error| {
        CliError::RenderFailed(format!(
            "native render.frame requires a TScene-compatible scene {}: {error}",
            reference.scene_id
        ))
    })
}

/// Render one frame from live session state (serve mode). Same pipeline
/// as the one-shot path — one code path, two transports.
pub fn render_frame_in_session(
    renderer: &mut FrameRenderer,
    document: &ProjectDocument,
    scene: &TScene,
    time_seconds: f64,
    output: &str,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<RenderReport, CliError> {
    let ticks = (time_seconds * TICKS_PER_SECOND).round();
    if !ticks.is_finite() || ticks < i64::MIN as f64 || ticks >= -(i64::MIN as f64) {
        return Err(CliError::TimelineInvalid(
            "render time must be finite and within i64 ticks".into(),
        ));
    }
    let tick: MediaTime = ticks as i64;

    let frame_width = width
        .or(document.render_settings.as_ref().map(|s| s.width))
        .unwrap_or(1920);
    let frame_height = height
        .or(document.render_settings.as_ref().map(|s| s.height))
        .unwrap_or(1080);

    // The in-process path renders at request size == design size, so the
    // position scale is 1 (mirrors the headless evaluator's
    // `RenderGeometry.positionScale`). Media descriptors come from the
    // document's portable metadata so contain-fit uses real dimensions.
    let media: std::collections::HashMap<String, rimecut_timeline::scene_frame::SceneFrameMedia> =
        document
            .media
            .iter()
            .filter_map(|reference| {
                let width = u32::try_from(reference.metadata.get("width")?.as_u64()?).ok()?;
                let height = u32::try_from(reference.metadata.get("height")?.as_u64()?).ok()?;
                if width == 0 || height == 0 {
                    return None;
                }
                let rotation = reference
                    .metadata
                    .get("rotation")
                    .and_then(|value| value.as_f64())
                    .unwrap_or(0.0);
                let dimension_space = reference
                    .metadata
                    .get("dimensionSpace")
                    .and_then(|value| value.as_str());
                Some((
                    reference.media_id.clone(),
                    rimecut_timeline::scene_frame::SceneFrameMedia::from_portable_metadata(
                        width,
                        height,
                        rotation,
                        dimension_space,
                    ),
                ))
            })
            .collect();
    let background = document
        .render_settings
        .as_ref()
        .map(|settings| settings.background.clone())
        .filter(|background| !background.is_null());

    let payload = rimecut_timeline::scene_to_payload(scene)
        .map_err(|error| CliError::TimelineInvalid(error.to_string()))?;
    let request = SceneFrameRequest {
        payload,
        time: tick,
        width: frame_width,
        height: frame_height,
        position_scale: 1.0,
        background,
        media,
        contributions: serde_json::json!({}),
    };
    let output_frame = build_scene_frame(&request)
        .map_err(|error| CliError::TimelineInvalid(error.to_string()))?;
    if let Some(diagnostic) = output_frame.diagnostics.first() {
        return Err(CliError::RenderFailed(format!(
            "scene frame diagnostics: [{}] {} (element {})",
            diagnostic.code, diagnostic.message, diagnostic.occurrence_id
        )));
    }

    let FrameRenderer {
        context,
        compositor,
    } = renderer;
    let frame = output_frame.frame;
    materialize_textures(context, compositor, &output_frame.textures, document)?;
    let texture = compositor
        .render_frame_to_texture(context, &frame)
        .map_err(|error| CliError::RenderFailed(error.to_string()))?;
    let rgba = read_back_texture(context, &texture, frame_width, frame_height)?;
    write_png(output, &rgba, frame_width, frame_height)?;
    Ok(RenderReport {
        path: output.to_string(),
        width: frame_width,
        height: frame_height,
    })
}

/// Resolve the evaluator's texture requests onto the GPU context. Recipes
/// rasterize on the CPU through the shared rasterizer, image media decodes
/// through `image`, video requires a decode provider, and nested template
/// scenes render offscreen first.
fn materialize_textures(
    context: &GpuContext,
    compositor: &mut Compositor,
    textures: &[SceneFrameTexture],
    document: &ProjectDocument,
) -> Result<(), CliError> {
    for texture in textures {
        // Nested template scene: render the child frame offscreen on the
        // same device *and the same compositor*. The child's textures are
        // materialized into this compositor's store, so rendering the child
        // on a second compositor would composite against an empty store.
        // `upsert_texture` then claims the child's output out of the
        // transient pool, so the parent frame cannot recycle it.
        if let Some(child) = texture.scene.as_ref() {
            if let Some(diagnostic) = child.diagnostics.first() {
                return Err(CliError::RenderFailed(format!(
                    "nested scene diagnostics: [{}] {} (element {})",
                    diagnostic.code, diagnostic.message, diagnostic.occurrence_id
                )));
            }
            materialize_textures(context, compositor, &child.textures, document)?;
            let rendered = compositor
                .render_frame_to_texture(context, &child.frame)
                .map_err(|error| CliError::RenderFailed(error.to_string()))?;
            compositor.upsert_texture(texture.id.clone(), rendered, texture.width, texture.height);
            continue;
        }
        match texture.kind.as_str() {
            "video" => {
                let media_id = texture.media_id.as_deref().unwrap_or("unknown");
                let context = document
                    .media
                    .iter()
                    .find(|reference| reference.media_id == media_id)
                    .map(crate::scene_io::media_source_context)
                    .unwrap_or_else(|| "<absent>".to_owned());
                return Err(CliError::RenderFailed(format!(
                    "media-source-format-unsupported: video media {media_id} ({context}) cannot be decoded by the native frame renderer; use the export provider path"
                )));
            }
            "image" => {
                let media_id = texture.media_id.as_deref().unwrap_or("<absent>");
                let reference = document
                    .media
                    .iter()
                    .find(|entry| entry.media_id == media_id)
                    .ok_or_else(|| {
                        CliError::ProjectInvalid(format!(
                            "mediaId={media_id} locator=<absent>: image has no project media reference"
                        ))
                    })?;
                let path = crate::scene_io::require_native_media_path(reference)?;
                let source = crate::scene_io::media_source_context(reference);
                let bytes = std::fs::read(path)
                    .map_err(|error| CliError::ProjectIo(format!("{source}: {error}")))?;
                let decoded = image::load_from_memory(&bytes)
                    .map_err(|error| {
                        CliError::ProjectInvalid(format!("decode image {source}: {error}"))
                    })?
                    .to_rgba8();
                let (src_w, src_h) = (decoded.width(), decoded.height());
                let texture_handle =
                    context.create_render_texture(src_w, src_h, "cli-image-source");
                context.queue().write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &texture_handle,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    &decoded,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(src_w * 4),
                        rows_per_image: Some(src_h),
                    },
                    wgpu::Extent3d {
                        width: src_w,
                        height: src_h,
                        depth_or_array_layers: 1,
                    },
                );
                // Canvas format is Bgra8Unorm; Rgba8 sources need a swizzle
                // blit so the compositor's bindings stay format-compatible.
                let texture_handle = if context.texture_format() == wgpu::TextureFormat::Rgba8Unorm
                {
                    texture_handle
                } else {
                    swizzle_to_canvas_format(context, texture_handle, src_w, src_h)?
                };
                compositor.upsert_texture(texture.id.clone(), texture_handle, src_w, src_h);
            }
            _ => {
                // Text / graphic / sticker / gauge / mask / background
                // recipes all rasterize through the shared rasterizer.
                let Some(recipe) = texture.recipe.as_ref() else {
                    upload_placeholder(
                        context,
                        compositor,
                        &texture.id,
                        texture.width.max(1),
                        texture.height.max(1),
                    );
                    continue;
                };
                let recipe_json = serde_json::to_string(recipe).map_err(|error| {
                    CliError::RenderFailed(format!("serialize recipe: {error}"))
                })?;
                let rgba = compositor::TextureRasterizer::rasterize_recipe_json(&recipe_json)
                    .map_err(|error| {
                        CliError::RenderFailed(format!(
                            "rasterize texture {} (kind {}): {error}",
                            texture.id, texture.kind
                        ))
                    })?;
                upload_rgba(
                    context,
                    compositor,
                    &texture.id,
                    &rgba,
                    texture.width.max(1),
                    texture.height.max(1),
                );
            }
        }
    }
    Ok(())
}

fn upload_rgba(
    context: &GpuContext,
    compositor: &mut Compositor,
    id: &str,
    rgba: &[u8],
    width: u32,
    height: u32,
) {
    let texture = context.create_render_texture(width, height, "cli-raster-source");
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        rgba,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(width * 4),
            rows_per_image: Some(height),
        },
        wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    compositor.upsert_texture(id.to_string(), texture, width, height);
}

fn upload_placeholder(
    context: &GpuContext,
    compositor: &mut Compositor,
    id: &str,
    width: u32,
    height: u32,
) {
    let texture = context.create_render_texture(width, height, "cli-placeholder");
    let gray: [u8; 4] = [128, 128, 128, 255];
    context.queue().write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &gray,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(4),
            rows_per_image: Some(1),
        },
        wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    compositor.upsert_texture(id.to_string(), texture, width, height);
}

/// Blit an Rgba8 texture into the context's canvas format.
fn swizzle_to_canvas_format(
    context: &GpuContext,
    source: wgpu::Texture,
    width: u32,
    height: u32,
) -> Result<wgpu::Texture, CliError> {
    let target = context.create_render_texture(width, height, "cli-image-swizzle");
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("cli-image-swizzle"),
        });
    encoder.copy_texture_to_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &source,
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
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    context.queue().submit([encoder.finish()]);
    Ok(target)
}

fn read_back_texture(
    context: &GpuContext,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, CliError> {
    let bytes_per_row = (width * 4).next_multiple_of(256);
    let staging = context.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("cli-readback"),
        size: (bytes_per_row * height) as u64,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut encoder = context
        .device()
        .create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("cli-readback-encoder"),
        });
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &staging,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(bytes_per_row),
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
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    context
        .device()
        .poll(wgpu::PollType::wait_indefinitely())
        .map_err(|error| CliError::RenderFailed(format!("device poll: {error}")))?;
    receiver
        .recv()
        .map_err(|_| CliError::RenderFailed("readback channel closed".into()))?
        .map_err(|error| CliError::RenderFailed(error.to_string()))?;
    let data = slice.get_mapped_range();
    let mut rgba = Vec::with_capacity((width * height * 4) as usize);
    for row in 0..height {
        let start = (row * bytes_per_row) as usize;
        rgba.extend_from_slice(&data[start..start + (width * 4) as usize]);
    }
    drop(data);
    staging.unmap();
    Ok(rgba)
}

fn write_png(path: &str, rgba: &[u8], width: u32, height: u32) -> Result<(), CliError> {
    let file = std::fs::File::create(path)
        .map_err(|error| CliError::ProjectIo(format!("{path}: {error}")))?;
    let writer = std::io::BufWriter::new(file);
    let encoder = image::codecs::png::PngEncoder::new(writer);
    image::DynamicImage::ImageRgba8(
        image::RgbaImage::from_raw(width, height, rgba.to_vec())
            .ok_or_else(|| CliError::RenderFailed("rgba buffer size mismatch".into()))?,
    )
    .write_with_encoder(encoder)
    .map_err(|error| CliError::RenderFailed(format!("png encode: {error}")))?;
    Ok(())
}
