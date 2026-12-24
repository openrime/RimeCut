#![cfg(target_os = "windows")]

use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::{Mutex, RwLock};
use rimecut_plugin_api::{
    D3d12PlanarTextureLease, D3d12TextureLease, GpuResourceHandle, GPU_RESOURCE_D3D12_TEXTURE,
};
use windows::core::Interface;
use windows::Win32::Graphics::Direct3D12::{ID3D12CommandQueue, ID3D12Fence, ID3D12Resource};
use windows_sys::Win32::Foundation::{CloseHandle, DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, SetEvent};

use super::state::RenderRuntime;

/// Keep producer slots flowing without allowing native callbacks to accumulate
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
        // SAFETY: the accepted lease retains the same-device allocation.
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

/// Owns a duplicated Windows handle and closes it at the end of its host lifetime.
struct OwnedHandle(HANDLE);

// Windows handles are process-wide kernel object references.  Ownership is exclusive
// and the only cross-thread operation performed is `SetEvent` on an event handle.
unsafe impl Send for OwnedHandle {}

impl OwnedHandle {
    fn duplicate(handle: u64, name: &str) -> Result<Self, String> {
        if handle == 0 {
            return Err(format!("D3D12 lease is missing its {name}"));
        }
        let process = unsafe { GetCurrentProcess() };
        let mut duplicate: HANDLE = std::ptr::null_mut();
        let succeeded = unsafe {
            DuplicateHandle(
                process,
                handle as HANDLE,
                process,
                &mut duplicate,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        };
        if succeeded == 0 || duplicate.is_null() {
            return Err(format!("duplicate D3D12 lease {name} failed"));
        }
        Ok(Self(duplicate))
    }

    fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// Signals the producer before closing the duplicated event, including every discard
/// path.  Re-signaling a manual-reset event is harmless and makes cleanup idempotent.
struct ReleaseEvent(OwnedHandle);

unsafe impl Send for ReleaseEvent {}

impl ReleaseEvent {
    fn signal(&self) {
        unsafe { SetEvent(self.0.raw()) };
    }
}

impl Drop for ReleaseEvent {
    fn drop(&mut self) {
        self.signal();
    }
}

struct PendingPublication {
    texture_id: String,
    width: u32,
    height: u32,
    planes: GpuResourceHandle,
    source: PublicationSource,
    release_event: Option<ReleaseEvent>,
}

enum PublicationSource {
    SharedPlanes {
        y: OwnedHandle,
        uv: OwnedHandle,
    },
    Planar {
        resource: ID3D12Resource,
        layer: u32,
        completion: PlanarCompletion,
    },
}

struct PlanarCompletion {
    submitted: ID3D12Fence,
    consumer: ID3D12Fence,
    value: u64,
    queued: bool,
    queue: ID3D12CommandQueue,
}

impl PlanarCompletion {
    fn submitted(&mut self) -> Result<(), String> {
        // SAFETY: references belong to the same validated host device. Signal
        // the GPU fence before publishing readiness, preventing a queue wait
        // from being submitted ahead of its own completion signal.
        unsafe {
            if self.queued {
                return Ok(());
            }
            self.queue
                .Signal(&self.consumer, self.value)
                .map_err(|e| e.to_string())?;
            self.submitted
                .Signal(self.value)
                .map_err(|e| e.to_string())?;
            self.queued = true;
        }
        Ok(())
    }
}

impl Drop for PlanarCompletion {
    fn drop(&mut self) {
        if let Err(error) = self.submitted() {
            eprintln!("[gpu] native lease retirement failed: {error}");
        }
    }
}

#[derive(Default)]
struct QueueState {
    pending: VecDeque<PendingPublication>,
    /// Newest accepted generation *per texture id*. The producer's counter is
    /// globally monotonic at decode time, but arrival order is not: a
    /// dual-track panorama decodes front and rear on separate threads, so the
    /// rear frame can enter this queue with a higher generation before the
    /// front frame of the same instant arrives. Comparing against one global
    /// value rejected that front frame as stale, its texture never reached
    /// the store, and the capture failed with "Texture ... is not available".
    /// Staleness is only meaningful between publications of the same texture.
    newest_generations: HashMap<String, u64>,
}

/// The native callback only enters this queue.  It deliberately has no reference to
/// `RenderState::gpu`, so a decoder thread can never block on the renderer mutex.
pub struct WindowsPublicationQueue {
    state: Mutex<QueueState>,
    planar: gpu::native_codec::NativeFrameRing<PendingPublication>,
    /// Consumer-side FIFO buffer preserving non-matching planar entries during
    /// `discard_texture` and serializing `drain`/`discard_texture`/`release_pending`
    /// without ever acquiring a mutex on lock-free `enqueue_planar`.
    planar_deferred: Mutex<VecDeque<PendingPublication>>,
    legacy_pending: AtomicBool,
    // Updated only when publishing a GPU runtime. Snapshotting this session
    // metadata never enters the renderer mutex or the legacy admission lock.
    retirement_queue: RwLock<Option<ID3D12CommandQueue>>,
}

impl Default for WindowsPublicationQueue {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            legacy_pending: AtomicBool::new(false),
            retirement_queue: RwLock::new(None),
            planar_deferred: Mutex::new(VecDeque::new()),
            planar: gpu::native_codec::NativeFrameRing::new(
                std::num::NonZeroUsize::MIN.saturating_add(MAX_PENDING_PUBLICATIONS - 1),
            ),
        }
    }
}

