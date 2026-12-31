use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use super::overlay::SurfaceOverlay;
use super::texture_bridge::ReadbackRing;
use compositor::Compositor;
use effects::EffectPipeline;
use gpu::GpuContext;
#[cfg(target_os = "windows")]
use gpu::YuvConverter;
use masks::MaskFeatherPipeline;

#[derive(Default)]
pub struct RenderFontCache {
    pub by_bytes: HashMap<Vec<u8>, Arc<compositor::RasterizerFont>>,
    pub by_family: HashMap<String, Arc<compositor::RasterizerFont>>,
}

#[derive(Clone)]
pub struct RenderState {
    // Drop Windows publication queue (which retains a raw D3D12 command queue
    // COM handle) BEFORE `gpu` drops the owning `GpuContext` / `wgpu::Instance`.
    #[cfg(target_os = "windows")]
    pub windows_publications: Arc<super::windows_publication::WindowsPublicationQueue>,
    pub gpu: Arc<Mutex<Option<RenderRuntime>>>,
    /// Serializes runtime construction. `gpu_init` awaits the device before
    /// publishing it; two concurrent calls used to build two runtimes and the
    /// later publish dropped the earlier one together with every texture,
    /// program tap and readback ring uploaded into it.
    pub gpu_init: Arc<tokio::sync::Mutex<()>>,
    /// Publication counter for the runtime in `gpu`: 0 means "no runtime".
    /// Frontends compare it to detect a host session that went away under them.
    pub gpu_epoch: Arc<AtomicU64>,
    pub fonts: Arc<Mutex<RenderFontCache>>,
    pub authorized_paths: Arc<Mutex<Option<crate::authorized_paths::AuthorizedPathRegistry>>>,
}

