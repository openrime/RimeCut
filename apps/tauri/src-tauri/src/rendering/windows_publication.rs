#![cfg(target_os = "windows")]

use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::{Mutex, RwLock};
use rimecut_plugin_api::{
    supports_external_texture_import_abi, ExternalTextureImportV1, ExternalTextureReleaseFn,
    EXTERNAL_COLOR_SPACE_BT601_FULL, EXTERNAL_COLOR_SPACE_BT709_FULL, EXTERNAL_COLOR_SPACE_SRGB,
    EXTERNAL_IMPORT_RETIRED_COMPLETED, EXTERNAL_IMPORT_RETIRED_DISCARDED,
    EXTERNAL_IMPORT_RETIRED_SUBMITTED, EXTERNAL_PIXEL_FORMAT_NV12, EXTERNAL_PIXEL_FORMAT_P010,
    EXTERNAL_TEXTURE_HANDLE_D3D12_RESOURCE, EXTERNAL_TEXTURE_HANDLE_D3D12_SHARED_PLANES,
};
use windows::core::Interface;
use windows::Win32::Graphics::Direct3D12::{ID3D12CommandQueue, ID3D12Fence, ID3D12Resource};

use super::state::RenderRuntime;

/// Keep producer imports flowing without allowing native callbacks to accumulate
/// unbounded resources while the UI is idle.
const MAX_PENDING_PUBLICATIONS: usize = 8;
const MAX_PLANAR_IMPORTS: usize = 128;

/// Device resources and plane views, not a second decoded-frame cache.
pub(super) struct ImportedPlanarTexture {
    pub(super) owner: String,
    last_used: u64,
    texture: gpu::wgpu::Texture,
    y: gpu::wgpu::TextureView,
    uv: gpu::wgpu::TextureView,
}

impl ImportedPlanarTexture {
    fn new(
        context: &gpu::GpuContext,
        resource: ID3D12Resource,
        layer: u32,
        owner: String,
        generation: u64,
    ) -> Result<Self, String> {
        // SAFETY: the accepted import retains the same-device allocation until `release_fn`.
        let texture = unsafe { context.import_d3d12_planar_texture(resource) }?;
        if layer >= texture.depth_or_array_layers() {
            return Err("invalid planar import layer".into());
        }
        let (y_format, uv_format) = if texture.format() == gpu::wgpu::TextureFormat::P010 {
            (
                gpu::wgpu::TextureFormat::R16Unorm,
                gpu::wgpu::TextureFormat::Rg16Unorm,
            )
        } else {
            (
                gpu::wgpu::TextureFormat::R8Unorm,
                gpu::wgpu::TextureFormat::Rg8Unorm,
            )
        };
        let view = |format, aspect| {
            texture.create_view(&gpu::wgpu::TextureViewDescriptor {
                format: Some(format),
                aspect,
                dimension: Some(gpu::wgpu::TextureViewDimension::D2),
                base_array_layer: layer,
                array_layer_count: Some(1),
                ..Default::default()
            })
        };
        let y = view(y_format, gpu::wgpu::TextureAspect::Plane0);
        let uv = view(uv_format, gpu::wgpu::TextureAspect::Plane1);
        Ok(Self {
            owner,
            last_used: generation,
            texture,
            y,
            uv,
        })
    }
}

fn cached_planar_import<'a>(
    cache: &'a mut HashMap<(usize, u32), ImportedPlanarTexture>,
    context: &gpu::GpuContext,
    resource: &ID3D12Resource,
    layer: u32,
    owner: &str,
    generation: u64,
) -> Result<&'a ImportedPlanarTexture, String> {
    let key = (resource.as_raw() as usize, layer);
    if !cache.contains_key(&key) {
        if cache.len() >= MAX_PLANAR_IMPORTS {
            let oldest = cache
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(key, _)| *key);
            if let Some(oldest) = oldest {
                cache.remove(&oldest);
            }
        }
        cache.insert(
            key,
            ImportedPlanarTexture::new(
                context,
                resource.clone(),
                layer,
                owner.to_owned(),
                generation,
            )?,
        );
    }
    let imported = cache.get_mut(&key).ok_or("missing planar import")?;
    imported.last_used = generation;
    if imported.owner != owner {
        imported.owner.clear();
        imported.owner.push_str(owner);
    }
    Ok(imported)
}

/// RAII guard invoking the plugin's `release_fn` exactly once.
///
/// The host never touches Win32 events, `DuplicateHandle`, or producer fence
/// state machines: it passes its `ID3D12CommandQueue` (when bound) and the
/// retirement status back to the plugin callback.
struct PluginReleaseGuard {
    release_ctx: usize,
    release_fn: Option<ExternalTextureReleaseFn>,
    queue: Option<ID3D12CommandQueue>,
    default_status: u32,
    retired: bool,
}

impl PluginReleaseGuard {
    fn new(
        release_ctx: *mut c_void,
        release_fn: Option<ExternalTextureReleaseFn>,
        queue: Option<ID3D12CommandQueue>,
    ) -> Self {
        Self {
            release_ctx: release_ctx as usize,
            release_fn,
            queue,
            default_status: EXTERNAL_IMPORT_RETIRED_DISCARDED,
            retired: false,
        }
    }

    fn retire(&mut self, status: u32) {
        if self.retired {
            return;
        }
        self.retired = true;
        if let Some(release) = self.release_fn {
            let queue_ptr = self
                .queue
                .as_ref()
                .map_or(std::ptr::null_mut(), |q| q.as_raw());
            // SAFETY: ownership of `release_ctx` transferred to the host upon
            // returning `HOST_CALL_OK`, and `retired` guarantees single invocation.
            unsafe {
                release(self.release_ctx as *mut c_void, queue_ptr, status);
            }
        }
    }
}

impl Drop for PluginReleaseGuard {
    fn drop(&mut self) {
        self.retire(self.default_status);
    }
}

struct PendingPublication {
    texture_id: String,
    width: u32,
    height: u32,
    generation: u64,
    full_range: bool,
    is_10bit: bool,
    wait_fence: Option<(ID3D12Fence, u64)>,
    source: PublicationSource,
    release: PluginReleaseGuard,
}

enum PublicationSource {
    SharedPlanes {
        y_handle: usize,
        uv_handle: usize,
    },
    Planar {
        resource: ID3D12Resource,
        layer: u32,
    },
}

