pub mod recording;
pub mod telemetry;

use std::ffi::c_void;
use std::mem::ManuallyDrop;

pub const NATIVE_PLUGIN_ABI_VERSION: u32 = 4;
pub const NATIVE_BINARY_PAYLOAD_ABI_VERSION: u32 = 2;
pub const NATIVE_PLUGIN_ENTRY_SYMBOL: &[u8] = b"rimecut_native_plugin_v4\0";
pub const NATIVE_CALL_OK: u32 = 0;
pub const NATIVE_CALL_ERROR: u32 = 1;
pub const NATIVE_CALL_PENDING: u32 = 2;
pub const HOST_CALL_OK: u32 = 0;

pub const GPU_RESOURCE_NONE: u32 = 0;
pub const GPU_RESOURCE_METAL_DEVICE: u32 = 1;
pub const GPU_RESOURCE_METAL_TEXTURE: u32 = 2;
pub const GPU_RESOURCE_D3D11_DEVICE: u32 = 3;
pub const GPU_RESOURCE_D3D11_TEXTURE: u32 = 4;
pub const GPU_RESOURCE_AHARDWARE_BUFFER: u32 = 5;
pub const GPU_RESOURCE_VULKAN_IMAGE: u32 = 6;
pub const GPU_RESOURCE_GL_TEXTURE: u32 = 7;
pub const GPU_RESOURCE_D3D12_DEVICE: u32 = 8;
pub const GPU_RESOURCE_D3D12_TEXTURE: u32 = 9;
/// A borrowed `D3d12TextureLease` in `primary`, valid for the upsert callback.
pub const GPU_RESOURCE_D3D12_TEXTURE_LEASE: u32 = 10;
/// Borrowed ID3D11Device / ID3D12CommandQueue on the host's D3D12 device.
/// primary/secondary are COM pointers, generation is the host runtime epoch.
/// Plugins clone both references during the invocation; no integer IPC handles.
pub const GPU_RESOURCE_D3D11_ON12_DEVICE: u32 = 11;
/// A borrowed D3d12PlanarTextureLease in primary, valid for the upsert callback.
pub const GPU_RESOURCE_D3D12_PLANAR_TEXTURE_LEASE: u32 = 12;

pub const fn supports_native_plugin_abi(version: u32) -> bool {
    version == NATIVE_PLUGIN_ABI_VERSION
}

