//! Bounded GPU presentation slots for the existing WebView canvas.
use super::state::RenderRuntime;
use compositor::FrameDescriptor;
use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    Arc, Condvar, Mutex, OnceLock,
};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Direct3D11on12::ID3D11On12Device2;
use windows::Win32::Graphics::Direct3D12::*;

use windows::core::Interface as D3dInterface;
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601,
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_RATIONAL, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::IDXGIKeyedMutex;
use windows_core::{IUnknown, IUnknown_Vtbl, Interface, GUID, HRESULT};

const HIGH_RES_POLL_INTERVAL_US: u64 = 500;

/// Resolution-aware TextureStream slot ring capacity: 6 slots at <= 1920px
/// (~10 MB/slot at 1920x960) and 5 slots at <= 2560px so heavy GPU compute
/// workloads like DISFLOW (~20-24 ms flush-to-present) never saturate the
/// presentation ring with backpressure retries while browser copies drain,
/// and 3 slots above 2560px (4K) to keep VRAM conservative on 4 GiB GPUs.
pub(super) fn preview_ring_capacity(width: u32, height: u32) -> usize {
    let max_dim = width.max(height);
    if max_dim > 2560 {
        3
    } else if max_dim > 1920 {
        5
    } else {
        6
    }
}

pub(super) fn perf_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        std::env::var("RIMECUT_NATIVE_PREVIEW_PERF")
            .is_ok_and(|value| value == "1" || value.eq_ignore_ascii_case("true"))
    })
}

#[derive(Default)]
struct PreviewPerfWindow {
    window_start: Option<Instant>,
    frames: u64,
    backpressure: u64,
    webview_wait_us: u64,
    gpu_lock_us: u64,
    drain_pub_us: u64,
    unwrap_render_us: u64,
    blt_flush_us: u64,
    flush_to_present_us: u64,
    flush_to_present_samples: u64,
}

impl PreviewPerfWindow {
    fn maybe_flush(&mut self, now: Instant) {
        let start = *self.window_start.get_or_insert(now);
        let elapsed = now.duration_since(start);
        if elapsed < Duration::from_secs(1) {
            return;
        }
        let secs = elapsed.as_secs_f64();
        let n = self.frames.max(1) as f64;
        let fp_n = self.flush_to_present_samples.max(1) as f64;
        eprintln!(
            "[native-preview-perf] fps={:.1} frames={} backpressure={} avg_ms(webview={:.2} lock={:.2} drain={:.2} render={:.2} blt={:.2} flush_to_present={:.2})",
            self.frames as f64 / secs,
            self.frames,
            self.backpressure,
            self.webview_wait_us as f64 / 1000.0 / n,
            self.gpu_lock_us as f64 / 1000.0 / n,
            self.drain_pub_us as f64 / 1000.0 / n,
            self.unwrap_render_us as f64 / 1000.0 / n,
            self.blt_flush_us as f64 / 1000.0 / n,
            if self.flush_to_present_samples > 0 {
                self.flush_to_present_us as f64 / 1000.0 / fp_n
            } else {
                0.0
            },
        );
        *self = Self {
            window_start: Some(now),
            ..Self::default()
        };
    }
}

fn preview_perf() -> &'static Mutex<PreviewPerfWindow> {
    static PERF: OnceLock<Mutex<PreviewPerfWindow>> = OnceLock::new();
    PERF.get_or_init(|| Mutex::new(PreviewPerfWindow::default()))
}

pub(super) fn record_command_timings(
    webview_wait_us: u64,
    gpu_lock_us: u64,
    drain_pub_us: u64,
    ready: bool,
    backpressure: bool,
) {
    if !perf_enabled() {
        return;
    }
    if let Ok(mut perf) = preview_perf().lock() {
        if backpressure {
            perf.backpressure += 1;
        }
        if ready {
            perf.frames += 1;
            perf.webview_wait_us += webview_wait_us;
            perf.gpu_lock_us += gpu_lock_us;
            perf.drain_pub_us += drain_pub_us;
        }
        perf.maybe_flush(Instant::now());
    }
}

fn record_present_stage_timings(unwrap_render_us: u64, blt_flush_us: u64) {
    if !perf_enabled() {
        return;
    }
    if let Ok(mut perf) = preview_perf().lock() {
        perf.unwrap_render_us += unwrap_render_us;
        perf.blt_flush_us += blt_flush_us;
    }
}

fn record_flush_to_present(elapsed_us: u64) {
    if !perf_enabled() {
        return;
    }
    if let Ok(mut perf) = preview_perf().lock() {
        perf.flush_to_present_us += elapsed_us;
        perf.flush_to_present_samples += 1;
    }
}

/// High-resolution waitable timer avoiding Windows' default 15.625 ms timer
/// tick when polling D3D11 completion queries.
struct HighResPollTimer {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

impl HighResPollTimer {
    fn new() -> Option<Self> {
        // SAFETY: passing null security attributes/name with
        // `CREATE_WAITABLE_TIMER_HIGH_RESOLUTION` creates an anonymous private
        // timer owned by this struct until `CloseHandle` in `Drop`.
        let handle = unsafe {
            windows_sys::Win32::System::Threading::CreateWaitableTimerExW(
                std::ptr::null(),
                std::ptr::null(),
                windows_sys::Win32::System::Threading::CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                windows_sys::Win32::System::Threading::TIMER_ALL_ACCESS,
            )
        };
        if handle.is_null() {
            None
        } else {
            Some(Self { handle })
        }
    }

    fn sleep_micros(&self, micros: u64) {
        let due_100ns = -((micros.max(1) as i64).saturating_mul(10));
        // SAFETY: `self.handle` is a valid non-null waitable timer owned by `self`.
        let armed = unsafe {
            windows_sys::Win32::System::Threading::SetWaitableTimer(
                self.handle,
                &due_100ns,
                0,
                None,
                std::ptr::null(),
                0,
            )
        };
        if armed != 0 {
            // SAFETY: `self.handle` stays live across the bounded wait.
            unsafe {
                windows_sys::Win32::System::Threading::WaitForSingleObject(self.handle, 50);
            }
        } else {
            std::thread::sleep(Duration::from_micros(micros));
        }
    }
}

impl Drop for HighResPollTimer {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: `self.handle` is exclusively owned by `self` and closed once.
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

// The method order comes from the official WebView2 1.0.4071-prerelease
// WebView2Experimental.h. These prefixes never call an unlisted method.
#[repr(C)]
struct Environment12Vtable {
    base: IUnknown_Vtbl,
    create_stream: unsafe extern "system" fn(
        *mut c_void,
        *const u16,
        *mut c_void,
        *mut *mut c_void,
    ) -> HRESULT,
    adapter_luid: unsafe extern "system" fn(*mut c_void, *mut u64) -> HRESULT,
}

#[repr(C)]
struct TextureStreamVtable {
    base: IUnknown_Vtbl,
    get_id: usize,
    add_origin: unsafe extern "system" fn(*mut c_void, *const u16, i32) -> HRESULT,
    remove_origin: usize,
    add_start: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> HRESULT,
    remove_start: unsafe extern "system" fn(*mut c_void, i64) -> HRESULT,
    add_stopped: usize,
    remove_stopped: usize,
    create_texture: unsafe extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> HRESULT,
    available_texture: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT,
    close_texture: usize,
    present_texture: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT,
    stop: unsafe extern "system" fn(*mut c_void) -> HRESULT,
}

#[repr(C)]
struct TextureVtable {
    base: IUnknown_Vtbl,
    get_handle: usize,
    get_resource: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT,
    get_timestamp: usize,
    set_timestamp: unsafe extern "system" fn(*mut c_void, u64) -> HRESULT,
}

const ENVIRONMENT12_IID: GUID = GUID::from_u128(0x96c27a45_f142_4873_80ad_9d0cd899b2b9);

struct CompletionPumpState {
    alive: bool,
    pending: u32,
}

/// Synchronizes pending-frame transitions and shutdown with the same mutex
/// used by the `Condvar`, preventing lost wakeups when the UI thread submits
/// work or shuts down between the polling thread's idle check and parking.
struct CompletionPumpSignal {
    state: Mutex<CompletionPumpState>,
    wake: Condvar,
}

impl CompletionPumpSignal {
    fn new() -> Self {
        Self {
            state: Mutex::new(CompletionPumpState {
                alive: true,
                pending: 0,
            }),
            wake: Condvar::new(),
        }
    }

