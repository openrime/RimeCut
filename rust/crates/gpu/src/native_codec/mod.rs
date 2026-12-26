//! Host-owned `wgpu` external memory and native queue interop primitives.
//!
//! Decoder slot pools, producer fences, and codec session state machines belong
//! to external native codec providers, never to this shared host GPU crate.

mod interop_probe;

#[cfg(not(target_arch = "wasm32"))]
mod frame_ring;
#[cfg(not(target_arch = "wasm32"))]
pub use frame_ring::NativeFrameRing;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::{WindowsExportFence, WindowsOn12Device};

pub use interop_probe::{
    validate_android_interop_probe, AndroidAhbDescriptor, AndroidAhbFormat, AndroidAhbUsage,
    AndroidInteropError, AndroidInteropProbe, AndroidInteropProbeInput,
    AndroidInteropUnsupportedReason, MIN_ANDROID_API_LEVEL,
};

#[cfg(all(feature = "android-interop", target_os = "android"))]
mod android;

#[cfg(all(feature = "android-interop", target_os = "android"))]
pub use android::{
    android_interop_counters, android_synchronization_counters, create_android_interop_gpu_context,
    validate_android_interop_gpu_context, AndroidHardwareBuffer, AndroidImageAccess,
    AndroidImageOwnership, AndroidImportedImage, AndroidInteropCounters,
    AndroidSynchronizationCounters,
};