pub const fn supports_native_binary_payload_abi(version: u32) -> bool {
    version == NATIVE_BINARY_PAYLOAD_ABI_VERSION
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ByteSlice {
    pub ptr: *const u8,
    pub len: usize,
}

impl ByteSlice {
    pub const fn from_static(value: &'static str) -> Self {
        Self {
            ptr: value.as_ptr(),
            len: value.len(),
        }
    }

    pub fn is_valid(self) -> bool {
        self.len == 0 || !self.ptr.is_null()
    }

    /// # Safety
    ///
    /// `ptr` must remain valid for `len` bytes for the returned slice lifetime.
    pub unsafe fn as_slice<'a>(self) -> &'a [u8] {
        if self.len == 0 {
            return &[];
        }
        // SAFETY: upheld by the caller as documented above.
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

/// Versioned view over a binary payload. The bytes are borrowed for one call.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct BinaryPayloadV2 {
    pub abi_version: u32,
    pub bytes: ByteSlice,
}

impl BinaryPayloadV2 {
    pub fn from_slice(bytes: &[u8]) -> Self {
        Self {
            abi_version: NATIVE_BINARY_PAYLOAD_ABI_VERSION,
            bytes: ByteSlice {
                ptr: bytes.as_ptr(),
                len: bytes.len(),
            },
        }
    }

    pub fn is_compatible(self) -> bool {
        supports_native_binary_payload_abi(self.abi_version) && self.bytes.is_valid()
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct OwnedBytes {
    pub ptr: *mut u8,
    pub len: usize,
    pub capacity: usize,
}

impl OwnedBytes {
    pub const fn empty() -> Self {
        Self {
            ptr: std::ptr::null_mut(),
            len: 0,
            capacity: 0,
        }
    }

    pub fn from_vec(value: Vec<u8>) -> Self {
        let mut value = ManuallyDrop::new(value);
        Self {
            ptr: value.as_mut_ptr(),
            len: value.len(),
            capacity: value.capacity(),
        }
    }

    pub fn is_valid(self) -> bool {
        self.len <= self.capacity && (self.len == 0 || (!self.ptr.is_null() && self.capacity > 0))
    }

    /// # Safety
    ///
    /// The buffer must come from [`OwnedBytes::from_vec`] in the same dynamic
    /// library and must be reclaimed exactly once.
    pub unsafe fn reclaim(self) {
        if !self.is_valid() || self.capacity == 0 {
            return;
        }
        // SAFETY: upheld by the caller and guarded by is_valid above.
        drop(unsafe { Vec::from_raw_parts(self.ptr, self.len, self.capacity) });
    }
}
// SAFETY: ownership of the allocation transfers with this descriptor and the
// receiving thread must return it exactly once through the plugin free callback.
unsafe impl Send for OwnedBytes {}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NativeCallResult {
    pub status: u32,
    pub error_code: ByteSlice,
    pub recoverable: u32,
    pub output: OwnedBytes,
}

// SAFETY: NativeCallResult owns its output descriptor and may cross the ABI
// completion channel under the same single-reclaim invariant as OwnedBytes.
unsafe impl Send for NativeCallResult {}

impl NativeCallResult {
    pub fn ok(output: Vec<u8>) -> Self {
        Self {
            status: NATIVE_CALL_OK,
            error_code: ByteSlice::from_static(""),
            recoverable: 0,
            output: OwnedBytes::from_vec(output),
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Self::coded_error("runtime-initialization-failed", false, message)
    }

    pub fn coded_error(code: &'static str, recoverable: bool, message: impl Into<String>) -> Self {
        Self {
            status: NATIVE_CALL_ERROR,
            error_code: ByteSlice::from_static(code),
            recoverable: u32::from(recoverable),
            output: OwnedBytes::from_vec(message.into().into_bytes()),
        }
    }
}

/// Platform-neutral native GPU resource. `kind` identifies the handle stored
/// in `primary`; `secondary` and `generation` carry API-specific metadata.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GpuResourceHandle {
    pub kind: u32,
    pub reserved: u32,
    pub generation: u64,
    pub primary: u64,
    pub secondary: u64,
}

/// Windows output lease transferred through `UpsertGpuTextureFn` without pixel IPC.
///
/// The host must duplicate the plane NT handles and the manual-reset release
/// event before returning `HOST_CALL_OK`. Success transfers responsibility for
/// signaling the event after the GPU has stopped reading the planes, or after
/// abandoning the publication. Failure leaves that responsibility with the
/// producer. A producer may overwrite a slot only after its event is signaled.
/// This extends the resource-kind contract, not the layout of `NativeHostV2`.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct D3d12TextureLease {
    pub planes: GpuResourceHandle,
    pub release_event: u64,
}

/// Original decoder array plus two producer-owned ID3D12Fence COM references.
/// Host AddRefs all three. After COMMON return commands and queue.Signal of
/// consumer_fence(value) are submitted, the host CPU-signals submitted_fence(value).
/// The producer polls only submission readiness (never GPU completion) then
/// returns its checkout with the consumer GPU fence dependency. Discard signals
/// both fences because no GPU reader owns the rejected descriptor. All callbacks
/// must retain resource/fences until that handshake completes.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct D3d12PlanarTextureLease {
    pub resource: u64,
    pub submitted_fence: u64,
    pub consumer_fence: u64,
    pub fence_value: u64,
    pub generation: u64,
    pub array_layer: u32,
    /// Bit 0 declares full range for the planar picture. Zero means limited range.
    pub reserved: u32,
}

impl GpuResourceHandle {
    pub const fn none() -> Self {
        Self {
            kind: GPU_RESOURCE_NONE,
            reserved: 0,
            generation: 0,
            primary: 0,
            secondary: 0,
        }
    }

    pub fn from_ptr(kind: u32, pointer: *mut c_void, generation: u64) -> Self {
        Self {
            kind,
            reserved: 0,
            generation,
            primary: pointer as usize as u64,
            secondary: 0,
        }
    }

    pub fn as_ptr(self) -> *mut c_void {
        self.primary as usize as *mut c_void
    }
}

pub type GpuDeviceFn = unsafe extern "C" fn(context: *mut c_void) -> GpuResourceHandle;
pub type UpsertRgbaTextureFn = unsafe extern "C" fn(
    context: *mut c_void,
    texture_id: ByteSlice,
    rgba: ByteSlice,
    width: u32,
    height: u32,
) -> u32;
pub type UpsertGpuTextureFn = unsafe extern "C" fn(
    context: *mut c_void,
    texture_id: ByteSlice,
    resource: GpuResourceHandle,
    width: u32,
    height: u32,
) -> u32;
pub type RenderFrameToGpuFn = unsafe extern "C" fn(
    context: *mut c_void,
    frame_json: ByteSlice,
    target: GpuResourceHandle,
    width: u32,
    height: u32,
) -> u32;
/// Android JNI handles supplied by the host process to a native plugin.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct AndroidContext {
    pub vm: *mut c_void,
    pub context: *mut c_void,
}

pub type AndroidContextFn = unsafe extern "C" fn(context: *mut c_void) -> AndroidContext;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NativeHostV2 {
    pub abi_version: u32,
    pub context: *mut c_void,
    pub gpu_device: Option<GpuDeviceFn>,
    pub upsert_rgba_texture: Option<UpsertRgbaTextureFn>,
    pub upsert_gpu_texture: Option<UpsertGpuTextureFn>,
    pub render_frame_to_gpu: Option<RenderFrameToGpuFn>,
    pub android_context: Option<AndroidContextFn>,
}

pub type NativePluginInvokeFn = unsafe extern "C" fn(
    host: *const NativeHostV2,
    command: ByteSlice,
    payload_json: ByteSlice,
) -> NativeCallResult;
pub type NativePluginCompletionFn =
    unsafe extern "C" fn(context: *mut c_void, result: NativeCallResult);
pub type NativePluginInvokeAsyncFn = unsafe extern "C" fn(
    host: *const NativeHostV2,
    command: ByteSlice,
    payload: ByteSlice,
    completion_context: *mut c_void,
    completion: NativePluginCompletionFn,
) -> u32;
pub type NativePluginFreeFn = unsafe extern "C" fn(buffer: OwnedBytes);
pub type NativePluginEntryFn = unsafe extern "C" fn() -> NativePluginDescriptorV4;

/// Optional synchronous extension for a native plugin that reads or writes
/// compositor buffers on the compositor's D3D12 queue. The host enters this
/// call with all buffers in UAV state. The plugin must leave them in that
/// state, order submitted GPU work on the supplied queue, and must not call
/// back into the compositor. All COM pointers are borrowed until return.
/// The callback may return with work still queued. In that case the plugin
/// retains the resources and any bindings that work uses until it completes.
pub const D3D12_PROGRAM_EXTENSION_V1: &[u8] = b"rimecut_d3d12_program_v1\0";

pub type D3d12ProgramFn = unsafe extern "C" fn(
    device: *mut c_void,
    queue: *mut c_void,
    generation: u64,
    operation: ByteSlice,
    buffers: *const *mut c_void,
    buffer_count: usize,
) -> NativeCallResult;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NativePluginDescriptorV4 {
    pub abi_version: u32,
    pub id: ByteSlice,
    pub capabilities_json: ByteSlice,
    pub invoke: NativePluginInvokeFn,
    pub invoke_async: Option<NativePluginInvokeAsyncFn>,
    pub free_buffer: NativePluginFreeFn,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_bytes_round_trip() {
        let buffer = OwnedBytes::from_vec(vec![1, 2, 3]);
        // SAFETY: the buffer was created above and is read before its single reclaim.
        assert_eq!(
            unsafe { std::slice::from_raw_parts(buffer.ptr, buffer.len) },
            [1, 2, 3]
        );
        // SAFETY: this is the only reclaim and it occurs in the allocating crate.
        unsafe { buffer.reclaim() };
    }

    #[test]
    fn static_byte_slice_preserves_text() {
        let value = ByteSlice::from_static("tracking");
        // SAFETY: from_static points at process-lifetime string storage.
        assert_eq!(unsafe { value.as_slice() }, b"tracking");
    }

    #[test]
    fn rejects_malformed_byte_slice() {
        assert!(
            !ByteSlice {
                ptr: std::ptr::null(),
                len: 1,
            }
            .is_valid()
        );
        assert!(
            ByteSlice {
                ptr: std::ptr::null(),
                len: 0,
            }
            .is_valid()
        );
    }

    #[test]
    fn binary_payload_preserves_non_json_bytes() {
        let bytes = [0, 255, 1, 128, 42];
        let payload = BinaryPayloadV2::from_slice(&bytes);
        assert!(payload.is_compatible());
        // SAFETY: the source array outlives this borrowed view.
        assert_eq!(unsafe { payload.bytes.as_slice() }, bytes);
        assert!(
            !BinaryPayloadV2 {
                abi_version: 99,
                bytes: payload.bytes
            }
            .is_compatible()
        );
    }

    #[test]
    fn rejects_plugin_and_binary_abi_mismatches() {
        assert!(supports_native_plugin_abi(NATIVE_PLUGIN_ABI_VERSION));
        assert!(!supports_native_plugin_abi(NATIVE_PLUGIN_ABI_VERSION + 1));
        assert!(supports_native_binary_payload_abi(
            NATIVE_BINARY_PAYLOAD_ABI_VERSION
        ));
        assert!(!supports_native_binary_payload_abi(
            NATIVE_BINARY_PAYLOAD_ABI_VERSION + 1
        ));
    }

    #[test]
    fn structured_error_preserves_code_and_recoverability() {
        let result = NativeCallResult::coded_error("fence-timeout", false, "timed out");
        assert_eq!(result.status, NATIVE_CALL_ERROR);
        assert_eq!(result.recoverable, 0);
        // SAFETY: the static code and owned output remain live until reclaim.
        assert_eq!(unsafe { result.error_code.as_slice() }, b"fence-timeout");
        assert_eq!(
            unsafe { std::slice::from_raw_parts(result.output.ptr, result.output.len) },
            b"timed out"
        );
        // SAFETY: this is the only reclaim of the plugin-owned output.
        unsafe { result.output.reclaim() };
    }

    #[test]
    fn gpu_resource_handle_preserves_generation_and_payloads() {
        let handle = GpuResourceHandle {
            kind: GPU_RESOURCE_D3D12_TEXTURE,
            reserved: 1,
            generation: 42,
            primary: 10,
            secondary: 11,
        };
        assert_eq!(handle.kind, GPU_RESOURCE_D3D12_TEXTURE);
        assert_eq!(handle.generation, 42);
        assert_eq!((handle.primary, handle.secondary), (10, 11));
        assert_eq!(handle.reserved & 1, 1);
    }

    #[test]
    fn rejects_malformed_owned_bytes_without_reclaiming() {
        let malformed = OwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 4,
            capacity: 4,
        };
        assert!(!malformed.is_valid());
        // SAFETY: reclaim defensively returns without touching malformed data.
        unsafe { malformed.reclaim() };
    }

    /// The descriptor layout lost the frame-backend factory, so the ABI
    /// version and entry symbol moved together. A plugin built against the old
    /// layout would otherwise be read past its end.
    #[test]
    fn descriptor_abi_is_versioned_with_its_entry_symbol() {
        assert_eq!(NATIVE_PLUGIN_ABI_VERSION, 4);
        assert_eq!(NATIVE_PLUGIN_ENTRY_SYMBOL, b"rimecut_native_plugin_v4\0");
        assert!(supports_native_plugin_abi(4));
        assert!(!supports_native_plugin_abi(3));
    }
}