    fn increment_pending(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending = state.pending.saturating_add(1);
        if state.pending == 1 {
            self.wake.notify_one();
        }
    }

    fn decrement_pending(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending = state.pending.saturating_sub(1);
    }

    fn has_pending(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).pending > 0
    }

    fn is_alive(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).alive
    }

    fn shutdown(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.alive = false;
        self.wake.notify_all();
    }

    fn wait_until_active(&self) -> bool {
        self.wait_until_active_with_hook(|| {})
    }

    fn wait_until_active_with_hook(&self, before_park_lock: impl FnOnce()) -> bool {
        if self.has_pending() {
            return self.is_alive();
        }
        before_park_lock();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.alive && state.pending == 0 {
            state = self.wake.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        state.alive
    }
}

struct PreviewStream {
    // Drop GPU-dependent children (keyed-mutex leases, event queries, video
    // processor views, per-slot unwrapped render targets, fence) before
    // releasing the WebView2 TextureStream and D3D11-on-12 wrapper.
    pending: std::collections::VecDeque<PendingPresentation>,
    completion_queries: Vec<(usize, ID3D11Query)>,
    processor: Option<StreamProcessor>,
    input_targets: Vec<(usize, u32, u32, ID3D11Texture2D, gpu::wgpu::Texture)>,
    render_fence: Option<(ID3D12Fence, u64)>,
    textures: Vec<IUnknown>,
    _start_handler: IUnknown,
    _stream: IUnknown,
    _device: ID3D11Device,
    _presentation_device: gpu::native_codec::WindowsOn12Device,
    stream_id: String,
    epoch: u64,
    start_event_token: Option<i64>,
    started: Arc<AtomicBool>,
    signal: Arc<CompletionPumpSignal>,
    closing: bool,
    stopped: bool,
}

struct PendingPresentation {
    texture: IUnknown,
    _resource: ID3D11Texture2D,
    write: SharedTextureWrite,
    query: ID3D11Query,
    submitted_at: Option<Instant>,
}

struct StreamProcessor {
    width: u32,
    height: u32,
    video: ID3D11VideoDevice,
    context: ID3D11VideoContext1,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    outputs: Vec<(usize, ID3D11VideoProcessorOutputView)>,
    inputs: Vec<(usize, ID3D11VideoProcessorInputView)>,
}

impl PreviewStream {
    fn stop_browser_delivery(&mut self) {
        let raw = Interface::as_raw(&self._stream);
        // SAFETY: called exclusively on the owning WebView UI thread while
        // `self._stream` retains a live `ICoreWebView2ExperimentalTextureStream`.
        unsafe {
            let vtable = &**(raw as *const *const TextureStreamVtable);
            if let Some(token) = self.start_event_token.take() {
                let _ = (vtable.remove_start)(raw, token);
            }
            if !self.stopped {
                self.stopped = true;
                let _ = (vtable.stop)(raw);
            }
        }
    }

    /// Wait for the latest signaled render fence. Returns `true` once the GPU
    /// has reached the target value (or no fence work is pending), and `false`
    /// if the bounded wait timed out with GPU work still potentially in flight.
    fn wait_for_render_fence(&self) -> bool {
        let Some((fence, target)) = &self.render_fence else {
            return true;
        };
        if *target == 0 {
            return true;
        }
        // SAFETY: `fence` is a live host D3D12 fence retained by `self`.
        // Waiting bounds GPU teardown before `input_target` and the dedicated
        // D3D11-on-12 presentation wrapper release their underlying resources.
        unsafe {
            let completed = fence.GetCompletedValue();
            if completed != u64::MAX && completed >= *target {
                return true;
            }
            let Ok(event) =
                windows::Win32::System::Threading::CreateEventW(None, false, false, None)
            else {
                return false;
            };
            let mut armed = false;
            let mut reached = false;
            if fence.SetEventOnCompletion(*target, event).is_ok() {
                armed = true;
                let status = windows::Win32::System::Threading::WaitForSingleObject(event, 2_000);
                if status == windows::Win32::Foundation::WAIT_OBJECT_0 {
                    reached = true;
                }
            }
            if !reached {
                let completed_after = fence.GetCompletedValue();
                if completed_after != u64::MAX && completed_after >= *target {
                    reached = true;
                }
            }
            if !armed || reached {
                let _ = windows::Win32::Foundation::CloseHandle(event);
            }
            // On timeout with GPU work still pending, intentionally quarantine
            // `event` so D3D12 cannot signal a recycled Win32 handle later.
            reached
        }
    }
}

impl Drop for PreviewStream {
    fn drop(&mut self) {
        self.signal.shutdown();
        self.stop_browser_delivery();
        if !self.wait_for_render_fence() {
            eprintln!(
                "[webview-transport] PreviewStream render fence timed out during drop; quarantining live GPU targets"
            );
            if let Some(processor) = self.processor.take() {
                std::mem::forget(processor);
            }
            if !self.input_targets.is_empty() {
                std::mem::forget(std::mem::take(&mut self.input_targets));
            }
            if let Some(render_fence) = self.render_fence.take() {
                std::mem::forget(render_fence);
            }
        }
    }
}

struct SharedTextureWrite(IDXGIKeyedMutex, bool);
impl SharedTextureWrite {
    fn acquire(resource: &ID3D11Texture2D) -> Result<Self, String> {
        let mutex: IDXGIKeyedMutex = resource
            .cast()
            .map_err(|error| format!("TextureStream shared mutex: {error}"))?;
        // SAFETY: the retained resource owns this mutex. Check S_OK explicitly:
        // WAIT_TIMEOUT is positive and HRESULT::ok alone would accept it.
        let status = unsafe {
            (D3dInterface::vtable(&mutex).AcquireSync)(D3dInterface::as_raw(&mutex), 0, 0)
        };
        if status.0 != 0 {
            return Err(format!(
                "TextureStream AcquireSync: 0x{:08X}",
                status.0 as u32
            ));
        }
        Ok(Self(mutex, true))
    }
    fn release(&mut self) -> Result<(), String> {
        if self.1 {
            // SAFETY: this guard owns the acquired mutex; release only after
            // the GPU conversion completion query or on an abort path.
            unsafe { self.0.ReleaseSync(0) }
                .map_err(|error| format!("TextureStream ReleaseSync: {error}"))?;
            self.1 = false;
        }
        Ok(())
    }
}
impl Drop for SharedTextureWrite {
    fn drop(&mut self) {
        if let Err(error) = self.release() {
            eprintln!("{error}");
        }
    }
}

/// RAII guard pairing `ID3D11On12Device2::UnwrapUnderlyingResource` with
/// `ReturnUnderlyingResource` across early error returns.
struct UnwrappedInputGuard<'a> {
    interop: &'a ID3D11On12Device2,
    input: &'a ID3D11Texture2D,
    returned: bool,
}

impl<'a> UnwrappedInputGuard<'a> {
    unsafe fn unwrap(
        interop: &'a ID3D11On12Device2,
        input: &'a ID3D11Texture2D,
        queue: &ID3D12CommandQueue,
    ) -> Result<(Self, ID3D12Resource), String> {
        // SAFETY: caller owns live COM references on the same D3D12 device.
        let resource: ID3D12Resource =
            unsafe { interop.UnwrapUnderlyingResource(input, queue) }.map_err(|e| e.to_string())?;
        Ok((
            Self {
                interop,
                input,
                returned: false,
            },
            resource,
        ))
    }

    fn return_idle(mut self) -> Result<(), String> {
        // SAFETY: no commands were submitted against the unwrapped resource.
        unsafe {
            self.interop
                .ReturnUnderlyingResource(self.input, 0, std::ptr::null(), std::ptr::null())
        }
        .map_err(|e| e.to_string())?;
        self.returned = true;
        Ok(())
    }

