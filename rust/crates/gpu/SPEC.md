---
id: rust-gpu
type: module-design
status: draft
title: Shared GPU Context and Transfer Foundation
parent: rimecut-architecture
---

# Shared GPU Context and Transport Foundation

## Purpose and Boundaries

This crate owns `GpuContext`, public wgpu types, basic texture/blit/surface operations and native frame-slot lifecycle.
It does not own project evaluation, effect orchestration, decoders or provider selection; see [rimecut-architecture](../../../ARCHITECTURE.md) for cross-layer compatibility and resource rules.
Hosts create or attach a context, then pass it to compositor, effects, transitions and masks; these objects must not mix resources from another device.

## Context and Pixel Contracts

- The context retains instance, adapter, device, queue, fullscreen quad, sampler, layout and primary blit pipeline; the optional sRGB surface blit pipeline initializes lazily via `OnceLock` only when first needed.
- Native non-surface hosts use `GpuContext::new_native()` (or on Windows `GpuContext::new_native_with_preferred_luid(Option<u64>)`, which enumerates hardware DX12 adapters to match a caller-supplied adapter LUID such as WebView2's `GetRenderAdapterLUID` before falling back to the `HighPerformance` DX12 adapter, retrying DX12 instance creation with FXC if `Dx12Compiler::Auto` exposes no DX12 adapters, and restricting any non-DX12 native Windows fallback descriptor to `DX12 | VULKAN` without WGL/`Backends::GL` so `opengl32.dll` never triggers modal AMD `atig6pxx.dll` `LoadLibrary` dialogs on headless, Remote Desktop, or hybrid-GPU hosts), while surface hosts keep `create_instance()` + `new_with_instance_and_surface` under the same non-GL Windows fallback policy.
- The existing output blit pipeline also supports an explicit top-left viewport within a larger attachment. It clears the complete attachment and draws into the caller's positive, in-bounds viewport in that same pass; padding does not require another texture or copy pass. Ordinary view/surface blits retain their full-attachment behavior.
- Native contexts may be built from instance/surface, or hosts may attach an existing device through `from_native_parts`.
- Device descriptors are bounded by actual adapter limits; storage/compute are not assumed universally available.
- Ordinary output format is determined by `texture_format()`: RGBA8 for GL, BGRA8 for others currently.
- `GPU_TEXTURE_FORMAT` constant is not the actual format for every backend; consumers must query the context.
- Intermediate textures are `Rgba16Float`; render textures use the context format. Both have sampling, copy and render-attachment usage.
- Callers provide valid dimensions, usage, format and same-device textures; general creation functions do not return dimension-validation Results.
- Surface configure/acquire/present is a separate boundary; several current acquire failures map uniformly to `UnsupportedSurfaceFormat`.
- `GpuError` distinguishes adapter unavailable, request-device, create-surface and surface-format failures; it does not mean every wgpu validation error is wrapped.

## Browser and Native Transport

WASM initialization tries WebGPU first and uses the HTML-canvas-bound GL fallback only on failure; native has no equivalent GL retry implementation.
External-image copies depend on adapter capabilities; arbitrary GL canvas output is adapted through an owned GL canvas and drawImage.
VideoFrame input rejects zero dimensions; clones used for external copies are closed on the next frame, not as a guarantee of complete teardown draining.
Canvas fallback may upload through getImageData/write_texture; some canvas failures can still panic, and zero-copy is not universally guaranteed.
Apple Metal and Windows D3D12 imports have target conditions and unsafe preconditions; callers own correctness of pointers, formats, dimensions and producer synchronization.
Windows also has a [YUV conversion implementation](src/yuv_converter.rs) whose per-format NV12/P010/luma and single-pass MRT RGB+luma (`fragment_with_luma_main`) render pipelines compile lazily via `OnceLock` on first encode; when `encode_publication` receives a matching-size analysis `luma` attachment (as used by Native DISFLOW/XFeat), it renders RGB and luma in a single MRT pass rather than two full-resolution passes. These local adapters are not evidence of complete native preview/export availability.

`import_d3d12_planar_texture` validates same-device ownership and the NV12/P010 allocation descriptor before wrapping the original array without plane copies. Its unsafe caller must own the external checkout, hand over COMMON resource state, wait for consumer GPU completion and restore COMMON before DPB reuse. `import_d3d12_shared_render_target_with_format` opens same-adapter NT-shared D3D11 render targets with `RENDER_ATTACHMENT` usage so the compositor can draw directly into native export surfaces without an intermediate SDR copy. `WindowsExportFence` owns a single host D3D12 fence on the wgpu graphics queue to order `Signal` + `SetEventOnCompletion` after submitted export work and provides `wait_idle` to drain pending work before teardown or target handle release (quarantining the local wait event handle on timeout if GPU work is still pending rather than closing a handle D3D12 may later signal). `YuvConverter::encode_views_into` accepts borrowed plane views in a caller-owned encoder so conversion and resource return barriers share a submission; it does not create a second converter or reinterpret another device's handles.

## Native Frame-Slot Invariants

Native descriptor handoff additionally exposes `NativeFrameRing<T>`, a fixed-capacity atomic MPMC ring using crossbeam's `ArrayQueue`. Push/pop neither allocate cells nor acquire a mutex; full-ring refusal returns the owned resource lease instead of overwriting an in-flight slot. Generations, GPU dependencies and RAII retirement remain the resource owner's responsibility; the ring transports descriptors, not pixels, and does not replace the existing slot-state safety contract. `WindowsOn12Device` wraps the context's actual D3D12 device for native video APIs rather than selecting an independent GPU: `WindowsOn12Device::new` attaches to wgpu's primary graphics queue, while `WindowsOn12Device::new_with_dedicated_queue` creates a dedicated `DIRECT` `ID3D12CommandQueue` on that same single host `ID3D12Device` so independent D3D11-on-12 presentation consumers (such as WebView2 `TextureStream`) flush, query, and `UnwrapUnderlyingResource`/`ReturnUnderlyingResource` without contending on wgpu's graphics queue or the decoder D3D11-on-12 wrapper.

`gpu::native_codec` retains only host-owned `wgpu` interop primitives (`NativeFrameRing<T>`, `WindowsOn12Device`, `WindowsExportFence`, `interop_probe`, and host Vulkan `AndroidImportedImage` import helpers, including single-queue non-blocking `acquire_for_vulkan_async` and `release_to_foreign_async` barriers alongside synchronous `acquire_for_vulkan` / `release_to_foreign` helpers for cached Android export targets). The former plugin-side `SlotPool` / `SlotLease` / `ReadySlot` / `InstrumentedGlobalGpuLock` state machine and producer NDK `AHardwareBuffer::allocate` counters are removed from Public `gpu` so external native codec plugins manage their own slot pools and platform synchronization without linking Public `gpu` or `wgpu` in production builds. Host Android AHB/Vulkan probing and import remain target/feature constrained; successful probing alone does not prove device execution.

## Dependencies, Callers and Evidence

[Cargo.toml](Cargo.toml) declares wgpu/bytemuck/thiserror and platform-specific dependencies; `wasm` enables WebGPU/WebGL backends.
See [lib.rs](src/lib.rs) for public entries, [context.rs](src/context.rs) for context implementation and [native_codec/mod.rs](src/native_codec/mod.rs) for slot contracts.
[WASM GPU runtime](../../wasm/src/gpu.rs) shows initialization/context reuse; [compositor](../compositor/src/compositor.rs) shows actual texture/surface calls.
[Texture-pool tests](../compositor/src/texture_pool.rs) use a real `GpuContext` and may return early when no adapter is available; passing test counts do not mean GPU execution occurred.
This work only inspected source; no GPU tests, browser smoke or platform interop tests were run. Cross-platform and device-recovery capabilities require separate measurements.