#[derive(Default)]
struct QueueState {
    pending: VecDeque<PendingPublication>,
    /// Newest accepted generation *per texture id* so concurrent front/rear
    /// stereo imports on different textures never reject each other as stale.
    newest_generations: HashMap<String, u64>,
}

/// Thin external texture import queue for Windows D3D12.
///
/// The native callback only enters this queue without locking `RenderState::gpu`.
pub struct WindowsPublicationQueue {
    state: Mutex<QueueState>,
    planar: gpu::native_codec::NativeFrameRing<PendingPublication>,
    planar_deferred: Mutex<VecDeque<PendingPublication>>,
    shared_pending: AtomicBool,
    retirement_queue: RwLock<Option<ID3D12CommandQueue>>,
}

impl Default for WindowsPublicationQueue {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            shared_pending: AtomicBool::new(false),
            retirement_queue: RwLock::new(None),
            planar_deferred: Mutex::new(VecDeque::new()),
            planar: gpu::native_codec::NativeFrameRing::new(
                std::num::NonZeroUsize::MIN.saturating_add(MAX_PENDING_PUBLICATIONS - 1),
            ),
        }
    }
}

fn is_full_range_color_space(color_space: u32) -> bool {
    matches!(
        color_space,
        EXTERNAL_COLOR_SPACE_BT709_FULL
            | EXTERNAL_COLOR_SPACE_BT601_FULL
            | EXTERNAL_COLOR_SPACE_SRGB
    )
}

fn validate_external_import(
    texture_id: &str,
    desc: &ExternalTextureImportV1,
    width: u32,
    height: u32,
) -> Result<(bool, bool), String> {
    if !supports_external_texture_import_abi(desc.abi_version) {
        return Err(format!(
            "unsupported external texture import ABI {}",
            desc.abi_version
        ));
    }
    if texture_id.is_empty() {
        return Err("external texture import is missing its texture ID".into());
    }
    if desc.generation == 0 {
        return Err("external texture import is missing its generation".into());
    }
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return Err("planar external texture dimensions must be positive and even".into());
    }
    let is_10bit = match desc.pixel_format {
        EXTERNAL_PIXEL_FORMAT_NV12 => false,
        EXTERNAL_PIXEL_FORMAT_P010 => true,
        other => {
            return Err(format!(
                "unsupported Windows external planar pixel format {other}"
            ));
        }
    };
    Ok((is_10bit, is_full_range_color_space(desc.color_space)))
}

impl WindowsPublicationQueue {
    pub fn bind_context(&self, context: &gpu::GpuContext) {
        // SAFETY: clone the queue owned by this runtime without creating a second device/queue.
        *self.retirement_queue.write() =
            unsafe { context.device().as_hal::<gpu::wgpu::hal::dx12::Api>() }
                .map(|device| device.raw_queue().clone());
    }

    pub fn enqueue_external(
        &self,
        texture_id: String,
        desc: ExternalTextureImportV1,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        let (is_10bit, full_range) = validate_external_import(&texture_id, &desc, width, height)?;
        let wait_fence = if desc.optional_gpu_wait_fence != 0 {
            let raw = desc.optional_gpu_wait_fence as usize as *mut c_void;
            // SAFETY: borrowed COM fence pointer valid for this synchronous callback; clone AddRefs.
            let fence = unsafe { ID3D12Fence::from_raw_borrowed(&raw) }
                .ok_or("invalid optional_gpu_wait_fence")?
                .clone();
            Some((fence, desc.gpu_wait_fence_value))
        } else {
            None
        };

        match desc.handle_kind {
            EXTERNAL_TEXTURE_HANDLE_D3D12_RESOURCE => {
                if desc.primary_handle == 0 {
                    return Err("external D3D12 planar import is missing resource pointer".into());
                }
                let raw = desc.primary_handle as usize as *mut c_void;
                // SAFETY: borrowed live ID3D12Resource for this callback; clone retains COM ref.
                let resource = unsafe { ID3D12Resource::from_raw_borrowed(&raw) }
                    .ok_or("missing external D3D12 resource")?
                    .clone();
                let queue = self
                    .retirement_queue
                    .read()
                    .clone()
                    .ok_or("native publication queue has no GPU session")?;
                // SAFETY: owned COM interfaces retain their parent devices.
                unsafe {
                    let mut source_device: Option<
                        windows::Win32::Graphics::Direct3D12::ID3D12Device,
                    > = None;
                    let mut queue_device: Option<
                        windows::Win32::Graphics::Direct3D12::ID3D12Device,
                    > = None;
                    resource
                        .GetDevice(&mut source_device)
                        .map_err(|e| e.to_string())?;
                    queue
                        .GetDevice(&mut queue_device)
                        .map_err(|e| e.to_string())?;
                    if source_device.as_ref().map(Interface::as_raw)
                        != queue_device.as_ref().map(Interface::as_raw)
                    {
                        return Err("external D3D12 import belongs to a retired GPU device".into());
                    }
                }
                if self.planar.len() >= self.planar.capacity() {
                    return Err("native frame ring is full".into());
                }
                let publication = PendingPublication {
                    texture_id,
                    width,
                    height,
                    generation: desc.generation,
                    full_range,
                    is_10bit,
                    wait_fence,
                    source: PublicationSource::Planar {
                        resource,
                        layer: desc.array_layer,
                    },
                    release: PluginReleaseGuard::new(
                        desc.release_ctx,
                        desc.release_fn,
                        Some(queue),
                    ),
                };
                self.planar.try_push(publication).map_err(|mut rejected| {
                    // Ownership did not transfer on Err: disarm the guard so the
                    // caller's single-owner error path releases `release_ctx`.
                    rejected.release.retired = true;
                    "native frame ring is full".into()
                })
            }
            EXTERNAL_TEXTURE_HANDLE_D3D12_SHARED_PLANES => {
                if desc.primary_handle == 0 || desc.secondary_handle == 0 {
                    return Err(
                        "external D3D12 shared-plane import is missing plane handles".into(),
                    );
                }
                let queue = self.retirement_queue.read().clone();
                let mut state = self.state.lock();
                let newest = state
                    .newest_generations
                    .get(&texture_id)
                    .copied()
                    .unwrap_or(0);
                if desc.generation <= newest {
                    return Err(format!(
                        "stale external texture generation {}",
                        desc.generation
                    ));
                }
                if state.pending.len() >= MAX_PENDING_PUBLICATIONS {
                    if let Some(index) = state
                        .pending
                        .iter()
                        .position(|publication| publication.texture_id == texture_id)
                    {
                        // Dropping the superseded publication invokes its plugin release_fn(DISCARDED).
                        state.pending.remove(index);
                    } else {
                        return Err("external shared-plane publication queue is full".into());
                    }
                }
                state
                    .newest_generations
                    .insert(texture_id.clone(), desc.generation);
                state.pending.push_back(PendingPublication {
                    texture_id,
                    width,
                    height,
                    generation: desc.generation,
                    full_range,
                    is_10bit,
                    wait_fence,
                    source: PublicationSource::SharedPlanes {
                        y_handle: desc.primary_handle as usize,
                        uv_handle: desc.secondary_handle as usize,
                    },
                    release: PluginReleaseGuard::new(desc.release_ctx, desc.release_fn, queue),
                });
                self.shared_pending.store(true, Ordering::Release);
                Ok(())
            }
            other => Err(format!(
                "unsupported Windows external texture handle kind {other}"
            )),
        }
    }