impl WindowsPublicationQueue {
    pub fn bind_context(&self, context: &gpu::GpuContext) {
        // SAFETY: clone the queue owned by this runtime, without creating a
        // second device/queue. Accepted leases retain this exact queue across
        // runtime replacement and retire after its earlier consumer signals.
        *self.retirement_queue.write() =
            unsafe { context.device().as_hal::<gpu::wgpu::hal::dx12::Api>() }
                .map(|device| device.raw_queue().clone());
    }

    pub fn enqueue_planar(
        &self,
        texture_id: String,
        lease: D3d12PlanarTextureLease,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        if texture_id.is_empty()
            || lease.resource == 0
            || lease.submitted_fence == 0
            || lease.consumer_fence == 0
            || lease.fence_value == 0
            || lease.generation == 0
            || width == 0
            || height == 0
            || width % 2 != 0
            || height % 2 != 0
        {
            return Err("invalid planar decoder lease".into());
        }
        let raw = lease.resource as usize as *mut c_void;
        // SAFETY: the producer borrows a live ID3D12Resource for this callback.
        // Clone its COM reference before the producer's descriptor expires.
        let resource = unsafe { ID3D12Resource::from_raw_borrowed(&raw) }
            .ok_or("missing planar decoder resource")?
            .clone();
        let queue = self
            .retirement_queue
            .read()
            .clone()
            .ok_or("native publication queue has no GPU session")?;
        // SAFETY: these owned interfaces retain their parent devices. A late
        // descriptor from an old runtime cannot signal on the replacement.
        unsafe {
            let mut source_device: Option<windows::Win32::Graphics::Direct3D12::ID3D12Device> =
                None;
            let mut queue_device: Option<windows::Win32::Graphics::Direct3D12::ID3D12Device> = None;
            resource
                .GetDevice(&mut source_device)
                .map_err(|e| e.to_string())?;
            queue
                .GetDevice(&mut queue_device)
                .map_err(|e| e.to_string())?;
            if source_device.as_ref().map(Interface::as_raw)
                != queue_device.as_ref().map(Interface::as_raw)
            {
                return Err("planar publication belongs to a retired GPU device".into());
            }
        }
        let submitted = lease.submitted_fence as usize as *mut c_void;
        let consumer = lease.consumer_fence as usize as *mut c_void;
        // SAFETY: fences are borrowed COM references valid for this callback;
        // own them before accepting the descriptor into the fixed ring.
        let completion = unsafe {
            PlanarCompletion {
                submitted: ID3D12Fence::from_raw_borrowed(&submitted)
                    .ok_or("missing submitted fence")?
                    .clone(),
                consumer: ID3D12Fence::from_raw_borrowed(&consumer)
                    .ok_or("missing consumer fence")?
                    .clone(),
                value: lease.fence_value,
                queued: false,
                queue,
            }
        };
        let publication = PendingPublication {
            texture_id: texture_id.clone(),
            width,
            height,
            planes: GpuResourceHandle {
                kind: GPU_RESOURCE_D3D12_TEXTURE,
                reserved: lease.reserved,
                generation: lease.generation,
                primary: 0,
                secondary: 0,
            },
            source: PublicationSource::Planar {
                resource,
                layer: lease.array_layer,
                completion,
            },
            release_event: None,
        };
        // The formal planar path never enters the legacy admission mutex.
        // Refusal drops only this lease; it never overwrites an occupied slot.
        self.planar
            .try_push(publication)
            .map_err(|_| "native frame ring is full".into())
    }