    fn return_with_fence(mut self, fence: &ID3D12Fence, value: u64) -> Result<(), String> {
        // SAFETY: caller signaled `fence` to `value` on the queue that used `input`.
        unsafe {
            self.interop.ReturnUnderlyingResource(
                self.input,
                1,
                &value,
                [Some(fence.clone())].as_ptr(),
            )
        }
        .map_err(|e| e.to_string())?;
        self.returned = true;
        Ok(())
    }
}

impl Drop for UnwrappedInputGuard<'_> {
    fn drop(&mut self) {
        if !self.returned {
            // SAFETY: unwind/error path before GPU submission; return without
            // leaving the texture permanently unwrapped inside D3D11-on-12.
            if let Err(error) = unsafe {
                self.interop.ReturnUnderlyingResource(
                    self.input,
                    0,
                    std::ptr::null(),
                    std::ptr::null(),
                )
            } {
                eprintln!("[gpu] preview ReturnUnderlyingResource cleanup failed: {error}");
            }
            self.returned = true;
        }
    }
}

#[repr(C)]
struct StartHandler {
    vtable: &'static StartVtable,
    references: AtomicU32,
    started: Arc<AtomicBool>,
}
#[repr(C)]
struct StartVtable {
    base: IUnknown_Vtbl,
    invoke: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void) -> HRESULT,
}
const START_IID: GUID = GUID::from_u128(0x62d09330_00a9_41bf_a9ae_55aaef8b3c44);
static START_VTABLE: StartVtable = StartVtable {
    base: IUnknown_Vtbl {
        QueryInterface: start_query,
        AddRef: start_add_ref,
        Release: start_release,
    },
    invoke: start_requested,
};
unsafe extern "system" fn start_query(
    this: *mut c_void,
    iid: *const GUID,
    out: *mut *mut c_void,
) -> HRESULT {
    if iid.is_null() || out.is_null() {
        return HRESULT(0x80004003_u32 as i32);
    }
    // SAFETY: COM calls with live handler and valid GUID/out pointers. The
    // only supported interfaces share this exact IUnknown-derived vtable.
    unsafe {
        *out = std::ptr::null_mut();
        if *iid == START_IID || *iid == IUnknown::IID {
            start_add_ref(this);
            *out = this;
            HRESULT(0)
        } else {
            HRESULT(0x80004002_u32 as i32)
        }
    }
}
unsafe extern "system" fn start_add_ref(this: *mut c_void) -> u32 {
    // SAFETY: the caller retains a live COM reference to this boxed handler.
    unsafe { &*this.cast::<StartHandler>() }
        .references
        .fetch_add(1, Ordering::Relaxed)
        + 1
}
unsafe extern "system" fn start_release(this: *mut c_void) -> u32 {
    // SAFETY: each caller releases exactly one prior owned COM reference.
    let remaining = unsafe { &*this.cast::<StartHandler>() }
        .references
        .fetch_sub(1, Ordering::AcqRel)
        - 1;
    if remaining == 0 {
        // SAFETY: final reference uniquely owns the original boxed allocation.
        drop(unsafe { Box::from_raw(this.cast::<StartHandler>()) });
    }
    remaining
}
unsafe extern "system" fn start_requested(
    this: *mut c_void,
    _stream: *mut c_void,
    _args: *mut c_void,
) -> HRESULT {
    // Acknowledge the JS consumer. GPU allocation happens in a separate UI
    // request after getTextureStream completes, never before StartRequested.
    // SAFETY: the stream retains this registered handler during invocation.
    unsafe { &*this.cast::<StartHandler>() }
        .started
        .store(true, Ordering::Release);
    HRESULT(0)
}

thread_local! {
    // UI-thread COM objects stay on the owning WebView thread. A repeated
    // experiment releases its previous resources before replacing them.
    static PREVIEW_STREAM: RefCell<Option<PreviewStream>> = const { RefCell::new(None) };
    static RETIRED_STREAMS: RefCell<Vec<PreviewStream>> = const { RefCell::new(Vec::new()) };
}
static NEXT_STREAM: AtomicU64 = AtomicU64::new(1);

/// Queries WebView2's `RenderAdapterLUID` via `ICoreWebView2ExperimentalEnvironment12`
/// before host `GpuContext` creation so hybrid iGPU+dGPU machines bind the single
/// host DX12 runtime to the exact adapter WebView2 renders on (zero-copy TextureStream).
pub(super) async fn query_webview_adapter_luid(window: &tauri::WebviewWindow) -> Option<u64> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    if window
        .with_webview(move |webview| {
            let luid = (|| -> Option<u64> {
                let environment: IUnknown = webview.environment().cast().ok()?;
                let mut raw = std::ptr::null_mut();
                // SAFETY: `environment` is the live WebView2 environment on its
                // owning UI thread; successful QI transfers one COM reference.
                unsafe {
                    (Interface::vtable(&environment).QueryInterface)(
                        Interface::as_raw(&environment),
                        &ENVIRONMENT12_IID,
                        &mut raw,
                    )
                }
                .ok()
                .ok()?;
                if raw.is_null() {
                    return None;
                }
                // SAFETY: successful QueryInterface returned one owned IUnknown.
                let env12 = unsafe { IUnknown::from_raw(raw) };
                let raw_env12 = Interface::as_raw(&env12);
                // SAFETY: `env12` was queried with `ENVIRONMENT12_IID` on this UI thread.
                let vtable = unsafe { &**(raw_env12 as *const *const Environment12Vtable) };
                let mut adapter_luid = 0u64;
                // SAFETY: `raw_env12` and `&mut adapter_luid` remain valid for the call.
                unsafe { (vtable.adapter_luid)(raw_env12, &mut adapter_luid) }
                    .ok()
                    .ok()?;
                (adapter_luid != 0).then_some(adapter_luid)
            })();
            let _ = sender.send(luid);
        })
        .is_err()
    {
        return None;
    }
    receiver.await.ok().flatten()
}