impl RenderState {
    pub fn new() -> Self {
        Self {
            gpu: Arc::new(Mutex::new(None)),
            gpu_init: Arc::new(tokio::sync::Mutex::new(())),
            gpu_epoch: Arc::new(AtomicU64::new(0)),
            fonts: Arc::new(Mutex::new(RenderFontCache::default())),
            authorized_paths: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "windows")]
            windows_publications: Arc::new(
                super::windows_publication::WindowsPublicationQueue::default(),
            ),
        }
    }

    pub fn attach_authorized_paths(
        &self,
        registry: crate::authorized_paths::AuthorizedPathRegistry,
    ) {
        *self.authorized_paths.lock() = Some(registry);
    }

    /// Publish a freshly built runtime and return the new session epoch.
    pub fn publish_runtime(&self, runtime: RenderRuntime) -> u64 {
        #[cfg(target_os = "windows")]
        self.windows_publications.bind_context(&runtime.context);
        #[cfg(target_os = "windows")]
        let device = runtime.context.device().clone();
        let epoch = self.gpu_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        *self.gpu.lock() = Some(runtime);
        #[cfg(target_os = "windows")]
        self.start_publication_pump(epoch, device);
        epoch
    }

    #[cfg(target_os = "windows")]
    fn start_publication_pump(&self, epoch: u64, device: gpu::wgpu::Device) {
        let state = self.clone();
        // One task per GPU runtime, never one detached waiter per video frame.
        // Idle previews still complete accepted GPU leases, including warmup.
        tauri::async_runtime::spawn(async move {
            let mut ticks = tokio::time::interval(std::time::Duration::from_millis(2));
            loop {
                ticks.tick().await;
                let active = {
                    let mut guard = state.gpu.lock();
                    if state.gpu_epoch.load(Ordering::SeqCst) != epoch {
                        false
                    } else if let Some(runtime) = guard.as_mut() {
                        if let Err(error) = state.windows_publications.drain(runtime) {
                            eprintln!("[gpu] native publication failed: {error}");
                        }
                        true
                    } else {
                        false
                    }
                };
                // Poll outside the global GPU mutex; callbacks only release
                // retained resources/events and never call back into plugins.
                let _ = device.poll(gpu::wgpu::PollType::Poll);
                if !active {
                    break;
                }
            }
        });
    }

    /// Session epoch of the published runtime, or 0 when there is none.
    pub fn runtime_epoch(&self) -> u64 {
        if self.gpu.lock().is_some() {
            self.gpu_epoch.load(Ordering::SeqCst)
        } else {
            0
        }
    }

    /// Read while the caller already holds `gpu`; avoids recursive locking.
    pub(crate) fn runtime_epoch_unchecked(&self) -> u64 {
        self.gpu_epoch.load(Ordering::SeqCst)
    }

    /// Error text for a command that arrived after the GPU session went away.
    /// Rate-limited: a provider retry loop must not flood the host log.
    pub fn missing_runtime(&self, site: &'static str) -> String {
        static REPORTED: AtomicU32 = AtomicU32::new(0);
        const LIMIT: u32 = 8;
        if REPORTED.fetch_add(1, Ordering::Relaxed) < LIMIT {
            eprintln!("[gpu] no runtime at {site}; the host GPU session is gone");
        }
        "GPU not initialized".to_owned()
    }

    /// Permanently dispose a set of texture IDs from both the pending
    /// publication queue and the active GPU runtime.
    pub fn release_textures<'a>(&self, ids: impl IntoIterator<Item = &'a str>) {
        let mut guard = self.gpu.lock();
        for id in ids {
            #[cfg(target_os = "windows")]
            self.windows_publications.forget_texture(id);
            if let Some(runtime) = guard.as_mut() {
                runtime.release_texture(id);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub(super) fn native_publication_owner(texture_id: &str) -> Option<&str> {
    let id = texture_id.strip_prefix("video:")?;
    id.strip_suffix(":frame")
        .or_else(|| id.rsplit_once(":frame:").map(|(owner, _)| owner))
}

pub struct RenderRuntime {
    pub compositor: Compositor,
    pub effects: EffectPipeline,
    pub masks: MaskFeatherPipeline,
    pub readback_ring: Option<ReadbackRing>,
    pub overlay: Option<SurfaceOverlay>,
    #[cfg(target_os = "windows")]
    pub yuv_converter: YuvConverter,
    #[cfg(target_os = "windows")]
    pub video_device: Option<gpu::native_codec::WindowsOn12Device>,
    #[cfg(target_os = "windows")]
    pub planar_generations: HashMap<String, u64>,
    #[cfg(target_os = "windows")]
    pub(super) analysis_luma_owners: std::collections::HashSet<String>,
    #[cfg(target_os = "windows")]
    pub(super) planar_imports:
        HashMap<(usize, u32), super::windows_publication::ImportedPlanarTexture>,
    /// Imported Windows export-ring targets, owned by this GPU device.
    #[cfg(target_os = "windows")]
    pub export_targets: Vec<(u64, gpu::wgpu::Texture)>,
    /// D3D12 fence on the host queue signaling native export completion events
    /// without blocking CPU frame submission.
    #[cfg(target_os = "windows")]
    pub export_fence: Option<gpu::native_codec::WindowsExportFence>,
    /// Cached Android export-ring render targets `(raw_ahb_ptr, (width, height), image)`.
    #[cfg(target_os = "android")]
    pub android_export_targets: Vec<(u64, (u32, u32), native_gpu::AndroidImportedImage)>,
    /// In-flight GPU submission for 1-frame deferred Metal / Android export rendering.
    pub pending_export_submission: Option<gpu::wgpu::SubmissionIndex>,
    // Drop `GpuContext` (and its `wgpu::Instance` / D3D12 device handles) last
    // so every GPU pipeline, imported texture, and D3D11On12 wrapper releases
    // while the underlying device and instance libraries are still alive.
    pub context: GpuContext,
}

#[cfg(target_os = "android")]
use gpu::native_codec as native_gpu;
impl RenderRuntime {
    pub fn wait_export_completion(&mut self) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        if let Some(fence) = &self.export_fence {
            fence.wait_idle(5_000)?;
        }
        if let Some(submission) = self.pending_export_submission.take() {
            self.context
                .device()
                .poll(gpu::wgpu::PollType::Wait {
                    submission_index: Some(submission),
                    timeout: Some(std::time::Duration::from_secs(5)),
                })
                .map_err(|error| format!("wait for pending export GPU submission: {error:?}"))?;
        }
        Ok(())
    }

    pub fn clear_export_targets(&mut self) {
        #[cfg(target_os = "windows")]
        self.export_targets.clear();
        #[cfg(target_os = "android")]
        {
            for (_, _, mut image) in self.android_export_targets.drain(..) {
                if image.ownership() == native_gpu::AndroidImageOwnership::Vulkan {
                    let _ = image.release_to_foreign(&self.context);
                }
            }
        }
    }

    pub fn release_texture(&mut self, texture_id: &str) {
        #[cfg(target_os = "windows")]
        {
            self.planar_imports
                .retain(|_, imported| imported.owner != texture_id);
            self.planar_generations.remove(texture_id);
        }
        self.compositor.release_texture(texture_id);
    }

    #[cfg(test)]
    pub(crate) fn from_context_for_test(context: GpuContext) -> Self {
        let compositor = Compositor::new(&context);
        let effects = EffectPipeline::new(&context);
        let masks = MaskFeatherPipeline::new(&context);
        #[cfg(target_os = "windows")]
        let yuv_converter = YuvConverter::new(&context);
        Self {
            context,
            compositor,
            effects,
            masks,
            readback_ring: None,
            overlay: None,
            #[cfg(target_os = "windows")]
            yuv_converter,
            #[cfg(target_os = "windows")]
            video_device: None,
            #[cfg(target_os = "windows")]
            planar_generations: HashMap::new(),
            #[cfg(target_os = "windows")]
            analysis_luma_owners: Default::default(),
            #[cfg(target_os = "windows")]
            planar_imports: HashMap::new(),
            #[cfg(target_os = "windows")]
            export_targets: Vec::new(),
            #[cfg(target_os = "windows")]
            export_fence: None,
            #[cfg(target_os = "android")]
            android_export_targets: Vec::new(),
            pending_export_submission: None,
        }
    }

    /// Builds the single GPU runtime. Plugin shaders and passes arrive through
    /// the shared render registration/submission commands, so nothing
    /// GPU-shaped is instantiated from a plugin descriptor here.
    pub async fn new(_window: &tauri::WebviewWindow) -> Result<Self, String> {
        #[cfg(target_os = "windows")]
        let mut overlay = None;
        #[cfg(not(target_os = "windows"))]
        let overlay = None;
        #[cfg(target_os = "android")]
        let context = {
            let descriptor = native_gpu::AndroidAhbDescriptor::rgba_sampled_color_output(1, 1);
            native_gpu::create_android_interop_gpu_context(descriptor)
                .await
                .map(|(context, _probe)| context)
                .map_err(|error| error.to_string())?
        };

        #[cfg(not(target_os = "android"))]
        let context = {
            #[cfg(target_os = "windows")]
            if std::env::var("RIMECUT_NATIVE_PREVIEW_SURFACE").as_deref() == Ok("1") {
                let instance = GpuContext::create_instance().await;
                overlay = Some(create_preview_overlay(_window, instance.clone()).await?);
                GpuContext::new_with_instance_and_surface(
                    instance,
                    overlay.as_ref().map(SurfaceOverlay::surface),
                )
                .await
                .map_err(|e| e.to_string())?
            } else {
                let preferred_luid =
                    super::webview_transport::query_webview_adapter_luid(_window).await;
                GpuContext::new_native_with_preferred_luid(preferred_luid)
                    .await
                    .map_err(|e| e.to_string())?
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = _window;
                GpuContext::new_native().await.map_err(|e| e.to_string())?
            }
        };

        let compositor = Compositor::new(&context);
        let effects = EffectPipeline::new(&context);
        let masks = MaskFeatherPipeline::new(&context);

        #[cfg(target_os = "windows")]
        let yuv_converter = YuvConverter::new(&context);
        #[cfg(target_os = "windows")]
        let video_device = match gpu::native_codec::WindowsOn12Device::new(&context) {
            Ok(device) => Some(device),
            Err(error) => {
                eprintln!("[gpu] native video device unavailable: {error}");
                None
            }
        };
        #[cfg(target_os = "windows")]
        let export_fence = match gpu::native_codec::WindowsExportFence::new(&context) {
            Ok(fence) => Some(fence),
            Err(error) => {
                eprintln!("[gpu] native export fence unavailable: {error}");
                None
            }
        };
        Ok(Self {
            context,
            compositor,
            effects,
            masks,
            readback_ring: None,
            overlay,
            #[cfg(target_os = "windows")]
            yuv_converter,
            #[cfg(target_os = "windows")]
            video_device,
            #[cfg(target_os = "windows")]
            planar_generations: HashMap::new(),
            #[cfg(target_os = "windows")]
            analysis_luma_owners: Default::default(),
            #[cfg(target_os = "windows")]
            planar_imports: HashMap::new(),
            #[cfg(target_os = "windows")]
            export_targets: Vec::with_capacity(3),
            #[cfg(target_os = "windows")]
            export_fence,
            #[cfg(target_os = "android")]
            android_export_targets: Vec::with_capacity(3),
            pending_export_submission: None,
        })
    }
}

#[cfg(target_os = "windows")]
async fn create_preview_overlay(
    window: &tauri::WebviewWindow,
    instance: gpu::wgpu::Instance,
) -> Result<SurfaceOverlay, String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?.0 as usize;
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            let result = unsafe { SurfaceOverlay::new(hwnd as *mut std::ffi::c_void, &instance) };
            let _ = send.send(result);
        })
        .map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())?
}
