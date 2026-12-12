use std::sync::Mutex;

use compositor::Compositor;
use effects::EffectPipeline;
use gpu::GpuContext;
use gpu::wgpu;
use masks::MaskFeatherPipeline;
use raw_window_handle::HasWindowHandle;
use super::overlay::SurfaceOverlay;
use super::texture_bridge::ReadbackRing;

pub struct RenderState(pub Mutex<Option<RenderRuntime>>);

pub struct RenderRuntime {
    pub context: GpuContext,
    pub compositor: Compositor,
    pub effects: EffectPipeline,
    pub masks: MaskFeatherPipeline,
    pub readback_ring: Option<ReadbackRing>,
    pub overlay: Option<SurfaceOverlay>,
}

impl RenderRuntime {
    pub async fn new(window: &tauri::WebviewWindow) -> Result<Self, String> {
        let raw_addr: usize = {
            let handle = window.window_handle().map_err(|e| format!("window handle: {e}"))?;

            #[cfg(target_os = "windows")]
            {
                match handle.as_raw() {
                    raw_window_handle::RawWindowHandle::Win32(h) => h.hwnd.get() as usize,
                    _ => return Err("Not a Win32 window".into()),
                }
            }

            #[cfg(target_os = "macos")]
            {
                match handle.as_raw() {
                    raw_window_handle::RawWindowHandle::AppKit(h) => h.ns_view.as_ptr() as usize,
                    _ => return Err("Not an AppKit window".into()),
                }
            }
        };

        let instance = GpuContext::create_instance().await;

        // Create overlay on the main thread so the child window belongs to
        // the main message loop; creating it on tokio would deadlock when
        // sync commands call SetWindowPos (cross-thread SendMessage).
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(SurfaceOverlay, wgpu::Instance), String>>(1);
        window
            .run_on_main_thread(move || {
                let result = unsafe {
                    SurfaceOverlay::new(raw_addr as *mut std::ffi::c_void, &instance)
                };
                let _ = tx.send(result.map(|overlay| (overlay, instance)));
            })
            .map_err(|e| format!("run_on_main_thread: {e}"))?;

        let (overlay, instance) = rx
            .recv()
            .map_err(|_| "overlay channel closed".to_string())?
            .map_err(|e| format!("overlay: {e}"))?;

        let context = GpuContext::new_with_instance_and_surface(instance, Some(overlay.surface()))
            .await
            .map_err(|e| e.to_string())?;

        let compositor = Compositor::new(&context);
        let effects = EffectPipeline::new(&context);
        let masks = MaskFeatherPipeline::new(&context);

        Ok(Self {
            context,
            compositor,
            effects,
            masks,
            readback_ring: None,
            overlay: Some(overlay),
        })
    }
}