pub(super) fn initialize(
    environment: &IUnknown,
    origin: &str,
    context: &gpu::GpuContext,
    video_device: &gpu::native_codec::WindowsOn12Device,
    epoch: u64,
    window: tauri::WebviewWindow,
) -> Result<serde_json::Value, String> {
    PREVIEW_STREAM.with(|probe| {
        if let Some(old) = probe.borrow_mut().take() {
            retire_stream(old);
        }
    });
    let raw_environment = Interface::as_raw(environment);
    // SAFETY: the caller queried exactly ICoreWebView2ExperimentalEnvironment12
    // and retains that reference on this UI thread throughout this function.
    let vtable = unsafe { &**(raw_environment as *const *const Environment12Vtable) };
    let mut luid = 0;
    // SAFETY: the interface and writable u64 out-parameter remain live.
    unsafe { (vtable.adapter_luid)(raw_environment, &mut luid) }
        .ok()
        .map_err(|error| error.to_string())?;

    let host_luid = context.d3d12_adapter_luid();
    if host_luid != Some(luid) {
        return Err(format!(
            "host and WebView render adapters differ (host={}, webview=0x{luid:016X})",
            host_luid
                .map(|id| format!("0x{id:016X}"))
                .unwrap_or_else(|| "none".into()),
        ));
    }
    // SAFETY: wrap the existing host device/queue. The UI-thread probe retains
    // the D3D11 wrapper; no second independent GPU context is created.
    let _ = video_device;
    // Separate D3D11-on-12 wrapper with its own dedicated DIRECT queue on the
    // exact same host D3D12 device: presentation flushes, queries, keyed
    // mutexes, and Unwrap/ReturnUnderlyingResource never contend with wgpu's
    // graphics queue or the decoder wrapper.
    let presentation_device =
        gpu::native_codec::WindowsOn12Device::new_with_dedicated_queue(context)?;
    let device = presentation_device.device().clone();

    let stream_id = format!(
        "rimecut-gpu-preview-{}",
        NEXT_STREAM.fetch_add(1, Ordering::Relaxed)
    );
    let wide_id: Vec<u16> = stream_id.encode_utf16().chain(Some(0)).collect();
    let mut raw_stream = std::ptr::null_mut();
    // SAFETY: the borrowed D3D device and UTF-16 ID stay alive during the call.
    // Successful creation returns one owned IUnknown-derived stream reference.
    unsafe {
        (vtable.create_stream)(
            raw_environment,
            wide_id.as_ptr(),
            D3dInterface::as_raw(&device),
            &mut raw_stream,
        )
    }
    .ok()
    .map_err(|error| format!("CreateTextureStream: {error}"))?;
    if raw_stream.is_null() {
        return Err("TextureStream returned null".into());
    }
    // SAFETY: CreateTextureStream returned an owned interface on success.
    let stream = unsafe { IUnknown::from_raw(raw_stream) };
    // SAFETY: this pointer has the SDK's TextureStream interface prefix.
    let stream_vtable = unsafe { &**(raw_stream as *const *const TextureStreamVtable) };
    let wide_origin: Vec<u16> = origin.encode_utf16().chain(Some(0)).collect();
    // SAFETY: live stream reference and a terminated UTF-16 origin string.
    unsafe { (stream_vtable.add_origin)(raw_stream, wide_origin.as_ptr(), 1) }
        .ok()
        .map_err(|error| format!("TextureStream origin: {error}"))?;
    let started = Arc::new(AtomicBool::new(false));
    let handler = Box::new(StartHandler {
        vtable: &START_VTABLE,
        references: AtomicU32::new(1),
        started: started.clone(),
    });
    // SAFETY: the handler has the exact SDK COM event vtable and one owned
    // reference. The stream adds its own reference while registered.
    let handler = unsafe { IUnknown::from_raw(Box::into_raw(handler).cast()) };
    let mut event_token = 0;
    // SAFETY: live handler/stream references and valid registration-token output.
    unsafe { (stream_vtable.add_start)(raw_stream, Interface::as_raw(&handler), &mut event_token) }
        .ok()
        .map_err(|error| format!("TextureStream start handler: {error}"))?;
    let signal = Arc::new(CompletionPumpSignal::new());
    PREVIEW_STREAM.with(|probe| {
        *probe.borrow_mut() = Some(PreviewStream {
            textures: Vec::new(),
            _start_handler: handler,
            _stream: stream,
            _device: device,
            stream_id: stream_id.clone(),

            epoch,
            start_event_token: Some(event_token),
            started,
            processor: None,
            _presentation_device: presentation_device,
            input_targets: Vec::with_capacity(6),
            render_fence: None,
            pending: std::collections::VecDeque::with_capacity(6),
            completion_queries: Vec::with_capacity(6),
            signal: Arc::clone(&signal),
            closing: false,
            stopped: false,
        })
    });
    start_completion_pump(window, signal);
    Ok(serde_json::json!({ "streamId": stream_id, "epoch": epoch, "frameTransferred": false }))
}

fn start_completion_pump(window: tauri::WebviewWindow, signal: Arc<CompletionPumpSignal>) {
    let scheduled = Arc::new(AtomicBool::new(false));
    // One bounded high-resolution completion pump per stream, with COM access
    // exclusively on the owning UI thread. Parks on a mutex-synchronized Condvar
    // with zero CPU usage while idle, and wakes immediately on submission or
    // shutdown (polling at sub-millisecond cadence while GPU queries are active).
    let spawn_result = std::thread::Builder::new()
        .name("rimecut-preview-poll".into())
        .spawn(move || {
            let timer = HighResPollTimer::new();
            while signal.wait_until_active() {
                if let Some(ref timer) = timer {
                    timer.sleep_micros(HIGH_RES_POLL_INTERVAL_US);
                } else {
                    std::thread::sleep(Duration::from_millis(1));
                }
                if !signal.is_alive() {
                    break;
                }
                if !signal.has_pending() || scheduled.swap(true, Ordering::AcqRel) {
                    continue;
                }
                let scheduled = scheduled.clone();
                let active = Arc::clone(&signal);
                if window
                    .run_on_main_thread(move || {
                        if active.is_alive() {
                            if let Err(error) = poll_completions() {
                                eprintln!("[gpu] native preview completion failed: {error}");
                                active.shutdown();
                            }
                        }
                        scheduled.store(false, Ordering::Release);
                    })
                    .is_err()
                {
                    signal.shutdown();
                    break;
                }
            }
        });
    if let Err(error) = spawn_result {
        eprintln!("[gpu] failed to start preview completion pump thread: {error}");
    }
}

fn poll_completions() -> Result<(), String> {
    PREVIEW_STREAM.with(|current| {
        let mut current = current.borrow_mut();
        if let Some(stream) = current.as_mut() {
            poll_stream(stream)?;
        }
        Ok::<_, String>(())
    })?;
    RETIRED_STREAMS.with(|retired| {
        let mut retired = retired.borrow_mut();
        retired.retain_mut(|stream| match poll_stream(stream) {
            Ok(()) => !stream.pending.is_empty(),
            Err(error) => {
                eprintln!("[gpu] retired native preview completion failed: {error}");
                false
            }
        });
        Ok(())
    })
}

fn poll_stream(stream: &mut PreviewStream) -> Result<(), String> {
    // SAFETY: the UI-thread owner retains the immediate context, queries
    // and stream. A query only reports readiness; no pixel bytes are mapped.
    unsafe {
        let context = stream
            ._device
            .GetImmediateContext()
            .map_err(|e| e.to_string())?;
        loop {
            let Some(front) = stream.pending.front() else {
                break;
            };
            let mut completed = 0u32;
            context
                .GetData(
                    &front.query,
                    Some((&mut completed as *mut u32).cast()),
                    4,
                    D3D11_ASYNC_GETDATA_DONOTFLUSH.0 as u32,
                )
                .map_err(|e| e.to_string())?;
            if completed == 0 {
                break;
            }
            let mut ready = stream
                .pending
                .pop_front()
                .ok_or("missing completed preview slot")?;
            if let Some(submitted_at) = ready.submitted_at {
                record_flush_to_present(submitted_at.elapsed().as_micros() as u64);
            }
            ready.write.release()?;
            let raw = Interface::as_raw(&stream._stream);
            let vtable = &**(raw as *const *const TextureStreamVtable);
            if !stream.closing {
                (vtable.present_texture)(raw, Interface::as_raw(&ready.texture))
                    .ok()
                    .map_err(|e| e.to_string())?;
            }
            stream.signal.decrement_pending();
        }
    }
    Ok(())
}

fn retire_stream(mut stream: PreviewStream) {
    stream.closing = true;
    // Stop browser delivery and unregister StartRequested immediately on the
    // owning WebView thread, while retaining active GPU writes until queries complete.
    stream.stop_browser_delivery();
    if stream.pending.is_empty() {
        drop(stream);
    } else {
        RETIRED_STREAMS.with(|retired| retired.borrow_mut().push(stream));
    }
}

pub(super) fn close(stream_id: &str) {
    PREVIEW_STREAM.with(|current| {
        if current
            .borrow()
            .as_ref()
            .is_some_and(|stream| stream.stream_id == stream_id)
        {
            if let Some(stream) = current.borrow_mut().take() {
                retire_stream(stream);
            }
        }
    });
}

/// Fast UI-thread readiness check run BEFORE acquiring `state.gpu.lock()` and
/// BEFORE `drain_windows_publications`. Prevents first-frame lazy DX12 shader
/// compilation on the UI thread from starving WebView2's `StartRequested` COM
/// callback and tripping the presenter's start deadline.
pub(super) fn check_ready_before_render(
    epoch: u64,
    stream_id: &str,
) -> Result<Option<serde_json::Value>, String> {
    poll_completions()?;
    PREVIEW_STREAM.with(|current| {
        let current = current.borrow();
        let stream = current.as_ref().ok_or("native preview stream is closed")?;
        if stream.stream_id != stream_id || stream.epoch != epoch {
            return Err("native preview stream belongs to a retired GPU session".into());
        }
        if !stream.started.load(Ordering::Acquire) {
            return Ok(Some(
                serde_json::json!({ "ready": false, "starting": true }),
            ));
        }
        Ok(None)
    })
}