    /// Discard an unpublished texture when its compositor owner releases it.
    pub fn discard_texture(&self, texture_id: &str) {
        {
            let mut deferred = self.planar_deferred.lock();
            deferred.retain(|entry| entry.texture_id != texture_id);
            for _ in 0..self.planar.capacity() {
                let Some(entry) = self.planar.try_pop() else {
                    break;
                };
                if entry.texture_id != texture_id {
                    deferred.push_back(entry);
                }
            }
        }
        let mut state = self.state.lock();
        state
            .pending
            .retain(|publication| publication.texture_id != texture_id);
    }

    /// Discard pending publications and generation tracking when an owner closes
    /// a texture permanently.
    pub fn forget_texture(&self, texture_id: &str) {
        self.discard_texture(texture_id);
        self.state.lock().newest_generations.remove(texture_id);
    }

    /// Discard every accepted-but-unimported publication.
    pub fn release_pending(&self) {
        {
            let mut deferred = self.planar_deferred.lock();
            deferred.clear();
            while self.planar.try_pop().is_some() {}
        }
        let mut state = self.state.lock();
        state.pending.clear();
        state.newest_generations.clear();
    }

    /// Import and convert all publications accepted before this render operation.
    pub fn drain(&self, runtime: &mut RenderRuntime) -> Result<(), String> {
        let mut batch = {
            let mut deferred = self.planar_deferred.lock();
            let mut batch = Vec::with_capacity(deferred.len() + self.planar.capacity());
            batch.extend(deferred.drain(..));
            for _ in 0..self.planar.capacity() {
                let Some(publication) = self.planar.try_pop() else {
                    break;
                };
                batch.push(publication);
            }
            batch
        };
        if !batch.is_empty() {
            // Keep only the newest accepted generation per texture ID within this
            // batch; superseded older publications drop their guard as DISCARDED
            // without wasting a planar YUV->RGBA pass.
            let mut latest_by_id: HashMap<String, usize> = HashMap::with_capacity(batch.len());
            let mut accepted: Vec<Option<PendingPublication>> = Vec::with_capacity(batch.len());
            for publication in batch.drain(..) {
                if publication.generation
                    <= runtime
                        .planar_generations
                        .get(&publication.texture_id)
                        .copied()
                        .unwrap_or(0)
                {
                    continue;
                }
                runtime
                    .planar_generations
                    .insert(publication.texture_id.clone(), publication.generation);
                if let Some(&prev_idx) = latest_by_id.get(&publication.texture_id) {
                    accepted[prev_idx] = None;
                }
                let idx = accepted.len();
                latest_by_id.insert(publication.texture_id.clone(), idx);
                accepted.push(Some(publication));
            }
            let planar_batch: Vec<PendingPublication> = accepted.into_iter().flatten().collect();
            if !planar_batch.is_empty() {
                import_and_convert_planar_batch(runtime, planar_batch)?;
            }
        }
        if !self.shared_pending.swap(false, Ordering::AcqRel) {
            return Ok(());
        }
        let pending = {
            let mut state = self.state.lock();
            std::mem::take(&mut state.pending)
        };
        if pending.is_empty() {
            return Ok(());
        }
        if runtime.context.backend() != gpu::wgpu::Backend::Dx12 {
            return Err("D3D12 shared textures require the D3D12 renderer".into());
        }

        let poll_device = runtime.context.device().clone();
        for publication in pending {
            import_and_convert(runtime, publication)?;
        }
        let _ = poll_device.poll(gpu::wgpu::PollType::Poll);
        Ok(())
    }
}