    pub fn enqueue(
        &self,
        texture_id: String,
        lease: D3d12TextureLease,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        let planes = lease.planes;
        validate_lease(&texture_id, planes, lease.release_event, width, height)?;

        let mut state = self.state.lock();
        let newest = state
            .newest_generations
            .get(&texture_id)
            .copied()
            .unwrap_or(0);
        if planes.generation <= newest {
            // The producer holds its slot until the lease's release event is
            // signalled. Rejecting here used to drop the lease without ever
            // waking it, so every refused publication leaked one DXVA output
            // slot and the pool drained into "no free texture slots".
            drop(state);
            signal_release(lease.release_event);
            return Err(format!(
                "stale D3D12 texture generation {}",
                planes.generation
            ));
        }
        if state.pending.len() >= MAX_PENDING_PUBLICATIONS {
            // A seek decodes a GOP faster than the renderer drains, and a
            // dual-track source publishes twice per frame. Refusing the newest
            // frame failed the whole decode; the queue only has to carry the
            // newest publication per texture, so an undrained older one for the
            // same id is superseded. Dropping it signals its release event and
            // returns the producer slot.
            if let Some(index) = state
                .pending
                .iter()
                .position(|publication| publication.texture_id == texture_id)
            {
                state.pending.remove(index);
            } else {
                drop(state);
                signal_release(lease.release_event);
                return Err("D3D12 publication queue is full".into());
            }
        }

        // Duplicate while still holding the admission lock.  That makes generation
        // ordering and capacity checks atomic across concurrent producer callbacks.
        let y_plane = OwnedHandle::duplicate(planes.primary, "Y plane")?;
        let uv_plane = OwnedHandle::duplicate(planes.secondary, "UV plane")?;
        let release_event = ReleaseEvent(OwnedHandle::duplicate(
            lease.release_event,
            "release event",
        )?);
        state
            .newest_generations
            .insert(texture_id.clone(), planes.generation);
        state.pending.push_back(PendingPublication {
            texture_id,
            width,
            height,
            planes,
            source: PublicationSource::SharedPlanes {
                y: y_plane,
                uv: uv_plane,
            },
            release_event: Some(release_event),
        });
        self.legacy_pending.store(true, Ordering::Release);
        Ok(())
    }

    /// Discard an unpublished texture when its compositor owner releases it.  Dropping
    /// its event signals the producer and closes every duplicated handle.
    pub fn discard_texture(&self, texture_id: &str) {
        {
            let mut deferred = self.planar_deferred.lock();
            deferred.retain(|entry| entry.texture_id != texture_id);
            // Move all currently buffered planar descriptors into the consumer-side
            // FIFO so unrelated live entries can never be dropped by a concurrent
            // `enqueue_planar` filling the ring, and FIFO generation order stays intact.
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

    /// Discard every accepted-but-imported publication. Dropping the leases
    /// signals each decoder producer so a closed session cannot keep a slot.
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
    /// Each output ID is unique to its generation, so it is never overwritten while a
    /// compositor frame still owns it.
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
        for publication in batch.drain(..) {
            let generation = publication.planes.generation;
            if generation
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
                .insert(publication.texture_id.clone(), generation);
            import_and_convert(runtime, publication)?;
        }
        if !self.legacy_pending.swap(false, Ordering::AcqRel) {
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
            // Dropping pending signals every producer event after the borrowed planes
            // are abandoned, rather than allowing a permanently blocked decoder slot.
            return Err("D3D12 shared textures require the D3D12 renderer".into());
        }

        let poll_device = runtime.context.device().clone();
        for publication in pending {
            import_and_convert(runtime, publication)?;
        }
        // Completion callbacks are driven without retaining the GPU mutex.  This is a
        // non-blocking poll; normal render traffic continues to drive it as well.
        let _ = poll_device.poll(gpu::wgpu::PollType::Poll);
        Ok(())
    }
}

fn validate_lease(
    texture_id: &str,
    planes: GpuResourceHandle,
    release_event: u64,
    width: u32,
    height: u32,
) -> Result<(), String> {
    if texture_id.is_empty() {
        return Err("D3D12 texture lease is missing its texture ID".into());
    }
    if planes.kind != GPU_RESOURCE_D3D12_TEXTURE {
        return Err("D3D12 texture lease has invalid plane resource kind".into());
    }
    if planes.primary == 0 || planes.secondary == 0 || release_event == 0 {
        return Err("D3D12 texture lease is missing shared handles".into());
    }
    if planes.generation == 0 {
        return Err("D3D12 texture lease is missing its ABI generation".into());
    }
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return Err("D3D12 texture lease dimensions must be positive and even".into());
    }
    Ok(())
}