pub(super) fn present_frame(
    runtime: &mut RenderRuntime,
    epoch: u64,
    stream_id: &str,
    frame: &FrameDescriptor,
    sequence: u64,
) -> Result<serde_json::Value, String> {
    poll_completions()?;
    PREVIEW_STREAM.with(|current| {
        let mut current = current.borrow_mut();
        let stream = current.as_mut().ok_or("native preview stream is closed")?;
        if stream.stream_id != stream_id || stream.epoch != epoch { return Err("native preview stream belongs to a retired GPU session".into()); }
        if !stream.started.load(Ordering::Acquire) { return Ok(serde_json::json!({"ready": false, "starting": true})); }
        if frame.width == 0 || frame.height == 0 || sequence == 0 { return Err("invalid native preview frame".into()); }
        let width = frame.width.checked_add(1).ok_or("preview width overflow")? & !1;
        let height = frame.height.checked_add(1).ok_or("preview height overflow")? & !1;
        // SAFETY: this is confined to the owning WebView UI thread. Texture
        //Stream hands out only new/released slots; keyed mutexes order GPU
        // writes against browser sampling, with no CPU completion wait.
        unsafe {
            let raw_stream = Interface::as_raw(&stream._stream);
            let vtable = &**(raw_stream as *const *const TextureStreamVtable);
            let ring_capacity = preview_ring_capacity(width, height);
            let mut raw_texture = std::ptr::null_mut();
            let avail_status = (vtable.available_texture)(raw_stream, &mut raw_texture);
            let reused = avail_status.0 == 0 && !raw_texture.is_null();
            if !reused {
                raw_texture = std::ptr::null_mut();
                if stream.textures.len() >= ring_capacity { return Ok(serde_json::json!({"ready": false, "backpressure": true})); }
                let create_status = (vtable.create_texture)(raw_stream, width, height, &mut raw_texture);
                if create_status.0 != 0 {
                    return Err(format!("CreateTexture failed: 0x{:08X}", create_status.0 as u32));
                }
            }
            if raw_texture.is_null() { return Err("preview ring returned no texture".into()); }
            let texture = IUnknown::from_raw(raw_texture);
            let texture_vtable = &**(raw_texture as *const *const TextureVtable);
            let mut raw_resource = std::ptr::null_mut();
            let res_status = (texture_vtable.get_resource)(raw_texture, &mut raw_resource);
            if res_status.0 != 0 {
                return Err(format!("GetResource failed: 0x{:08X}", res_status.0 as u32));
            }
            if raw_resource.is_null() { return Err("preview slot returned no resource".into()); }
            let output: ID3D11Texture2D = windows::core::IUnknown::from_raw(raw_resource).cast().map_err(|e| e.to_string())?;
            // GetAvailableTexture can still expose an allocated slot until
            // PresentTexture is called. Our GPU writer reserves it earlier;
            // never acquire its keyed mutex twice on the same native device.
            if stream.pending.iter().any(|pending| pending._resource.as_raw() == output.as_raw()) {
                return Ok(serde_json::json!({"ready": false, "backpressure": true}));
            }
            let mut desc = D3D11_TEXTURE2D_DESC::default(); output.GetDesc(&mut desc);
            if desc.Width != width || desc.Height != height { return Err("native preview stream dimensions changed; reopen the stream".into()); }
            if stream.processor.as_ref().is_none_or(|processor| processor.width != width || processor.height != height) {
                stream.processor = Some(StreamProcessor::new(&stream._device, width, height)?);
            }
            let write = SharedTextureWrite::acquire(&output)?;
            let interop: ID3D11On12Device2 = stream._device.cast().map_err(|e| e.to_string())?;
            let hal = runtime
                .context
                .device()
                .as_hal::<gpu::wgpu::hal::dx12::Api>()
                .ok_or("host is not DX12")?;
            hal.raw_device().GetDeviceRemovedReason().map_err(|e| {
                format!("native preview device unavailable before render: {e}")
            })?;
            let output_key = output.as_raw() as usize;
            if stream
                .input_targets
                .first()
                .is_some_and(|(_, w, h, _, _)| *w != width || *h != height)
            {
                stream.input_targets.clear();
            }
            let target_index = if let Some(idx) = stream
                .input_targets
                .iter()
                .position(|(key, w, h, _, _)| *key == output_key && *w == width && *h == height)
            {
                idx
            } else {
                let mut input = None;
                stream
                    ._device
                    .CreateTexture2D(
                        &D3D11_TEXTURE2D_DESC {
                            Width: width,
                            Height: height,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            SampleDesc: DXGI_SAMPLE_DESC {
                                Count: 1,
                                Quality: 0,
                            },
                            Usage: D3D11_USAGE_DEFAULT,
                            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0)
                                as u32,
                            ..Default::default()
                        },
                        None,
                        Some(&mut input),
                    )
                    .map_err(|e| format!("preview render target: {e}"))?;
                let input: ID3D11Texture2D = input.ok_or("preview render target missing")?;
                let (unwrap_guard, raw) =
                    UnwrappedInputGuard::unwrap(&interop, &input, hal.raw_queue())?;
                let size = gpu::wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                };
                let raw = gpu::wgpu::hal::dx12::Device::texture_from_raw(
                    raw,
                    gpu::wgpu::TextureFormat::Bgra8Unorm,
                    gpu::wgpu::TextureDimension::D2,
                    size,
                    1,
                    1,
                );
                let target = runtime
                    .context
                    .device()
                    .create_texture_from_hal::<gpu::wgpu::hal::dx12::Api>(
                        raw,
                        &gpu::wgpu::TextureDescriptor {
                            label: Some("native-preview-direct-output"),
                            size,
                            mip_level_count: 1,
                            sample_count: 1,
                            dimension: gpu::wgpu::TextureDimension::D2,
                            format: gpu::wgpu::TextureFormat::Bgra8Unorm,
                            usage: gpu::wgpu::TextureUsages::RENDER_ATTACHMENT
                                | gpu::wgpu::TextureUsages::TEXTURE_BINDING,
                            view_formats: &[],
                        },
                    );
                unwrap_guard.return_idle()?;
                stream
                    .input_targets
                    .push((output_key, width, height, input, target));
                stream.input_targets.len() - 1
            };
            if stream.render_fence.is_none() {
                stream.render_fence = Some((
                    hal.raw_device()
                        .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                        .map_err(|e| e.to_string())?,
                    0,
                ));
            }
            let fence = stream
                .render_fence
                .as_ref()
                .map(|(fence, _)| fence.clone())
                .ok_or("preview render fence missing")?;
            let (_, _, _, input, scene) = &stream.input_targets[target_index];
            let t_render = perf_enabled().then(Instant::now);
            let (unwrap_guard, _raw) =
                UnwrappedInputGuard::unwrap(&interop, input, hal.raw_queue())?;
            hal.raw_device().GetDeviceRemovedReason().map_err(|e| {
                format!("native preview device unavailable after checkout: {e}")
            })?;
            let commands = runtime
                .compositor
                .encode_frame_into_present_texture(&runtime.context, frame, scene)
                .map_err(|e| e.to_string())?;
            runtime.context.queue().submit([commands]);
            hal.raw_queue()
                .Signal(&fence, sequence)
                .map_err(|e| e.to_string())?;
            if let Some((_, tracked_value)) = stream.render_fence.as_mut() {
                *tracked_value = sequence;
            }
            unwrap_guard.return_with_fence(&fence, sequence)?;
            let t_blt = perf_enabled().then(Instant::now);
            let converted = stream
                .processor
                .as_mut()
                .ok_or("preview converter missing")?
                .convert(input, &output, sequence as u32);
            converted?;
            (texture_vtable.set_timestamp)(raw_texture, sequence.saturating_mul(16_667)).ok().map_err(|e| e.to_string())?;
            let key=output_key;
            let query=if let Some((_,query))=stream.completion_queries.iter().find(|(id,_)|*id==key){query.clone()}else{
                let mut query=None;stream._device.CreateQuery(&D3D11_QUERY_DESC{Query:D3D11_QUERY_EVENT,MiscFlags:0},Some(&mut query)).map_err(|e|e.to_string())?;
                let query=query.ok_or("preview completion query missing")?;stream.completion_queries.push((key,query.clone()));query
            };
            let context=stream._device.GetImmediateContext().map_err(|e|e.to_string())?;
            context.End(&query);context.Flush();
            let flushed_at = perf_enabled().then(Instant::now);
            if let (Some(t_render), Some(t_blt), Some(flushed_at)) = (t_render, t_blt, flushed_at) {
                record_present_stage_timings(
                    t_blt.duration_since(t_render).as_micros() as u64,
                    flushed_at.duration_since(t_blt).as_micros() as u64,
                );
            }
            stream.pending.push_back(PendingPresentation{texture:texture.clone(),_resource:output,write,query,submitted_at:flushed_at});
            stream.signal.increment_pending();
            if !reused { stream.textures.push(texture); }
            Ok(serde_json::json!({"ready": true, "streamId": stream_id, "sequence": sequence, "epoch": epoch, "width": width, "height": height, "timelineTimeSeconds": frame.time, "ringCapacity": ring_capacity, "allocatedSlots": stream.textures.len()}))
        }
    })
}

