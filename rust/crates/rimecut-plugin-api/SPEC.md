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

The additive D3D11-on-12 device resource identifies the host video wrapper, its D3D12 queue and runtime epoch. Plugins clone live COM references during the invocation, validate device compatibility and never reinterpret adapter LUIDs as pointers. Original planar publication descriptors carry a resource, array layer, generation and reusable submission/consumer fences. The consumer queues its COMMON return and GPU completion signal before CPU-signaling submission readiness; the producer then returns the checkout with that GPU dependency, without a CPU completion wait. Rejection or unsubmitted discard retires only that descriptor, and never permits a live GPU reader's memory to be overwritten. The C host layout and descriptor ABI remain unchanged; new resource kinds must fail explicitly on hosts that do not implement them.

`GpuResourceHandle` kind, generation and payload jointly determine interpretation; arbitrary integers are not valid cross-device textures.
Resource kinds describe platform interop forms, not current-platform support for all listed resources.
D3D12 texture-lease descriptors are borrowed only during upsert callbacks.
Before returning success, hosts must copy plane NT handles and release events, and signal after the GPU stops reading or publication is abandoned.
On failure, producers retain signaling responsibility; they must await the signal before overwriting slots.

## Errors and Host Responsibilities

Results distinguish OK, ERROR and PENDING; structured errors carry code, recoverable and owned message bytes.
`NativeCallResult::error` defaults to `runtime-initialization-failed`, not a universal classification for business errors.
Hosts must validate ABI/descriptors, isolate failures and release results; they cannot rely on this crate to automatically inspect dynamic-library behavior.

## Actual Inspection Entries

- `src/lib.rs` unit tests cover strict version equality, entry symbols, invalid descriptors, binary data, errors and exactly-once reclamation.
- Host/async tests: [`../../../apps/tauri/src-tauri/src/native_plugins.rs`](../../../apps/tauri/src-tauri/src/native_plugins.rs).
- Windows lease consumer: [`../../../apps/tauri/src-tauri/src/rendering/windows_publication.rs`](../../../apps/tauri/src-tauri/src/rendering/windows_publication.rs).
- Run `cargo test -p rimecut-plugin-api`; ABI unit tests do not prove dynamic-library unload, real GPU or cross-platform verification.