/// Wake a producer slot for a lease this queue refused to take ownership of.
/// Accepted leases are released by `ReleaseEvent::drop` instead.
fn signal_release(release_event: u64) {
    if release_event == 0 {
        return;
    }
    // SAFETY: the producer owns this event for the lifetime of the callback and
    // `SetEvent` on a manual-reset event is idempotent. Invariant owner: the
    // native codec plugin, which waits on the same handle before reusing the slot.
    unsafe {
        SetEvent(release_event as HANDLE);
    }
}

fn import_and_convert(
    runtime: &mut RenderRuntime,
    publication: PendingPublication,
) -> Result<(), String> {
    let PendingPublication {
        texture_id,
        width,
        height,
        planes,
        source,
        release_event,
    } = publication;
    if let PublicationSource::Planar {
        resource,
        layer,
        completion,
    } = source
    {
        // SAFETY: the accepted producer checkout remains exclusive until its
        // release event is signaled after the queued conversion completes.
        let imported = cached_planar_import(
            &mut runtime.planar_imports,
            &runtime.context,
            &resource,
            layer,
            &texture_id,
            planes.generation,
        )?;
        let texture = &imported.texture;
        if texture.width() != width || texture.height() != height {
            return Err("planar decoder layer or dimensions do not match the lease".into());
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
        let full_range = planes.reserved & 1 != 0;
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
        // Both outputs are owned by the host. No later pass borrows the
        // decoder allocation. Queue
        // retirement here so preparing the next stereo pair never waits for
        // presentation of the current scene (which can itself await capture).
        drop(completion);
        runtime
            .compositor
            .upsert_texture(texture_id.clone(), output, width, height);
        if let Some(luma) = luma {
            runtime.compositor.set_native_frame_luma(&texture_id, luma);
        }
        return Ok(());
    }
    let PublicationSource::SharedPlanes {
        y: _y_plane,
        uv: _uv_plane,
    } = source
    else {
        return Err("invalid native publication source".into());
    };
    let (y_format, uv_format) = if planes.reserved & 1 != 0 {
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
    let y_texture = unsafe {
        runtime.context.import_d3d12_shared_texture_with_format(
            _y_plane.raw() as *mut c_void,
            width,
            height,
            y_format,
        )
    }?;
    let uv_texture = unsafe {
        runtime.context.import_d3d12_shared_texture_with_format(
            _uv_plane.raw() as *mut c_void,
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
        None => {
            runtime
                .yuv_converter
                .convert(&runtime.context, &y_texture, &uv_texture, width, height)
        }
    };
    runtime
        .compositor
        .upsert_texture(texture_id, output, width, height);

    // Queue submission has happened in `convert`.  Hold the plane handles until wgpu
    // reports that submission complete, then wake the producer slot.  No plugin code
    // is called from this callback.
    runtime.context.queue().on_submitted_work_done(move || {
        drop((_y_plane, _uv_plane, release_event));
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{validate_lease, WindowsPublicationQueue, MAX_PENDING_PUBLICATIONS};
    use rimecut_plugin_api::{D3d12TextureLease, GpuResourceHandle, GPU_RESOURCE_D3D12_TEXTURE};

    #[test]
    fn converted_planar_output_releases_decode_before_any_scene_is_presented() -> Result<(), String>
    {
        use gpu::{wgpu, GpuContext};
        use rimecut_plugin_api::D3d12PlanarTextureLease;
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D12::{ID3D12Fence, D3D12_FENCE_FLAG_NONE};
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
        // The producer has no writes and no decoder owns this allocation.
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
        publications.enqueue_planar(
            "capture-source".into(),
            D3d12PlanarTextureLease {
                resource: resource.as_raw() as usize as u64,
                submitted_fence: submitted.as_raw() as usize as u64,
                consumer_fence: consumer.as_raw() as usize as u64,
                fence_value: 1,
                generation: 1,
                array_layer: 0,
                reserved: 0,
            },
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
        };
        publications.drain(&mut runtime)?;
        // Next stereo capture must be admitted before rendering the current
        // scene: its source is now the owned conversion output, not NV12.
        // SAFETY: this test retains its own device and fence through observation.
        assert_eq!(
            unsafe { submitted.GetCompletedValue() },
            1,
            "conversion submission must release decode without a scene-present dependency"
        );
        runtime
            .context
            .device()
            .poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(std::time::Duration::from_secs(5)),
            })
            .map_err(|e| e.to_string())?;
        // SAFETY: GPU poll completed while this test still owns the fence.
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
        // SAFETY: this test owns the texture on this retained DX12 context.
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
        assert_eq!(
            first, second,
            "the same decoded allocation must not recreate GPU views each frame"
        );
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
        assert_ne!(
            first, next,
            "a retired owner's wrapper must not survive source close"
        );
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
        // SAFETY: this test owns the texture on this retained DX12 context.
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
        assert!(
            imports.is_empty(),
            "releasing the latest owner must evict the reused planar import"
        );
        Ok(())
    }

    #[test]
    fn discarding_a_planar_ring_entry_retires_only_its_owned_fences() {
        use gpu::{wgpu, GpuContext};
        use rimecut_plugin_api::D3d12PlanarTextureLease;
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D12::{ID3D12Fence, D3D12_FENCE_FLAG_NONE};
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .expect("test hardware context");
        let texture = context.create_render_texture(64, 64, "discarded-planar-lease");
        // SAFETY: this test owns its device and idle texture. The lease is
        // discarded before import, so no decoder/GPU consumer can touch it.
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
                .enqueue_planar(
                    "ring-picture".into(),
                    D3d12PlanarTextureLease {
                        resource: resource.as_raw() as usize as u64,
                        submitted_fence: submitted.as_raw() as usize as u64,
                        consumer_fence: consumer.as_raw() as usize as u64,
                        fence_value: 1,
                        generation: 1,
                        array_layer: 0,
                        reserved: 0,
                    },
                    64,
                    64,
                )
                .expect("ring accepts descriptor");
            assert_eq!(submitted.GetCompletedValue(), 0);
            assert_eq!(consumer.GetCompletedValue(), 0);
            queue.discard_texture("another-picture");
            assert_eq!(
                submitted.GetCompletedValue(),
                0,
                "unrelated discard must preserve ownership"
            );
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
    fn discarded_planar_completion_stays_after_an_older_queued_consumer_signal(
    ) -> Result<(), String> {
        use gpu::{wgpu, GpuContext};
        use rimecut_plugin_api::D3d12PlanarTextureLease;
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D12::{ID3D12Fence, D3D12_FENCE_FLAG_NONE};
        let context = pollster::block_on(async {
            let instance = GpuContext::create_instance().await;
            GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;
        let texture = context.create_render_texture(64, 64, "ordered-planar-discard");
        // SAFETY: this test owns the device, idle texture and fences. The
        // explicit gate models an older in-flight consumer without a sleep.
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
            publications.enqueue_planar(
                "discarded".into(),
                D3d12PlanarTextureLease {
                    resource: resource.as_raw() as usize as u64,
                    submitted_fence: submitted.as_raw() as usize as u64,
                    consumer_fence: consumer.as_raw() as usize as u64,
                    fence_value: 2,
                    generation: 2,
                    array_layer: 0,
                    reserved: 0,
                },
                64,
                64,
            )?;
            publications.discard_texture("discarded");
            let before_gate = consumer.GetCompletedValue();
            // Release the test gate even when the following assertions fail.
            gate.Signal(1).map_err(|e| e.to_string())?;
            context.queue().submit([]);
            context
                .device()
                .poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(std::time::Duration::from_secs(5)),
                })
                .map_err(|e| e.to_string())?;
            assert_eq!(
                before_gate, 0,
                "discard must not CPU-signal ahead of queued GPU consumers"
            );
            assert_eq!(
                consumer.GetCompletedValue(),
                2,
                "older GPU signal must not rewind retirement"
            );
            assert_eq!(submitted.GetCompletedValue(), 2);
        }
        Ok(())
    }

    fn planes(generation: u64) -> GpuResourceHandle {
        GpuResourceHandle {
            kind: GPU_RESOURCE_D3D12_TEXTURE,
            reserved: 0,
            generation,
            primary: 1,
            secondary: 2,
        }
    }

    #[test]
    fn lease_validation_rejects_stale_shapes_before_handle_duplication() {
        assert!(validate_lease("frame", planes(1), 3, 1920, 1080).is_ok());
        assert!(validate_lease("frame", planes(0), 3, 1920, 1080).is_err());
        assert!(validate_lease("frame", planes(1), 3, 1919, 1080).is_err());
    }

    /// A seek decodes faster than the renderer drains; an older publication for
    /// the same texture is superseded instead of failing the newest decode.
    #[test]
    fn a_full_queue_supersedes_the_same_texture_instead_of_rejecting() {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::CreateEventW;

        unsafe {
            let event = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            assert!(!event.is_null(), "CreateEventW failed");
            let handle = event as usize as u64;
            let lease = |generation: u64| D3d12TextureLease {
                planes: GpuResourceHandle {
                    kind: GPU_RESOURCE_D3D12_TEXTURE,
                    reserved: 0,
                    generation,
                    primary: handle,
                    secondary: handle,
                },
                release_event: handle,
            };
            let queue = WindowsPublicationQueue::default();
            for index in 0..MAX_PENDING_PUBLICATIONS {
                queue
                    .enqueue(
                        format!("video:m{index}:frame"),
                        lease(index as u64 + 1),
                        64,
                        64,
                    )
                    .expect("initial publication");
            }
            // An unrelated texture id has nothing to supersede.
            assert!(
                queue
                    .enqueue("video:other:frame".into(), lease(99), 64, 64)
                    .is_err(),
                "a full queue still refuses a texture it is not already holding"
            );
            // The newest frame of a resident texture replaces its undrained one.
            queue
                .enqueue("video:m0:frame".into(), lease(120), 64, 64)
                .expect("newest frame supersedes the same texture");
            // A replayed generation for that texture stays stale.
            assert!(
                queue
                    .enqueue("video:m0:frame".into(), lease(120), 64, 64)
                    .is_err(),
                "a repeated generation for one texture stays stale"
            );
            let _ = CloseHandle(event);
        }
    }

    /// media close retires unpublished leases by discarding them; the discard
    /// path must signal the producer's release event so decoder DXVA slots
    /// return to the pool instead of leaking `in_use` (premium #28).
    #[test]
    fn discard_texture_signals_the_producer_release_event() {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{
            CreateEventW, ResetEvent, WaitForSingleObject,
        };

        unsafe {
            let event = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            assert!(!event.is_null(), "CreateEventW failed");
            let handle = event as usize as u64;
            // Only handle validity matters to enqueue duplication; the event
            // doubles as the plane handles for this test.
            let lease = D3d12TextureLease {
                planes: GpuResourceHandle {
                    kind: GPU_RESOURCE_D3D12_TEXTURE,
                    reserved: 0,
                    generation: 1,
                    primary: handle,
                    secondary: handle,
                },
                release_event: handle,
            };
            let queue = WindowsPublicationQueue::default();
            queue
                .enqueue("video:m1:frame".into(), lease, 64, 64)
                .expect("enqueue lease");
            assert_eq!(
                WaitForSingleObject(event, 0),
                WAIT_TIMEOUT,
                "pending publication must hold the lease unsignaled"
            );
            queue.discard_texture("video:m1:frame");
            assert_eq!(
                WaitForSingleObject(event, 0),
                WAIT_OBJECT_0,
                "discard must signal the producer release event"
            );
            let _ = ResetEvent(event);
            let _ = CloseHandle(event);
        }
    }

    /// A dual-track panorama decodes front and rear on separate threads, so
    /// the rear frame can reach the queue with a higher generation before the
    /// front frame of the same instant. Those publications address different
    /// textures and neither supersedes the other: rejecting the front frame
    /// as stale kept its texture out of the compositor store for the whole
    /// session and every capture failed with "Texture ... is not available".
    #[test]
    fn out_of_order_generations_across_textures_are_both_accepted() {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::CreateEventW;

        unsafe {
            let event = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            assert!(!event.is_null(), "CreateEventW failed");
            let handle = event as usize as u64;
            let lease = |generation: u64| D3d12TextureLease {
                planes: GpuResourceHandle {
                    kind: GPU_RESOURCE_D3D12_TEXTURE,
                    reserved: 0,
                    generation,
                    primary: handle,
                    secondary: handle,
                },
                release_event: handle,
            };
            let queue = WindowsPublicationQueue::default();
            // Rear wins the race with the newer generation.
            queue
                .enqueue("video:m1:rear:frame".into(), lease(101), 64, 64)
                .expect("rear publication");
            // Front carries an older generation but is a different texture.
            queue
                .enqueue("video:m1:frame".into(), lease(100), 64, 64)
                .expect("front publication must not be rejected as stale");
            // A genuine replay of the same texture is still rejected.
            assert!(
                queue
                    .enqueue("video:m1:frame".into(), lease(100), 64, 64)
                    .is_err(),
                "a repeated generation for one texture stays stale"
            );
            let _ = CloseHandle(event);
        }
    }

    /// A refused publication must still wake the producer's slot. The queue
    /// never duplicated the release event for it, so nothing else can signal
    /// it and the decoder would hold that DXVA output slot forever.
    #[test]
    fn rejected_stale_publication_releases_the_producer_slot() {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{
            CreateEventW, ResetEvent, WaitForSingleObject,
        };

        unsafe {
            let event = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            assert!(!event.is_null(), "CreateEventW failed");
            let _ = ResetEvent(event);
            let handle = event as usize as u64;
            let lease = |generation: u64| D3d12TextureLease {
                planes: GpuResourceHandle {
                    kind: GPU_RESOURCE_D3D12_TEXTURE,
                    reserved: 0,
                    generation,
                    primary: handle,
                    secondary: handle,
                },
                release_event: handle,
            };
            let queue = WindowsPublicationQueue::default();
            queue
                .enqueue("video:m1:frame".into(), lease(2), 64, 64)
                .expect("first publication");
            // Same texture, older generation: refused as stale.
            assert!(
                queue
                    .enqueue("video:m1:frame".into(), lease(1), 64, 64)
                    .is_err(),
                "older generation for the same texture is stale"
            );
            assert_eq!(
                WaitForSingleObject(event, 0),
                WAIT_OBJECT_0,
                "the refused lease must wake the producer's slot"
            );
            let _ = CloseHandle(event);
        }
    }

    #[test]
    fn discard_texture_preserves_unrelated_planar_entries_when_ring_refills() -> Result<(), String>
    {
        use gpu::{wgpu, GpuContext};
        use rimecut_plugin_api::D3d12PlanarTextureLease;
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D12::{ID3D12Fence, D3D12_FENCE_FLAG_NONE};

        let context = pollster::block_on(GpuContext::new_native()).map_err(|e| e.to_string())?;
        let texture = context.create_render_texture(64, 64, "discard-preserve-planar");
        // SAFETY: this test owns the device, texture and fences.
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

            queue.enqueue_planar(
                "keep-a".into(),
                D3d12PlanarTextureLease {
                    resource: resource.as_raw() as usize as u64,
                    submitted_fence: keep_sub.as_raw() as usize as u64,
                    consumer_fence: keep_con.as_raw() as usize as u64,
                    fence_value: 1,
                    generation: 1,
                    array_layer: 0,
                    reserved: 0,
                },
                64,
                64,
            )?;
            queue.enqueue_planar(
                "drop-me".into(),
                D3d12PlanarTextureLease {
                    resource: resource.as_raw() as usize as u64,
                    submitted_fence: drop_sub.as_raw() as usize as u64,
                    consumer_fence: drop_con.as_raw() as usize as u64,
                    fence_value: 1,
                    generation: 2,
                    array_layer: 0,
                    reserved: 0,
                },
                64,
                64,
            )?;
            queue.discard_texture("drop-me");

            // Fill the lock-free ring completely after discard: the previously
            // retained "keep-a" entry must remain unretired in `planar_deferred`
            // without being dropped or reordered ahead of newer entries.
            for gen in 3..=(2 + MAX_PENDING_PUBLICATIONS as u64) {
                queue.enqueue_planar(
                    format!("burst-{gen}"),
                    D3d12PlanarTextureLease {
                        resource: resource.as_raw() as usize as u64,
                        submitted_fence: keep_sub.as_raw() as usize as u64,
                        consumer_fence: keep_con.as_raw() as usize as u64,
                        fence_value: gen,
                        generation: gen,
                        array_layer: 0,
                        reserved: 0,
                    },
                    64,
                    64,
                )?;
            }

            assert_eq!(
                drop_sub.GetCompletedValue(),
                1,
                "discarded texture must retire immediately"
            );
            assert_eq!(
                keep_sub.GetCompletedValue(),
                0,
                "unrelated live publication must not be dropped or prematurely retired"
            );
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
}