impl StreamProcessor {
    unsafe fn new(device: &ID3D11Device, width: u32, height: u32) -> Result<Self, String> {
        // SAFETY: all COM objects below belong to the retained host video
        // device; this pipeline is created once per output size.
        unsafe {
            let video: ID3D11VideoDevice = device.cast().map_err(|e| e.to_string())?;
            let context: ID3D11VideoContext1 = device
                .GetImmediateContext()
                .map_err(|e| e.to_string())?
                .cast()
                .map_err(|e| e.to_string())?;
            let enumerator = video
                .CreateVideoProcessorEnumerator(&D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputFrameRate: DXGI_RATIONAL {
                        Numerator: 60,
                        Denominator: 1,
                    },
                    InputWidth: width,
                    InputHeight: height,
                    OutputFrameRate: DXGI_RATIONAL {
                        Numerator: 60,
                        Denominator: 1,
                    },
                    OutputWidth: width,
                    OutputHeight: height,
                    Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
                })
                .map_err(|e| format!("create preview video enumerator: {e}"))?;
            let processor = video
                .CreateVideoProcessor(&enumerator, 0)
                .map_err(|e| format!("create preview video processor: {e}"))?;
            context.VideoProcessorSetStreamFrameFormat(
                &processor,
                0,
                D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            );
            context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
            let target_rect = RECT {
                left: 0,
                top: 0,
                right: width as i32,
                bottom: height as i32,
            };
            // The existing final compositor pass draws the original viewport
            // into this even allocation. Convert equal extents: video drivers
            // may silently truncate odd rectangles to the chroma grid.
            context.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&target_rect));
            context.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&target_rect));
            context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&target_rect));
            context.VideoProcessorSetStreamColorSpace1(
                &processor,
                0,
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            );
            context.VideoProcessorSetOutputColorSpace1(
                &processor,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601,
            );
            Ok(Self {
                width,
                height,
                video,
                context,
                enumerator,
                processor,
                outputs: Vec::with_capacity(6),
                inputs: Vec::with_capacity(6),
            })
        }
    }
    unsafe fn convert(
        &mut self,
        input: &ID3D11Texture2D,
        output: &ID3D11Texture2D,
        sequence: u32,
    ) -> Result<(), String> {
        // SAFETY: input wrapper is acquired in COMMON and output slot owns
        // its keyed mutex. GPU lifetime is retained by submitted D3D commands.
        unsafe {
            let input_id = input.as_raw() as usize;
            let view = if let Some((_, view)) = self.inputs.iter().find(|(key, _)| *key == input_id)
            {
                view.clone()
            } else {
                let mut view = None;
                self.video.CreateVideoProcessorInputView(input,&self.enumerator,&D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                FourCC:0,ViewDimension:D3D11_VPIV_DIMENSION_TEXTURE2D,
                Anonymous:D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {Texture2D:D3D11_TEX2D_VPIV {MipSlice:0,ArraySlice:0}},
            },Some(&mut view)).map_err(|e| { let mut desc=D3D11_TEXTURE2D_DESC::default();input.GetDesc(&mut desc);format!("create preview input view {}x{} format={} bind={} layers={} misc={}: {e}",desc.Width,desc.Height,desc.Format.0,desc.BindFlags,desc.ArraySize,desc.MiscFlags) })?;
                let view = view.ok_or("preview input view missing")?;
                self.inputs.push((input_id, view.clone()));
                view
            };
            let id = output.as_raw() as usize;
            let target = if let Some((_, view)) = self.outputs.iter().find(|(key, _)| *key == id) {
                view.clone()
            } else {
                let mut view = None;
                self.video
                    .CreateVideoProcessorOutputView(
                        output,
                        &self.enumerator,
                        &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                            Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                                Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                            },
                        },
                        Some(&mut view),
                    )
                    .map_err(|e| format!("create preview output view: {e}"))?;
                let view = view.ok_or("preview output view missing")?;
                self.outputs.push((id, view.clone()));
                view
            };
            let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                InputFrameOrField: sequence,
                pInputSurface: std::mem::ManuallyDrop::new(Some(view)),
                ..Default::default()
            };
            let result = self.context.VideoProcessorBlt(
                &self.processor,
                &target,
                sequence,
                std::slice::from_ref(&stream),
            );
            std::mem::ManuallyDrop::drop(&mut stream.pInputSurface);
            result.map_err(|e| {
                format!(
                    "native preview color conversion {}x{} -> {}x{}: {e}",
                    self.width, self.height, self.width, self.height,
                )
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_NV12;

    fn assert_preview_conversion_dimensions(
        device: &ID3D11Device,
        width: u32,
        height: u32,
    ) -> Result<(), String> {
        let (out_width, out_height) = ((width + 1) & !1, (height + 1) & !1);
        let mut pixels = vec![0u8; (out_width * out_height * 4) as usize];
        for y in 0..out_height {
            for x in 0..out_width {
                let color = if x >= width || y >= height {
                    [0, 0, 0, 0]
                } else if y == height - 1 {
                    [0, 255, 0, 255]
                } else if x == width - 1 {
                    [255, 0, 0, 255]
                } else {
                    [0, 0, 255, 255]
                };
                let offset = ((y * out_width + x) * 4) as usize;
                pixels[offset..offset + 4].copy_from_slice(&color);
            }
        }
        // SAFETY: all textures, views and queries use this retained same-device
        // wrapper. The test waits for submitted writes before releasing them.
        unsafe {
            let mut input = None;
            device
                .CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: out_width,
                        Height: out_height,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        Usage: D3D11_USAGE_DEFAULT,
                        BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0)
                            as u32,
                        ..Default::default()
                    },
                    Some(&D3D11_SUBRESOURCE_DATA {
                        pSysMem: pixels.as_ptr().cast(),
                        SysMemPitch: out_width * 4,
                        SysMemSlicePitch: out_width * out_height * 4,
                    }),
                    Some(&mut input),
                )
                .map_err(|e| e.to_string())?;
            let input = input.ok_or("test input missing")?;
            let immediate = device.GetImmediateContext().map_err(|e| e.to_string())?;
            let mut output = None;
            device
                .CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: out_width,
                        Height: out_height,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_NV12,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        Usage: D3D11_USAGE_DEFAULT,
                        BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                        ..Default::default()
                    },
                    None,
                    Some(&mut output),
                )
                .map_err(|e| e.to_string())?;
            let output = output.ok_or("test output missing")?;
            let mut processor = StreamProcessor::new(device, out_width, out_height)?;
            processor.convert(&input, &output, 1).map_err(|e| {
                format!("canvas {width}x{height}, transport {out_width}x{out_height}: {e}")
            })?;
            // Diagnostic readback belongs only to this hardware test. The
            // production path neither stages pixels nor returns them by IPC.
            let mut staging_desc = D3D11_TEXTURE2D_DESC::default();
            output.GetDesc(&mut staging_desc);
            staging_desc.Usage = D3D11_USAGE_STAGING;
            staging_desc.BindFlags = 0;
            staging_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            let mut staging = None;
            device
                .CreateTexture2D(&staging_desc, None, Some(&mut staging))
                .map_err(|e| e.to_string())?;
            let staging = staging.ok_or("test staging missing")?;
            immediate.CopyResource(&staging, &output);
            let mut query = None;
            device
                .CreateQuery(
                    &D3D11_QUERY_DESC {
                        Query: D3D11_QUERY_EVENT,
                        MiscFlags: 0,
                    },
                    Some(&mut query),
                )
                .map_err(|e| e.to_string())?;
            let query = query.ok_or("test query missing")?;
            immediate.End(&query);
            immediate.Flush();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let mut done = 0u32;
                immediate
                    .GetData(&query, Some((&mut done as *mut u32).cast()), 4, 0)
                    .map_err(|e| e.to_string())?;
                if done != 0 {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    return Err("test conversion GPU completion timed out".into());
                }
                std::thread::yield_now();
            }
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            immediate
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| e.to_string())?;
            // SAFETY: the completed, mapped NV12 allocation has out_height
            // luma rows. These three points stay inside the original canvas.
            let luma = |x: u32, y: u32| {
                *mapped
                    .pData
                    .cast::<u8>()
                    .add((y * mapped.RowPitch + x) as usize)
            };
            let observed = [
                luma(width / 2, height / 2),
                luma(width - 1, height / 2),
                luma(width / 2, height - 1),
            ];
            immediate.Unmap(&staging, 0);
            for (actual, expected) in observed.into_iter().zip([82u8, 41, 145]) {
                assert!(
                    actual.abs_diff(expected) <= 3,
                    "{width}x{height}: luma {observed:?}, expected red/blue-right-edge/green-bottom-edge; padding must not stretch or clip the canvas"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn preview_conversion_accepts_odd_canvas_dimensions() -> Result<(), String> {
        let context = pollster::block_on(async {
            let instance = gpu::GpuContext::create_instance().await;
            gpu::GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;
        let on12 = gpu::native_codec::WindowsOn12Device::new(&context)?;
        let device = on12.device();
        for (width, height) in [(640u32, 480u32), (537, 403), (640, 403), (537, 480)] {
            assert_preview_conversion_dimensions(device, width, height)?;
        }
        Ok(())
    }

    #[test]
    fn preview_conversion_accepts_hd_and_4k_canvas_dimensions() -> Result<(), String> {
        let context = pollster::block_on(async {
            let instance = gpu::GpuContext::create_instance().await;
            gpu::GpuContext::new_with_instance_and_surface(instance, None).await
        })
        .map_err(|e| e.to_string())?;
        let on12 = gpu::native_codec::WindowsOn12Device::new(&context)?;
        let device = on12.device();
        for (width, height) in [(1920u32, 1080u32), (3840, 2160), (4096, 2048)] {
            assert_preview_conversion_dimensions(device, width, height)?;
        }
        Ok(())
    }

    #[test]
    fn preferred_luid_context_matches_requested_hardware_adapter() -> Result<(), String> {
        let default_context =
            pollster::block_on(gpu::GpuContext::new_native()).map_err(|e| e.to_string())?;
        let luid = default_context
            .d3d12_adapter_luid()
            .ok_or("DX12 adapter LUID unavailable")?;
        let matched =
            pollster::block_on(gpu::GpuContext::new_native_with_preferred_luid(Some(luid)))
                .map_err(|e| e.to_string())?;
        assert_eq!(matched.d3d12_adapter_luid(), Some(luid));
        assert!(
            check_ready_before_render(1, "missing-stream").is_err(),
            "check_ready_before_render must reject when no stream is open"
        );
        Ok(())
    }

    #[test]
    fn dedicated_queue_stream_processor_recovers_after_early_unwrap_drop() -> Result<(), String> {
        let context =
            pollster::block_on(gpu::GpuContext::new_native()).map_err(|e| e.to_string())?;
        let on12 = gpu::native_codec::WindowsOn12Device::new_with_dedicated_queue(&context)?;
        let device = on12.device();
        let interop: ID3D11On12Device2 = device.cast().map_err(|e| e.to_string())?;
        // SAFETY: all COM resources belong to this test-owned host context and
        // dedicated presentation queue, and completion is awaited before drop.
        unsafe {
            let hal = context
                .device()
                .as_hal::<gpu::wgpu::hal::dx12::Api>()
                .ok_or("DX12 host required")?;
            let mut input = None;
            device
                .CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: 64,
                        Height: 64,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        Usage: D3D11_USAGE_DEFAULT,
                        BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0)
                            as u32,
                        ..Default::default()
                    },
                    None,
                    Some(&mut input),
                )
                .map_err(|e| e.to_string())?;
            let input = input.ok_or("input missing")?;
            let mut output = None;
            device
                .CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: 64,
                        Height: 64,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_NV12,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        Usage: D3D11_USAGE_DEFAULT,
                        BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                        ..Default::default()
                    },
                    None,
                    Some(&mut output),
                )
                .map_err(|e| e.to_string())?;
            let output = output.ok_or("output missing")?;

            // Simulate an error between UnwrapUnderlyingResource and submission:
            // dropping the guard must return the resource so the next frame succeeds.
            {
                let (_guard, _raw) =
                    UnwrappedInputGuard::unwrap(&interop, &input, hal.raw_queue())?;
            }

            let (guard, _raw) = UnwrappedInputGuard::unwrap(&interop, &input, hal.raw_queue())?;
            let fence: ID3D12Fence = hal
                .raw_device()
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .map_err(|e| e.to_string())?;
            hal.raw_queue()
                .Signal(&fence, 1)
                .map_err(|e| e.to_string())?;
            guard.return_with_fence(&fence, 1)?;

            let mut processor = StreamProcessor::new(device, 64, 64)?;
            processor.convert(&input, &output, 1)?;
            let immediate = device.GetImmediateContext().map_err(|e| e.to_string())?;
            let mut query = None;
            device
                .CreateQuery(
                    &D3D11_QUERY_DESC {
                        Query: D3D11_QUERY_EVENT,
                        MiscFlags: 0,
                    },
                    Some(&mut query),
                )
                .map_err(|e| e.to_string())?;
            let query = query.ok_or("query missing")?;
            immediate.End(&query);
            immediate.Flush();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let mut done = 0u32;
                immediate
                    .GetData(&query, Some((&mut done as *mut u32).cast()), 4, 0)
                    .map_err(|e| e.to_string())?;
                if done != 0 {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    return Err("dedicated-queue StreamProcessor conversion timed out".into());
                }
                std::thread::yield_now();
            }
        }
        Ok(())
    }

    #[test]
    fn preview_stream_teardown_unregisters_start_stops_once_and_waits_for_render_fence(
    ) -> Result<(), String> {
        #[repr(C)]
        struct FakeTextureStream {
            vtable: &'static TextureStreamVtable,
            references: AtomicU32,
            removed_tokens: std::sync::Mutex<Vec<i64>>,
            stop_calls: AtomicU32,
        }
        unsafe extern "system" fn fake_query(
            this: *mut c_void,
            iid: *const GUID,
            out: *mut *mut c_void,
        ) -> HRESULT {
            if iid.is_null() || out.is_null() {
                return HRESULT(0x80004003_u32 as i32);
            }
            // SAFETY: test-owned COM stub on valid pointers.
            unsafe {
                if *iid == IUnknown::IID {
                    fake_add_ref(this);
                    *out = this;
                    HRESULT(0)
                } else {
                    *out = std::ptr::null_mut();
                    HRESULT(0x80004002_u32 as i32)
                }
            }
        }
        unsafe extern "system" fn fake_add_ref(this: *mut c_void) -> u32 {
            // SAFETY: live FakeTextureStream allocation.
            unsafe { &*this.cast::<FakeTextureStream>() }
                .references
                .fetch_add(1, Ordering::Relaxed)
                + 1
        }
        unsafe extern "system" fn fake_release(this: *mut c_void) -> u32 {
            // SAFETY: balanced COM reference count for boxed FakeTextureStream.
            let remaining = unsafe { &*this.cast::<FakeTextureStream>() }
                .references
                .fetch_sub(1, Ordering::AcqRel)
                - 1;
            if remaining == 0 {
                // SAFETY: last COM reference drops the boxed stub.
                drop(unsafe { Box::from_raw(this.cast::<FakeTextureStream>()) });
            }
            remaining
        }
        unsafe extern "system" fn fake_add_origin(
            _this: *mut c_void,
            _origin: *const u16,
            _allow: i32,
        ) -> HRESULT {
            HRESULT(0)
        }
        unsafe extern "system" fn fake_add_start(
            _this: *mut c_void,
            _handler: *mut c_void,
            token: *mut i64,
        ) -> HRESULT {
            // SAFETY: caller provides a valid output pointer.
            unsafe { *token = 42 };
            HRESULT(0)
        }
        unsafe extern "system" fn fake_remove_start(this: *mut c_void, token: i64) -> HRESULT {
            // SAFETY: live FakeTextureStream allocation.
            if let Ok(mut guard) = unsafe { &*this.cast::<FakeTextureStream>() }
                .removed_tokens
                .lock()
            {
                guard.push(token);
            }
            HRESULT(0)
        }
        unsafe extern "system" fn fake_create_texture(
            _this: *mut c_void,
            _w: u32,
            _h: u32,
            _out: *mut *mut c_void,
        ) -> HRESULT {
            HRESULT(0x80004001_u32 as i32)
        }
        unsafe extern "system" fn fake_available_texture(
            _this: *mut c_void,
            _out: *mut *mut c_void,
        ) -> HRESULT {
            HRESULT(0x80004001_u32 as i32)
        }
        unsafe extern "system" fn fake_present_texture(
            _this: *mut c_void,
            _tex: *mut c_void,
        ) -> HRESULT {
            HRESULT(0)
        }
        unsafe extern "system" fn fake_stop(this: *mut c_void) -> HRESULT {
            // SAFETY: live FakeTextureStream allocation.
            unsafe { &*this.cast::<FakeTextureStream>() }
                .stop_calls
                .fetch_add(1, Ordering::AcqRel);
            HRESULT(0)
        }
        static FAKE_STREAM_VTABLE: TextureStreamVtable = TextureStreamVtable {
            base: IUnknown_Vtbl {
                QueryInterface: fake_query,
                AddRef: fake_add_ref,
                Release: fake_release,
            },
            get_id: 0,
            add_origin: fake_add_origin,
            remove_origin: 0,
            add_start: fake_add_start,
            remove_start: fake_remove_start,
            add_stopped: 0,
            remove_stopped: 0,
            create_texture: fake_create_texture,
            available_texture: fake_available_texture,
            close_texture: 0,
            present_texture: fake_present_texture,
            stop: fake_stop,
        };

        let context =
            pollster::block_on(gpu::GpuContext::new_native()).map_err(|e| e.to_string())?;
        let presentation_device =
            gpu::native_codec::WindowsOn12Device::new_with_dedicated_queue(&context)?;
        let device = presentation_device.device().clone();
        // SAFETY: host context is a live DX12 device; COM stubs maintain exact refcounts.
        unsafe {
            let hal = context
                .device()
                .as_hal::<gpu::wgpu::hal::dx12::Api>()
                .ok_or("DX12 host required")?;
            let fence: ID3D12Fence = hal
                .raw_device()
                .CreateFence(0, D3D12_FENCE_FLAG_NONE)
                .map_err(|e| e.to_string())?;
            let fence_for_signal = fence.clone();
            let signal_thread = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(40));
                let _ = fence_for_signal.Signal(7);
            });

            let raw_fake = Box::into_raw(Box::new(FakeTextureStream {
                vtable: &FAKE_STREAM_VTABLE,
                references: AtomicU32::new(2),
                removed_tokens: std::sync::Mutex::new(Vec::new()),
                stop_calls: AtomicU32::new(0),
            }));
            let stream_unknown = IUnknown::from_raw(raw_fake.cast());
            let observer_unknown = IUnknown::from_raw(raw_fake.cast());
            let started = Arc::new(AtomicBool::new(false));
            let handler = IUnknown::from_raw(
                Box::into_raw(Box::new(StartHandler {
                    vtable: &START_VTABLE,
                    references: AtomicU32::new(1),
                    started: started.clone(),
                }))
                .cast(),
            );
            let signal = Arc::new(CompletionPumpSignal::new());
            let stream = PreviewStream {
                pending: std::collections::VecDeque::new(),
                completion_queries: Vec::new(),
                processor: None,
                input_targets: Vec::new(),
                render_fence: Some((fence.clone(), 7)),
                textures: Vec::new(),
                _start_handler: handler,
                _stream: stream_unknown,
                _device: device,
                _presentation_device: presentation_device,
                stream_id: "test-preview-stream".into(),
                epoch: 1,
                start_event_token: Some(77),
                started,
                signal: Arc::clone(&signal),
                closing: false,
                stopped: false,
            };

            retire_stream(stream);
            signal_thread
                .join()
                .map_err(|_| "fence signal thread panicked".to_string())?;

            let fake_ref = &*(Interface::as_raw(&observer_unknown).cast::<FakeTextureStream>());
            assert!(!signal.is_alive());
            assert_eq!(
                fake_ref.stop_calls.load(Ordering::Acquire),
                1,
                "Stop() must execute once across retire_stream and Drop"
            );
            assert_eq!(
                *fake_ref
                    .removed_tokens
                    .lock()
                    .map_err(|_| "mutex poisoned".to_string())?,
                vec![77],
                "remove_start must unregister StartRequested token once"
            );
            assert!(
                fence.GetCompletedValue() >= 7,
                "Drop must await in-flight render_fence completion before releasing resources"
            );
            drop(observer_unknown);
        }
        Ok(())
    }

    #[test]
    fn preview_ring_capacity_adapts_for_vram_above_2560px() {
        assert_eq!(preview_ring_capacity(1920, 960), 6);
        assert_eq!(preview_ring_capacity(1920, 1080), 6);
        assert_eq!(preview_ring_capacity(2560, 1440), 5);
        assert_eq!(preview_ring_capacity(3840, 2160), 3);
        assert_eq!(preview_ring_capacity(4096, 2048), 3);
    }

    #[test]
    fn high_res_poll_timer_sleeps_without_panicking() {
        if let Some(timer) = HighResPollTimer::new() {
            timer.sleep_micros(500);
        }
    }

    #[test]
    fn completion_pump_signal_does_not_lose_wakeup_between_idle_check_and_park() {
        let signal = Arc::new(CompletionPumpSignal::new());
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (submitted_tx, submitted_rx) = std::sync::mpsc::channel();

        // Inject a pending-frame submission between the waiter's idle check and
        // acquiring the Condvar mutex; because `increment_pending` updates state
        // under the same mutex, the waiter must observe `pending == 1` and return
        // immediately without parking or losing the wakeup.
        let waiter_signal = Arc::clone(&signal);
        let race_worker = std::thread::spawn(move || {
            waiter_signal.wait_until_active_with_hook(|| {
                let _ = entered_tx.send(());
                let _ = submitted_rx.recv();
            })
        });

        assert!(
            entered_rx.recv_timeout(Duration::from_secs(2)).is_ok(),
            "waiter did not reach pre-park hook"
        );
        let submitted_at = Instant::now();
        signal.increment_pending();
        let _ = submitted_tx.send(());

        let active = race_worker.join().expect("race worker panicked");
        assert!(active, "waiter should wake as active after submission");
        assert!(
            submitted_at.elapsed() < Duration::from_millis(50),
            "wakeup was lost or delayed past 50ms: {:?}",
            submitted_at.elapsed()
        );

        // Drain back to idle, let a waiter park inside `Condvar::wait`, then
        // verify both `increment_pending` and `shutdown` wake it promptly.
        signal.decrement_pending();
        let park_signal = Arc::clone(&signal);
        let wake_worker = std::thread::spawn(move || park_signal.wait_until_active());
        std::thread::sleep(Duration::from_millis(5));
        let wake_at = Instant::now();
        signal.increment_pending();
        assert!(
            wake_worker.join().expect("wake worker panicked"),
            "parked waiter should wake on increment_pending"
        );
        assert!(
            wake_at.elapsed() < Duration::from_millis(50),
            "parked waiter wakeup was delayed: {:?}",
            wake_at.elapsed()
        );

        signal.decrement_pending();
        let shutdown_signal = Arc::clone(&signal);
        let shutdown_worker = std::thread::spawn(move || shutdown_signal.wait_until_active());
        std::thread::sleep(Duration::from_millis(5));
        signal.shutdown();
        assert!(
            !shutdown_worker.join().expect("shutdown worker panicked"),
            "parked waiter should exit cleanly on shutdown"
        );
    }
}