/// Convert a batch of planar D3D12 publications (for example a stereo front+rear
/// pair) inside one `CommandEncoder` and one `queue.submit`, reducing per-pair
/// DX12 command-list and queue-submission overhead while preserving exact
/// per-publication fence wait and `EXTERNAL_IMPORT_RETIRED_SUBMITTED` ordering.
fn import_and_convert_planar_batch(
    runtime: &mut RenderRuntime,
    publications: Vec<PendingPublication>,
) -> Result<(), String> {
    struct PreparedPlanar {
        imported_texture: gpu::wgpu::Texture,
        y_view: gpu::wgpu::TextureView,
        uv_view: gpu::wgpu::TextureView,
        texture_id: String,
        width: u32,
        height: u32,
        full_range: bool,
        p010: bool,
        wait_fence: Option<(ID3D12Fence, u64)>,
        output: gpu::wgpu::Texture,
        luma: Option<gpu::wgpu::Texture>,
        release: PluginReleaseGuard,
    }

    let mut prepared = Vec::with_capacity(publications.len());
    for publication in publications {
        let PendingPublication {
            texture_id,
            width,
            height,
            generation,
            full_range,
            wait_fence,
            source,
            release,
            ..
        } = publication;
        let PublicationSource::Planar { resource, layer } = source else {
            return import_and_convert(
                runtime,
                PendingPublication {
                    texture_id,
                    width,
                    height,
                    generation,
                    full_range,
                    is_10bit: false,
                    wait_fence,
                    source,
                    release,
                },
            );
        };
        // Clone and retain the imported GPU texture and plane views per batch
        // entry so later cache insertions in the same batch cannot evict an
        // earlier low-generation entry when `planar_imports` is full.
        let (imported_texture, y_view, uv_view, nv12, p010) = {
            let imported = cached_planar_import(
                &mut runtime.planar_imports,
                &runtime.context,
                &resource,
                layer,
                &texture_id,
                generation,
            )?;
            let texture = &imported.texture;
            if texture.width() != width || texture.height() != height {
                return Err(
                    "planar external texture layer or dimensions do not match descriptor".into(),
                );
            }
            (
                texture.clone(),
                imported.y.clone(),
                imported.uv.clone(),
                texture.format() == gpu::wgpu::TextureFormat::NV12,
                texture.format() == gpu::wgpu::TextureFormat::P010,
            )
        };
        let output = runtime
            .compositor
            .reusable_texture(&texture_id, width, height)
            .unwrap_or_else(|| {
                runtime
                    .context
                    .create_render_texture(width, height, "native-planar-yuv-output")
            });
        let keep_luma = (nv12 || p010)
            && super::state::native_publication_owner(&texture_id)
                .is_some_and(|owner| runtime.analysis_luma_owners.contains(owner));
        let luma = keep_luma.then(|| {
            let format = if nv12 && full_range {
                gpu::wgpu::TextureFormat::R8Unorm
            } else {
                gpu::wgpu::TextureFormat::R16Float
            };
            runtime
                .compositor
                .reusable_frame_luma(&texture_id, width, height, format)
                .unwrap_or_else(|| {
                    runtime
                        .context
                        .device()
                        .create_texture(&gpu::wgpu::TextureDescriptor {
                            label: Some("native-frame-analysis-luma"),
                            size: gpu::wgpu::Extent3d {
                                width,
                                height,
                                depth_or_array_layers: 1,
                            },
                            mip_level_count: 1,
                            sample_count: 1,
                            dimension: gpu::wgpu::TextureDimension::D2,
                            format,
                            usage: gpu::wgpu::TextureUsages::RENDER_ATTACHMENT
                                | gpu::wgpu::TextureUsages::TEXTURE_BINDING,
                            view_formats: &[],
                        })
                })
        });
        prepared.push(PreparedPlanar {
            imported_texture,
            y_view,
            uv_view,
            texture_id,
            width,
            height,
            full_range,
            p010,
            wait_fence,
            output,
            luma,
            release,
        });
    }

    if let Some(hal_device) = unsafe {
        runtime
            .context
            .device()
            .as_hal::<gpu::wgpu::hal::dx12::Api>()
    } {
        for item in &prepared {
            if let Some((fence, value)) = &item.wait_fence {
                // SAFETY: fence was validated and cloned on enqueue for this DX12 queue.
                unsafe {
                    hal_device
                        .raw_queue()
                        .Wait(fence, *value)
                        .map_err(|e| e.to_string())?;
                }
            }
        }
    }

    let mut encoder = runtime
        .context
        .device()
        .create_command_encoder(&gpu::wgpu::CommandEncoderDescriptor::default());
    for item in &prepared {
        runtime.yuv_converter.encode_publication(
            &runtime.context,
            &mut encoder,
            &item.y_view,
            &item.uv_view,
            &item.output,
            item.full_range,
            item.p010,
            item.luma.as_ref(),
        );
        encoder.transition_resources(
            std::iter::empty(),
            std::iter::once(gpu::wgpu::TextureTransition {
                texture: &item.imported_texture,
                selector: None,
                state: gpu::wgpu::TextureUses::PRESENT,
            }),
        );
    }
    runtime.context.queue().submit([encoder.finish()]);

    for mut item in prepared {
        // Notify the plugin immediately upon queue submission so it can enqueue
        // its own GPU retirement fence signal without waiting for scene presentation.
        item.release.retire(EXTERNAL_IMPORT_RETIRED_SUBMITTED);
        runtime.compositor.upsert_texture(
            item.texture_id.clone(),
            item.output,
            item.width,
            item.height,
        );
        if let Some(luma) = item.luma {
            runtime
                .compositor
                .set_native_frame_luma(&item.texture_id, luma);
        }
    }
    Ok(())
}

