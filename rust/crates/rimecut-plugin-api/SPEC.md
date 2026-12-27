---
id: rust-rimecut-plugin-api
type: module-design
status: draft
title: Native Plugin C ABI
parent: rimecut-architecture
---

## Responsibilities and Non-goals

This crate defines the C ABI, call results, byte ownership and GPU resource descriptors shared by native dynamic libraries and hosts.
It does not own dynamic-library discovery, manifest validation, command business logic, device creation or provider selection; it is not the TypeScript plugin API.

## Public Boundary

The sole entry is [`src/lib.rs`](src/lib.rs), without third-party runtime dependencies; cross-ABI data uses `repr(C)` and function pointers.

- Current plugin ABI is **4**, with entry symbol `rimecut_native_plugin_v4\0`.
- Current binary payload ABI is **2**; both compatibility checks require strict equality, accepting neither newer nor older versions.
- `NativePluginDescriptorV4` includes identity, capability JSON, synchronous calls, optional asynchronous calls and release callbacks.
- Type names `NativeHostV2`/`BinaryPayloadV2` do not mean plugin ABI is still 2.
- `ByteSlice` only borrows memory; nonzero length requires a non-null pointer, while callers still ensure actual accessible range and lifetime.
- Binary payloads are borrowed byte views for one call, without a JSON-content requirement.
- `OwnedBytes` ptr/len/capacity are ownership descriptors, not values that may be freely copied and separately freed.

## Ownership and Async Lifecycle

- Output must return to its allocating dynamic library and be reclaimed exactly once through that plugin's `free_buffer`.
- `reclaim` only applies to allocations produced by `from_vec` in the same library; structural checks cannot prove foreign-pointer safety.
- Even structures implementing `Copy` must not be reclaimed twice; cross-thread transfers still obey unique reclamation responsibility.
- Pending asynchronous calls return results through completion; hosts must retain completion context and dynamic library until completion.
- Command/payload are borrowed only during the entry call; plugins must copy input for asynchronous work outliving the call.
- Completion may happen before the asynchronous entry returns; hosts cannot assume it is deferred to later scheduling.
- This layer supplies neither unload draining nor timeout cancellation; hosts and plugin call protocols own those responsibilities.

## Telemetry Sources and Optional Extension Seam

The `telemetry` module defines independently versioned `TelemetrySourceV1` and optional `rimecut_telemetry_extension_v1` entry. This seam does not change ABI 4 plugin descriptors or GPU host layout. Hosts own sources; extensions use read-at callbacks to write into caller-provided buffers and must not acquire separate file-access permissions.

Source descriptors are borrowed for one synchronous call only. Context addresses, readers and permissions must remain valid and exclusive; descriptors, callbacks and reader adapters must not be saved into asynchronous tasks. Hosts may put the entire synchronous call on a worker thread, but sources must be created on that thread and released after return. Host callbacks check ranges, offset overflow and output pointers, catch Rust reader panics and return IO status; failures must not be treated as EOF.

Extension results distinguish success, unclaimed, corrupt and IO; only unclaimed permits continued public-parser dispatch. Successful payloads use Public RMT1 versioned telemetry transport; the extension's free_buffer releases result buffers exactly once. This module provides only boundaries and reader adapters; hosts must implement dynamic discovery, parser dispatch and product wiring. Type existence does not mean the product is decoupled from codecs.

## GPU Resource Boundary

The additive D3D11-on-12 device resource (`GPU_RESOURCE_D3D11_ON12_DEVICE`) identifies the host video wrapper, its D3D12 queue and runtime epoch. Plugins clone live COM references during the invocation, validate device compatibility and never reinterpret adapter LUIDs as pointers. Cross-ABI decoded GPU texture imports use platform-neutral `GPU_RESOURCE_EXTERNAL_TEXTURE_IMPORT_V1` (`13`, `EXTERNAL_TEXTURE_IMPORT_ABI_VERSION = 1`) carrying a borrowed `repr(C)` `ExternalTextureImportV1` descriptor (`handle_kind` for `METAL_TEXTURE`, `AHARDWARE_BUFFER`, `D3D12_RESOURCE`, or `D3D12_SHARED_PLANES`; `pixel_format` for `RGBA8_UNORM`, `BGRA8_UNORM`, `NV12`, or `P010`; `color_space`; `generation`; `primary_handle`/`secondary_handle`; `array_layer`; optional GPU wait fence/value; and `release_ctx` + `ExternalTextureReleaseFn`). The former Windows-specific `D3d12TextureLease` (`10`) and `D3d12PlanarTextureLease` (`12`) structs are removed without changing `NATIVE_PLUGIN_ABI_VERSION = 4` or `NativeHostV2` layout.

`GpuResourceHandle` kind, generation, `reserved` flags, and payload jointly determine interpretation; arbitrary integers are not valid cross-device textures. For `render_frame_to_gpu`, `GpuResourceHandle.reserved` defines additive ABI-v4-compatible bitflags `EXPORT_RENDER_FLAG_ASYNC` (`1 << 0`, requesting non-blocking GPU submission after draining any prior export submission) and `EXPORT_RENDER_FLAG_WAIT_PENDING` (`1 << 1`, draining any pending asynchronous export submission without rendering a new frame) while preserving `NATIVE_PLUGIN_ABI_VERSION = 4` and exact `repr(C)` struct size/alignment.
Resource kinds describe platform interop forms, not current-platform support for all listed resources.
`ExternalTextureImportV1` descriptors are borrowed only for the duration of `UpsertGpuTextureFn`.
Ownership of `release_ctx` transfers to the host **only** when `UpsertGpuTextureFn` returns `HOST_CALL_OK`: once accepted, the host invokes `release_fn(release_ctx, host_queue, retire_status)` (`SUBMITTED`, `COMPLETED`, or `DISCARDED`) **exactly once**, passing the borrowed host GPU queue pointer (such as `ID3D12CommandQueue*` on Windows so plugins queue monotonic consumer fence signals behind older GPU reads even on discard) or null when not applicable.
On non-zero return from `UpsertGpuTextureFn`, the host has not taken ownership and must not call `release_fn`; the calling plugin reclaims `release_ctx` and retires its own duplicated NT handles, Win32 events, fence pairs, or slot pools locally.

## Errors and Host Responsibilities

Results distinguish OK, ERROR and PENDING; structured errors carry code, recoverable and owned message bytes.
`NativeCallResult::error` defaults to `runtime-initialization-failed`, not a universal classification for business errors.
Hosts must validate ABI/descriptors, isolate failures and release results; they cannot rely on this crate to automatically inspect dynamic-library behavior.

## Actual Inspection Entries

- `src/lib.rs` unit tests cover strict version equality, entry symbols, invalid descriptors, binary data, errors and exactly-once reclamation.
- Host/async tests: [`../../../apps/tauri/src-tauri/src/native_plugins.rs`](../../../apps/tauri/src-tauri/src/native_plugins.rs).
- Windows lease consumer: [`../../../apps/tauri/src-tauri/src/rendering/windows_publication.rs`](../../../apps/tauri/src-tauri/src/rendering/windows_publication.rs).
- Run `cargo test -p rimecut-plugin-api`; ABI unit tests do not prove dynamic-library unload, real GPU or cross-platform verification.