fn import_and_convert(
    runtime: &mut RenderRuntime,
    publication: PendingPublication,
) -> Result<(), String> {
    let PendingPublication {
        texture_id,
        width,
        height,
        generation,
        full_range,
        is_10bit,
        wait_fence,
        source,
        mut release,
    } = publication;

    if let Some((fence, value)) = wait_fence {
        if let Some(hal_device) = unsafe {
            runtime
                .context
                .device()
                .as_hal::<gpu::wgpu::hal::dx12::Api>()
        } {
            // SAFETY: fence was validated and cloned on enqueue for this DX12 queue.
            unsafe {
                hal_device
                    .raw_queue()
                    .Wait(&fence, value)
                    .map_err(|e| e.to_string())?;
            }
        }
    }

    match source {
        PublicationSource::Planar { resource, layer } => {
            let imported = cached_planar_import(
                &mut runtime.planar_imports,
                &runtime.context,
                &resource,
                layer,
                &texture_id,
                generation,
            )?;
            let texture = &imported.texture;
            if texture.width() != width || texture.height() != height {
                return Err(
                    "planar external texture layer or dimensions do not match descriptor".into(),
                );
            }
            let output = runtime
                .compositor
                .reusable_texture(&texture_id, width, height)
                .unwrap_or_else(|| {
                    runtime
                        .context
                        .create_render_texture(width, height, "native-planar-yuv-output")
                });
            let mut encoder = runtime
                .context
                .device()
                .create_command_encoder(&gpu::wgpu::CommandEncoderDescriptor::default());
            let nv12 = texture.format() == gpu::wgpu::TextureFormat::NV12;
            let p010 = texture.format() == gpu::wgpu::TextureFormat::P010;
            let keep_luma = (nv12 || p010)
                && super::state::native_publication_owner(&texture_id)
                    .is_some_and(|owner| runtime.analysis_luma_owners.contains(owner));
            let luma = keep_luma.then(|| {
                let format = if nv12 && full_range {
                    gpu::wgpu::TextureFormat::R8Unorm
                } else {
                    gpu::wgpu::TextureFormat::R16Float
                };
                runtime
                    .compositor
                    .reusable_frame_luma(&texture_id, width, height, format)
                    .unwrap_or_else(|| {
                        runtime
                            .context
                            .device()
                            .create_texture(&gpu::wgpu::TextureDescriptor {
                                label: Some("native-frame-analysis-luma"),
                                size: gpu::wgpu::Extent3d {
                                    width,
                                    height,
                                    depth_or_array_layers: 1,
                                },
                                mip_level_count: 1,
                                sample_count: 1,
                                dimension: gpu::wgpu::TextureDimension::D2,
                                format,
                                usage: gpu::wgpu::TextureUsages::RENDER_ATTACHMENT
                                    | gpu::wgpu::TextureUsages::TEXTURE_BINDING,
                                view_formats: &[],
                            })
                    })
            });
            runtime.yuv_converter.encode_publication(
                &runtime.context,
                &mut encoder,
                &imported.y,
                &imported.uv,
                &output,
                full_range,
                p010,
                luma.as_ref(),
            );
            encoder.transition_resources(
                std::iter::empty(),
                std::iter::once(gpu::wgpu::TextureTransition {
                    texture,
                    selector: None,
                    state: gpu::wgpu::TextureUses::PRESENT,
                }),
            );
            runtime.context.queue().submit([encoder.finish()]);
            // Notify the plugin immediately upon queue submission so it can enqueue
            // its own GPU retirement fence signal without waiting for scene presentation.
            release.retire(EXTERNAL_IMPORT_RETIRED_SUBMITTED);
            runtime
                .compositor
                .upsert_texture(texture_id.clone(), output, width, height);
            if let Some(luma) = luma {
                runtime.compositor.set_native_frame_luma(&texture_id, luma);
            }
            Ok(())
        }
        PublicationSource::SharedPlanes {
            y_handle,
            uv_handle,
        } => {
            let (y_format, uv_format) = if is_10bit {
                (
                    gpu::wgpu::TextureFormat::R16Unorm,
                    gpu::wgpu::TextureFormat::Rg16Unorm,
                )
            } else {
                (
                    gpu::wgpu::TextureFormat::R8Unorm,
                    gpu::wgpu::TextureFormat::Rg8Unorm,
                )
            };
            // SAFETY: plugin retains valid NT shared plane handles until `release_fn` runs.
            let y_texture = unsafe {
                runtime.context.import_d3d12_shared_texture_with_format(
                    y_handle as *mut c_void,
                    width,
                    height,
                    y_format,
                )
            }?;
            // SAFETY: same lifetime invariant as `y_texture`.
            let uv_texture = unsafe {
                runtime.context.import_d3d12_shared_texture_with_format(
                    uv_handle as *mut c_void,
                    width / 2,
                    height / 2,
                    uv_format,
                )
            }?;
            let output = match runtime
                .compositor
                .reusable_texture(&texture_id, width, height)
            {
                Some(existing) => {
                    runtime.yuv_converter.convert_into(
                        &runtime.context,
                        &y_texture,
                        &uv_texture,
                        &existing,
                    );
                    existing
                }
                None => runtime.yuv_converter.convert(
                    &runtime.context,
                    &y_texture,
                    &uv_texture,
                    width,
                    height,
                ),
            };
            runtime
                .compositor
                .upsert_texture(texture_id, output, width, height);

            // Hold `y_texture` / `uv_texture` and invoke the plugin's `release_fn`
            // only after the GPU finishes reading the shared planes.
            runtime.context.queue().on_submitted_work_done(move || {
                drop((y_texture, uv_texture));
                release.retire(EXTERNAL_IMPORT_RETIRED_COMPLETED);
            });
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{validate_external_import, WindowsPublicationQueue, MAX_PENDING_PUBLICATIONS};
    use rimecut_plugin_api::{
        ExternalTextureImportV1, EXTERNAL_COLOR_SPACE_BT709_LIMITED,
        EXTERNAL_IMPORT_RETIRED_DISCARDED, EXTERNAL_IMPORT_RETIRED_SUBMITTED,
        EXTERNAL_PIXEL_FORMAT_NV12, EXTERNAL_TEXTURE_HANDLE_D3D12_RESOURCE,
        EXTERNAL_TEXTURE_HANDLE_D3D12_SHARED_PLANES, EXTERNAL_TEXTURE_IMPORT_ABI_VERSION,
    };
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicU32, Ordering};
    use windows::core::Interface;
    use windows::Win32::Graphics::Direct3D12::{ID3D12CommandQueue, ID3D12Fence};

    struct TestPlanarReleaseContext {
        submitted: ID3D12Fence,
        consumer: ID3D12Fence,
        value: u64,
    }

    unsafe extern "C" fn test_planar_release(
        release_ctx: *mut c_void,
        host_queue: *mut c_void,
        _status: u32,
    ) {
        // SAFETY: allocated with `Box::into_raw` before `enqueue_external` succeeded.
        let ctx = unsafe { Box::from_raw(release_ctx.cast::<TestPlanarReleaseContext>()) };
        unsafe {
            if !host_queue.is_null() {
                if let Some(queue) = ID3D12CommandQueue::from_raw_borrowed(&host_queue) {
                    let _ = queue.Signal(&ctx.consumer, ctx.value);
                }
            }
            let _ = ctx.submitted.Signal(ctx.value);
        }
    }

    fn make_planar_desc(
        resource_raw: u64,
        submitted: &ID3D12Fence,
        consumer: &ID3D12Fence,
        value: u64,
        generation: u64,
    ) -> ExternalTextureImportV1 {
        let ctx = Box::into_raw(Box::new(TestPlanarReleaseContext {
            submitted: submitted.clone(),
            consumer: consumer.clone(),
            value,
        }));
        ExternalTextureImportV1 {
            abi_version: EXTERNAL_TEXTURE_IMPORT_ABI_VERSION,
            handle_kind: EXTERNAL_TEXTURE_HANDLE_D3D12_RESOURCE,
            pixel_format: EXTERNAL_PIXEL_FORMAT_NV12,
            color_space: EXTERNAL_COLOR_SPACE_BT709_LIMITED,
            generation,
            primary_handle: resource_raw,
            secondary_handle: 0,
            array_layer: 0,
            flags: 0,
            optional_gpu_wait_fence: 0,
            gpu_wait_fence_value: 0,
            release_ctx: ctx.cast::<c_void>(),
            release_fn: Some(test_planar_release),
        }
    }

    #[test]
    fn converted_planar_output_releases_decode_before_any_scene_is_presented() -> Result<(), String>
    {
        use gpu::{wgpu, GpuContext};
        use windows::Win32::Graphics::Direct3D12::D3D12_FENCE_FLAG_NONE;
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;
        let texture = context.device().create_texture(&wgpu::TextureDescriptor {
            label: Some("unpresented-planar-output"),
            size: wgpu::Extent3d {
                width: 64,
                height: 64,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::NV12,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        // SAFETY: this isolated test retains the resource and its DX12 device.
        let (resource, submitted, consumer) = unsafe {
            let device = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 required")?
                .raw_device()
                .clone();
            let resource = texture
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 texture required")?
                .raw_resource()
                .clone();
            let submitted: ID3D12Fence = device
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .map_err(|e| e.to_string())?;
            let consumer: ID3D12Fence = device
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .map_err(|e| e.to_string())?;
            (resource, submitted, consumer)
        };
        let publications = WindowsPublicationQueue::default();
        publications.bind_context(&context);
        publications.enqueue_external(
            "capture-source".into(),
            make_planar_desc(
                resource.as_raw() as usize as u64,
                &submitted,
                &consumer,
                1,
                1,
            ),
            64,
            64,
        )?;
        let mut runtime = super::RenderRuntime {
            compositor: compositor::Compositor::new(&context),
            effects: effects::EffectPipeline::new(&context),
            masks: masks::MaskFeatherPipeline::new(&context),
            yuv_converter: gpu::YuvConverter::new(&context),
            context,
            readback_ring: None,
            overlay: None,
            video_device: None,
            planar_generations: Default::default(),
            analysis_luma_owners: Default::default(),
            planar_imports: Default::default(),
            export_targets: Vec::new(),
            export_fence: None,
            pending_export_submission: None,
        };
        publications.drain(&mut runtime)?;
        assert_eq!(
            unsafe { submitted.GetCompletedValue() },
            1,
            "conversion submission must invoke plugin release_fn without a scene-present dependency"
        );
        runtime
            .context
            .device()
            .poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            })
            .map_err(|e| e.to_string())?;
        assert_eq!(unsafe { consumer.GetCompletedValue() }, 1);
        assert!(
            runtime
                .compositor
                .reusable_texture("capture-source", 64, 64)
                .is_some(),
            "retirement must retain the converted image for subsequent rendering"
        );
        Ok(())
    }

    #[test]
    fn planar_plane_views_reuse_the_same_import_and_retire_with_the_owner() -> Result<(), String> {
        use gpu::{wgpu, GpuContext};
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;
        let texture = context.device().create_texture(&wgpu::TextureDescriptor {
            label: Some("planar-view-reuse-test"),
            size: wgpu::Extent3d {
                width: 64,
                height: 64,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::NV12,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let resource = unsafe {
            texture
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("expected DX12 test adapter")?
                .raw_resource()
                .clone()
        };
        let mut imports = std::collections::HashMap::new();
        let first =
            super::cached_planar_import(&mut imports, &context, &resource, 0, "source-output", 1)?
                .texture
                .clone();
        let second =
            super::cached_planar_import(&mut imports, &context, &resource, 0, "source-output", 2)?
                .texture
                .clone();
        assert_eq!(first, second);
        assert_eq!(imports.len(), 1);
        imports.retain(|_, imported| imported.owner != "source-output");
        assert!(imports.is_empty());
        let next = super::cached_planar_import(
            &mut imports,
            &context,
            &resource,
            0,
            "replacement-owner",
            3,
        )?
        .texture
        .clone();
        assert_ne!(first, next);
        Ok(())
    }

    #[test]
    fn planar_import_updates_owner_when_reused_by_another_texture() -> Result<(), String> {
        use gpu::{wgpu, GpuContext};
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;
        let texture = context.device().create_texture(&wgpu::TextureDescriptor {
            label: Some("planar-owner-reassign-test"),
            size: wgpu::Extent3d {
                width: 64,
                height: 64,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::NV12,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let resource = unsafe {
            texture
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("expected DX12 test adapter")?
                .raw_resource()
                .clone()
        };
        let mut imports = std::collections::HashMap::new();
        super::cached_planar_import(&mut imports, &context, &resource, 0, "video:a:frame:0", 1)?;
        let reassigned = super::cached_planar_import(
            &mut imports,
            &context,
            &resource,
            0,
            "video:b:frame:0",
            2,
        )?;
        assert_eq!(reassigned.owner, "video:b:frame:0");
        imports.retain(|_, imported| imported.owner != "video:b:frame:0");
        assert!(imports.is_empty());
        Ok(())
    }

    #[test]
    fn discarding_a_planar_ring_entry_invokes_only_its_release_callback() {
        use gpu::{wgpu, GpuContext};
        use windows::Win32::Graphics::Direct3D12::D3D12_FENCE_FLAG_NONE;
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .expect("test hardware context");
        let texture = context.create_render_texture(64, 64, "discarded-planar-import");
        unsafe {
            let device = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .expect("DX12")
                .raw_device()
                .clone();
            let resource = texture
                .as_hal::<wgpu::hal::dx12::Api>()
                .expect("DX12 texture")
                .raw_resource()
                .clone();
            let submitted: ID3D12Fence = device
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .expect("submission fence");
            let consumer: ID3D12Fence = device
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .expect("consumer fence");
            let queue = WindowsPublicationQueue::default();
            queue.bind_context(&context);
            queue
                .enqueue_external(
                    "ring-picture".into(),
                    make_planar_desc(
                        resource.as_raw() as usize as u64,
                        &submitted,
                        &consumer,
                        1,
                        1,
                    ),
                    64,
                    64,
                )
                .expect("ring accepts descriptor");
            assert_eq!(submitted.GetCompletedValue(), 0);
            assert_eq!(consumer.GetCompletedValue(), 0);
            queue.discard_texture("another-picture");
            assert_eq!(submitted.GetCompletedValue(), 0);
            queue.discard_texture("ring-picture");
            context.queue().submit([]);
            context
                .device()
                .poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(std::time::Duration::from_secs(5)),
                })
                .expect("discard retirement completes");
            assert_eq!(consumer.GetCompletedValue(), 1);
            assert_eq!(submitted.GetCompletedValue(), 1);
            assert!(queue.planar.is_empty());
        }
    }

    #[test]
    fn discarded_planar_callback_receives_host_queue_preserving_older_consumer_order(
    ) -> Result<(), String> {
        use gpu::{wgpu, GpuContext};
        use windows::Win32::Graphics::Direct3D12::D3D12_FENCE_FLAG_NONE;
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;
        let texture = context.create_render_texture(64, 64, "ordered-planar-discard");
        unsafe {
            let device = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 required")?
                .raw_device()
                .clone();
            let queue = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 required")?
                .raw_queue()
                .clone();
            let resource = texture
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 texture required")?
                .raw_resource()
                .clone();
            let create_fence = || -> Result<ID3D12Fence, String> {
                device
                    .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                    .map_err(|e| e.to_string())
            };
            let gate = create_fence()?;
            let submitted = create_fence()?;
            let consumer = create_fence()?;
            queue.Wait(&gate, 1).map_err(|e| e.to_string())?;
            queue.Signal(&consumer, 1).map_err(|e| e.to_string())?;
            let publications = WindowsPublicationQueue::default();
            publications.bind_context(&context);
            publications.enqueue_external(
                "discarded".into(),
                make_planar_desc(
                    resource.as_raw() as usize as u64,
                    &submitted,
                    &consumer,
                    2,
                    2,
                ),
                64,
                64,
            )?;
            publications.discard_texture("discarded");
            let before_gate = consumer.GetCompletedValue();
            gate.Signal(1).map_err(|e| e.to_string())?;
            context.queue().submit([]);
            context
                .device()
                .poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(std::time::Duration::from_secs(5)),
                })
                .map_err(|e| e.to_string())?;
            assert_eq!(before_gate, 0);
            assert_eq!(consumer.GetCompletedValue(), 2);
            assert_eq!(submitted.GetCompletedValue(), 2);
        }
        Ok(())
    }

    unsafe extern "C" fn count_shared_release(
        release_ctx: *mut c_void,
        _host_queue: *mut c_void,
        status: u32,
    ) {
        assert_eq!(status, EXTERNAL_IMPORT_RETIRED_DISCARDED);
        // SAFETY: test passes a valid `AtomicU32` pointer outliving `WindowsPublicationQueue`.
        unsafe {
            (*(release_ctx.cast::<AtomicU32>())).fetch_add(1, Ordering::AcqRel);
        }
    }

    fn shared_desc(generation: u64, counter: &AtomicU32) -> ExternalTextureImportV1 {
        ExternalTextureImportV1 {
            abi_version: EXTERNAL_TEXTURE_IMPORT_ABI_VERSION,
            handle_kind: EXTERNAL_TEXTURE_HANDLE_D3D12_SHARED_PLANES,
            pixel_format: EXTERNAL_PIXEL_FORMAT_NV12,
            color_space: EXTERNAL_COLOR_SPACE_BT709_LIMITED,
            generation,
            primary_handle: 1,
            secondary_handle: 2,
            array_layer: 0,
            flags: 0,
            optional_gpu_wait_fence: 0,
            gpu_wait_fence_value: 0,
            release_ctx: std::ptr::from_ref(counter) as *mut c_void,
            release_fn: Some(count_shared_release),
        }
    }

    #[test]
    fn import_validation_rejects_invalid_abi_and_odd_dimensions() {
        let counter = AtomicU32::new(0);
        let valid = shared_desc(1, &counter);
        assert!(validate_external_import("frame", &valid, 1920, 1080).is_ok());
        assert!(validate_external_import("frame", &shared_desc(0, &counter), 1920, 1080).is_err());
        assert!(validate_external_import("frame", &valid, 1919, 1080).is_err());
        let mut bad_abi = valid;
        bad_abi.abi_version = 99;
        assert!(validate_external_import("frame", &bad_abi, 1920, 1080).is_err());
        let _ = EXTERNAL_IMPORT_RETIRED_SUBMITTED;
    }

    #[test]
    fn shared_queue_supersedes_same_texture_and_retires_superseded_entry_via_callback() {
        let retired = AtomicU32::new(0);
        let queue = WindowsPublicationQueue::default();
        for index in 0..MAX_PENDING_PUBLICATIONS {
            queue
                .enqueue_external(
                    format!("video:m{index}:frame"),
                    shared_desc(index as u64 + 1, &retired),
                    64,
                    64,
                )
                .expect("initial publication");
        }
        assert!(
            queue
                .enqueue_external(
                    "video:other:frame".into(),
                    shared_desc(99, &retired),
                    64,
                    64
                )
                .is_err(),
            "full queue refuses unrelated texture without invoking release_fn on rejected input"
        );
        assert_eq!(retired.load(Ordering::Acquire), 0);
        queue
            .enqueue_external("video:m0:frame".into(), shared_desc(120, &retired), 64, 64)
            .expect("newest frame supersedes resident texture");
        assert_eq!(
            retired.load(Ordering::Acquire),
            1,
            "superseded publication invokes plugin release_fn(DISCARDED)"
        );
        assert!(queue
            .enqueue_external("video:m0:frame".into(), shared_desc(120, &retired), 64, 64)
            .is_err());
        queue.discard_texture("video:m1:frame");
        assert_eq!(retired.load(Ordering::Acquire), 2);
    }

    #[test]
    fn out_of_order_generations_across_textures_are_both_accepted() {
        let retired = AtomicU32::new(0);
        let queue = WindowsPublicationQueue::default();
        queue
            .enqueue_external(
                "video:m1:rear:frame".into(),
                shared_desc(101, &retired),
                64,
                64,
            )
            .expect("rear publication");
        queue
            .enqueue_external("video:m1:frame".into(), shared_desc(100, &retired), 64, 64)
            .expect("front publication must not be rejected as stale");
        assert!(queue
            .enqueue_external("video:m1:frame".into(), shared_desc(100, &retired), 64, 64)
            .is_err());
    }

    #[test]
    fn discard_texture_preserves_unrelated_planar_entries_when_ring_refills() -> Result<(), String>
    {
        use gpu::{wgpu, GpuContext};
        use windows::Win32::Graphics::Direct3D12::D3D12_FENCE_FLAG_NONE;

        let context = pollster::block_on(GpuContext::new_native()).map_err(|e| e.to_string())?;
        let texture = context.create_render_texture(64, 64, "discard-preserve-planar");
        unsafe {
            let device = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 required")?
                .raw_device()
                .clone();
            let resource = texture
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 texture required")?
                .raw_resource()
                .clone();
            let create_fence = || -> Result<ID3D12Fence, String> {
                device
                    .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                    .map_err(|e| e.to_string())
            };
            let drop_sub = create_fence()?;
            let drop_con = create_fence()?;
            let keep_sub = create_fence()?;
            let keep_con = create_fence()?;

            let queue = WindowsPublicationQueue::default();
            queue.bind_context(&context);

            queue.enqueue_external(
                "keep-a".into(),
                make_planar_desc(
                    resource.as_raw() as usize as u64,
                    &keep_sub,
                    &keep_con,
                    1,
                    1,
                ),
                64,
                64,
            )?;
            queue.enqueue_external(
                "drop-me".into(),
                make_planar_desc(
                    resource.as_raw() as usize as u64,
                    &drop_sub,
                    &drop_con,
                    1,
                    2,
                ),
                64,
                64,
            )?;
            queue.discard_texture("drop-me");

            for gen in 3..=(2 + MAX_PENDING_PUBLICATIONS as u64) {
                queue.enqueue_external(
                    format!("burst-{gen}"),
                    make_planar_desc(
                        resource.as_raw() as usize as u64,
                        &keep_sub,
                        &keep_con,
                        gen,
                        gen,
                    ),
                    64,
                    64,
                )?;
            }

            assert_eq!(drop_sub.GetCompletedValue(), 1);
            assert_eq!(keep_sub.GetCompletedValue(), 0);
            assert_eq!(queue.planar_deferred.lock().len(), 1);
            assert_eq!(queue.planar.len(), MAX_PENDING_PUBLICATIONS);

            queue.release_pending();
            context.queue().submit([]);
            context
                .device()
                .poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(std::time::Duration::from_secs(5)),
                })
                .map_err(|e| e.to_string())?;
            assert!(queue.planar_deferred.lock().is_empty());
            assert!(queue.planar.is_empty());
        }
        Ok(())
    }

    #[test]
    fn batched_planar_drain_retains_imports_across_full_cache_eviction() -> Result<(), String> {
        use super::MAX_PLANAR_IMPORTS;
        use gpu::{wgpu, GpuContext};
        use windows::Win32::Graphics::Direct3D12::{ID3D12Resource, D3D12_FENCE_FLAG_NONE};

        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;

        let make_nv12 = |label: &'static str, width: u32, height: u32, layers: u32| {
            context.device().create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: layers,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::NV12,
                usage: wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
        };

        let filler = make_nv12("full-cache-filler", 16, 16, MAX_PLANAR_IMPORTS as u32);
        let front_tex = make_nv12("batch-front-nv12", 64, 64, 1);
        let rear_tex = make_nv12("batch-rear-nv12", 64, 64, 1);

        // SAFETY: all textures and fences stay live on the same DX12 test device.
        let (filler_res, front_res, rear_res, front_sub, front_con, rear_sub, rear_con) = unsafe {
            let device = context
                .device()
                .as_hal::<wgpu::hal::dx12::Api>()
                .ok_or("DX12 required")?
                .raw_device()
                .clone();
            let raw_res = |tex: &wgpu::Texture| -> Result<ID3D12Resource, String> {
                Ok(tex
                    .as_hal::<wgpu::hal::dx12::Api>()
                    .ok_or("DX12 texture required")?
                    .raw_resource()
                    .clone())
            };
            let create_fence = || -> Result<ID3D12Fence, String> {
                device
                    .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                    .map_err(|e| e.to_string())
            };
            (
                raw_res(&filler)?,
                raw_res(&front_tex)?,
                raw_res(&rear_tex)?,
                create_fence()?,
                create_fence()?,
                create_fence()?,
                create_fence()?,
            )
        };

        let publications = WindowsPublicationQueue::default();
        publications.bind_context(&context);

        let mut runtime = super::RenderRuntime {
            compositor: compositor::Compositor::new(&context),
            effects: effects::EffectPipeline::new(&context),
            masks: masks::MaskFeatherPipeline::new(&context),
            yuv_converter: gpu::YuvConverter::new(&context),
            context,
            readback_ring: None,
            overlay: None,
            video_device: None,
            planar_generations: Default::default(),
            analysis_luma_owners: Default::default(),
            planar_imports: Default::default(),
            export_targets: Vec::new(),
            export_fence: None,
            pending_export_submission: None,
        };

        // Pre-fill all 128 cache slots with higher generations (> 1) so inserting
        // two new generation-1 allocations in one batch forces eviction of the
        // first low-generation entry when the second is inserted.
        for layer in 0..MAX_PLANAR_IMPORTS {
            super::cached_planar_import(
                &mut runtime.planar_imports,
                &runtime.context,
                &filler_res,
                layer as u32,
                &format!("cached-owner-{layer}"),
                100 + layer as u64,
            )?;
        }
        assert_eq!(runtime.planar_imports.len(), MAX_PLANAR_IMPORTS);

        publications.enqueue_external(
            "batch-front".into(),
            make_planar_desc(
                front_res.as_raw() as usize as u64,
                &front_sub,
                &front_con,
                1,
                1,
            ),
            64,
            64,
        )?;
        publications.enqueue_external(
            "batch-rear".into(),
            make_planar_desc(
                rear_res.as_raw() as usize as u64,
                &rear_sub,
                &rear_con,
                1,
                1,
            ),
            64,
            64,
        )?;

        publications.drain(&mut runtime)?;
        assert_eq!(runtime.planar_imports.len(), MAX_PLANAR_IMPORTS);
        assert!(
            !runtime
                .planar_imports
                .contains_key(&(front_res.as_raw() as usize, 0)),
            "inserting batch-rear at generation 1 should evict batch-front from the full cache"
        );
        assert!(
            runtime
                .planar_imports
                .contains_key(&(rear_res.as_raw() as usize, 0)),
            "batch-rear should remain cached after drain"
        );
        assert_eq!(unsafe { front_sub.GetCompletedValue() }, 1);
        assert_eq!(unsafe { rear_sub.GetCompletedValue() }, 1);
        runtime
            .context
            .device()
            .poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            })
            .map_err(|e| e.to_string())?;
        assert_eq!(unsafe { front_con.GetCompletedValue() }, 1);
        assert_eq!(unsafe { rear_con.GetCompletedValue() }, 1);
        assert!(runtime
            .compositor
            .reusable_texture("batch-front", 64, 64)
            .is_some());
        assert!(runtime
            .compositor
            .reusable_texture("batch-rear", 64, 64)
            .is_some());
        Ok(())
    }
}
