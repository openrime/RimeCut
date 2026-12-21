---
id: tauri-native-runtime
type: submodule-design
status: draft
title: Native Host Resources and IPC Runtime
parent: tauri-host
depends-on: [rust-rimecut-headless, rust-rimecut-plugin-api, rust-compositor]
---

# Native Host Resources and IPC Runtime

## Purpose and Non-Goals

Windows planar imports reuse same-device texture wrappers and plane views by allocation/layer identity, bounded to 128 retained imports. The active GPU command buffers and accepted leases keep allocations alive when a cached wrapper is evicted. Texture close retires both the outstanding publication and its owned imports; session release clears the import cache. These are GPU object wrappers, not a second decoded-frame content cache or another device. Actual decoded PTS accompanies reused output slots on the frontend so a delayed submission cannot admit lookahead for a newer occupant of the same slot.

Each preview stream retains its render-completion fence and video-processor input view across frames, with output views and write queries bounded to its three shared slots. Reconfiguration replaces resources through the stream owner; it must not create a fence or input view per frame. GPU write completion still precedes publication and shared-mutex release.

This directory is the Tauri Rust host, assembling Headless, shared GPU, file IO, dynamic plugins, and the Android activity bridge.
Project/timeline/export-scheduling semantics belong to public Rust crates; it owns no second UI or vendor-specific domain model.
See the [host spec](../SPEC.md) and [contribution rules](../../../AGENTS.md) for higher-level constraints, and the [transport spec](../src/headless/SPEC.md) for frontend boundaries.

The Windows MSVC build script adds the target architecture's `atlmfc/lib` directory when it contains `atls.lib`. It prefers the selected toolset, then searches sibling toolsets exposed by `LIB`, `VCINSTALLDIR`, and `VSINSTALLDIR`, plus installed Visual Studio roots under `ProgramFiles(x86)`/`ProgramFiles`. This supplies the ATL default library embedded in the static DXC archive linked by wgpu even when the selected compiler toolset itself has no ATL component. If no ATL archive is installed for that architecture, the script leaves the toolchain untouched and emits a Cargo warning. This is build-time discovery; no local VS version or path is committed.

## Active Modules and Entry Points

[lib.rs](src/lib.rs) declares `headless`, `rendering`, `native_plugins`, `plugins`, and `android_io`, registering actual IPC handlers.
`headless_open_session` uses a custom invoke branch to capture WebView identity; generate_handler dispatches the rest.
The active rendering module is referenced by [rendering/mod.rs](src/rendering/mod.rs); no `_frozen` mod/path references were found.
Thus `src/_frozen/rendering` is outside the current compiled module tree, and its old implementation must not explain runtime paths.
Setup manages RenderState, HeadlessRuntime, Arc NativePluginRegistry, attaching event emitter, rendering state, and export staging root.
The Android activity plugin registers only on Android; platform cfg is an implementation branch, not platform acceptance evidence.

## Headless and Event Ownership

[headless/mod.rs](src/headless/mod.rs) holds process-level timeline engine, sessions, subscriptions, media/frame owners, and job/stage mappings.
WebView generation invalidates and disposes opens completing during navigation, preventing old documents from reregistering sessions.
Page Started/window Destroyed triggers native asynchronous cleanup without relying on await in already-unmounted JS.
Session release first cancels and waits for its exports, then clears media/frames, core session, events, and owner records; some cleanup is best-effort.
The [event bridge](src/headless/event_bridge.rs) prefers emit; without an emitter/on send failure it retains at most the latest 256 events for drain.
This is not a reliable replay log; emit success does not mean frontend listeners are registered, and the frontend currently does not automatically drain.
[Provider wiring](src/headless/providers.rs) declares the same gpuBinding for codec/GPU, rejecting native/Web cross-pairing.
Host lease drain is currently empty; it cannot establish that all external device work has drained.

## Rendering and Resource Lifecycle

Native planar publications snapshot and retain their owning graphics queue at admission, before GPU import. All consumer retirement signals, including pre-import discard and full-ring refusal, use that queue rather than CPU-signaling the consumer fence. This orders retirement after older consumers and prevents a later queued low-value signal from rewinding a newer CPU value. Queue-session metadata uses a separate short read lock, so producer admission never acquires the renderer mutex; the fixed atomic publication ring is unchanged. Device identity is checked against the captured queue to reject late descriptors from a replaced runtime. A real-DX12 regression holds an earlier consumer behind a test fence and verifies that discarding its successor cannot advance retirement early or leave the final timeline rewound.
Planar consumer retirement is queued immediately after the existing YUV conversion submission, its final read of the decoder allocation. CPU submission readiness follows successful queue admission, while the consumer fence remains GPU ordered. No source lease is retained until scene render or preview presentation: stereo capture can need the next pair during preparation of the current frame. Converted RGBA images and bounded imported wrappers retain their own lifetimes. A real-DX12 regression drains conversion without presenting a scene and verifies both decoder readiness and retained output pixels.
Windows presentation completion never admits another decoder request. The paired frontend cache fills a separately bounded output FIFO from sequential decoder calls and the renderer consumes complete pairs on demand; TextureStream backpressure is confined to browser delivery and cannot serialize native decode admission.
`gpu_release_texture` with `retainImage` drains pending publications through that conversion while holding the renderer lock. Normal disposal removes the image and associated imports.

Windows startup passes `msWebView2TextureStream`, `PlatformHEVCEncoderSupport` and the high-performance GPU preference through the WebView2 window configuration. It retains Wry's default browser arguments or merges with custom window arguments. WebView2 reads these application settings during ordinary and elevated startup. Native preview preflight checks whether the runtime exposes the JavaScript transport API.

[RenderState](src/rendering/state.rs) shares one GPU runtime, initialization mutex, epoch, and font cache.
Compositor/effects/masks use the same GpuContext; epoch identifies host runtime replacement/disappearance.
The [render driver](src/headless/render_driver.rs) accepts Worker portable frames or calls public build_scene_frame for evaluation.
Sessions cache decoders/recipes and release newly created textures on failure; returned composited textures remain until release_frame/dispose.
Worker binary uploads are outside Rust portable recipes' owned texture sets and require explicit frontend-relay release.
[Rendering commands](src/rendering/commands.rs) provide shaders, textures, program passes, effects, masks, and explicit readback.
On Windows D3D12, a prepare submission can place one native plugin operation between two GPU pass lists without readbacks. Declare shared program buffers with `nativeInterop: true` on first allocation. The host checks the active backend and plugin entry point before submitting the leading passes, then resolves the allocated buffers for the plugin call. It holds the compositor lock and orders all three steps on the same queue. The plugin retains resources used by queued work until it completes.
Headless returns opaque frame metadata, retaining the 256 KiB render/control JSON quota and prohibition on pixels in state/control responses.
Snapshot, apply, select-provider, execute-edit, undo-edit, redo-edit, and patch-bearing event-drain results instead use complete UTF-8 JSON bytes in `tauri::ipc::Response`; authored state may legitimately exceed the control quota. They serialize once without field dropping or cap increases. Native EngineError rejections remain structured; serialization failure is HostMessageInvalid even after a mutation commits (no rollback guarantee). Describe/open/list descriptors remain control JSON; pushed events already bypass the command quota. See the transport spec for frontend decoding and memory/delivery limits.
`gpu_render_frame` accepts an optional `independent` flag (preserving active main-frame non-persistent `ProgramResources` during auxiliary captures) and returns RGBA binary through a bounded `ReadbackRing` staging-buffer pool that releases the `RenderState` GPU mutex after queue submission and `map_async` registration before `device.poll(Wait)`; program readback uses the [RCR1 packet](src/rendering/readback_transport.rs).
Rendering, program submission, and frame-readback commands preserve code/message/textureId, runtime epoch, operation, and optional requestId in serializable errors; TS wraps them as Error with the same fields, compatible with string-only consumers. Epoch belongs to GPU runtime and does not fabricate decoder generation; missing-texture cannot be retried without publication evidence.
Development builds support explicit `gpu_texture_snapshot`, while production rejects enumeration. Each call returns at most 128 dimension/present-at-sample metadata entries; texture IDs return only SHA-256(requestId UTF-8 + NUL + ID UTF-8), never original IDs, paths, handles, or pixels. JS mappings are sampled separately and correlated by the same request key; both sides carry sample times without guaranteeing cross-IPC atomic consistency. Mapping-only does not prove native publication, and missing entries may reflect truncation. Diagnostic keys are not for identity resolution/persistence and do not prove strong cross-process anonymity.
Native decoding/GPU handles do not imply end-to-end zero-copy; the [frontend compositor](../src/shims/native-compositor.ts) consumes readback for presentation.
RenderRuntime.overlay currently initializes to None; surface-command existence does not prove real overlay presentation is available.

Issue #73 revises the Issue #47 presentation boundary: HWND/native overlay remains terminated, while Windows preview uses bounded GPU TextureStream slots into the existing WebGPU canvas instead of RGBA readback IPC. Native GPU-write completion precedes browser publication, and retired streams retain pending writes until safe release. Same-device frame descriptors move through an atomic ring; driver-private reference-only DPB surfaces are not sampleable outputs. Availability preflight rejects unsupported WebView runtimes, preserving a complete Public provider fallback. Correct visible images, color, menu/visibility behavior, resource release and measured copy counts remain acceptance conditions.
Odd canvas dimensions are drawn directly into an even-sized RGB allocation using the existing compositor's final output pass and original canvas viewport. This clears padding without scaling the image or adding a copy pass. The video processor input description, source/destination rectangles and NV12 allocation share equal, even extents; odd video-processing rectangles can otherwise truncate visible edge pixels on the target driver. Browser delivery copies only the original canvas extent. The converter/input-target caches match the padded allocation dimensions, and conversion errors include the input/output extents.
Windows publication queues manage cross-GPU texture leases; session resource release rejects resources still held by export targets.
`gpu_release_texture` accepts optional `retainImage` for cancelled native decode publications. It drains/discards pending ownership while keeping the existing compositor image/import cache for already prepared preview frames; conversion submission already retires planar source dependencies. Omission retains full texture removal; source/session teardown releases both image and imports without a compatibility copy or a second resource service.

## Native Plugins and Android

[plugins.rs](src/plugins.rs) resolves explicit/packaged/user plugin directories and returns manifest/entry/root descriptors only; it does not read or execute the module source. The frontend stages and imports source only when its lazy candidate loader runs. The host permits corresponding asset scopes, and discovery does not mean successful loading.
[native_plugins.rs](src/native_plugins.rs) checks ABI/capabilities, retains parsed static capability JSON per loaded plugin for synchronous host queries, and owns Library, stable HostContext, and GPU callbacks. On iOS, dynamic plugin loading resolves signed embedded `<App>.app/Frameworks/<stem>.framework/<stem>` binaries ahead of loose `.dylib` paths while retaining manifest identity from `plugin_directory/package.json`. On Android, staged runtime and plugin `.so` files are marked read-only (`0o444`) before `dlopen` to satisfy Android 14+ (`targetSdk >= 34`) W^X enforcement, with stale read-only copies cleared before restaging. Apple Metal and Android AHardwareBuffer `host_render_frame_to_gpu` callbacks propagate `texture_bridge::blit_to_texture` errors to the native encoder (releasing Android foreign AHardwareBuffer ownership before returning failure) instead of encoding unrendered surfaces.
JSON, raw binary, and base64 binary entries are separate; the binary ABI does not reinterpret opaque payloads as business JSON.
Synchronous/asynchronous native entries both run on blocking threads; owned inputs and registry keepalive can outlive the calling future.
NativeResultGuard uniquely owns output reclaim; completion callbacks take over context and still release returned buffers after waiter cancellation.
This depends on plugins honoring pending/exactly-once completion ABI; no generic timeout reclamation mechanism for never-completing calls was observed.
The optional independent `rimecut_telemetry_extension_v1` symbol is validated by its own version and kept alive by the existing Library; it must pair with a capabilities declaration such as `telemetryParser: {version: 1, brands: ["rimv"]}`. Brands are a nonempty, duplicate-free array of four-byte printable ASCII values; cross-plugin brand conflicts are rejected on load. This symbol and the Public `NativeTelemetryExtension` read-at adapter are the only telemetry DLL ABI; codec invoke commands do not pass OS handles, and private parsers are not statically linked.
[telemetry.rs](src/telemetry.rs) owns prepare/read entries for `media_extract_telemetry`. In an owned blocking worker the host opens a path or Android content descriptor and lends the same offset/length-bounded reader to the selected brand extension; library, source, and result release do not depend on JS waiter survival. ftyp brand selection must be unique; `requiredBrand` must exist in the source and have a loaded declaration; recognized rimv without a declaration also fails explicitly rather than downgrading to the standard parser. Without private-brand selection the Public standard parser is used.
Prepare returns endpoint summaries, complete sample counts, GPS bounds, timings, and an opaque cache token; the complete compact transport is stored in app cache. Cache keys include file identity, length, modification/change time, descriptor window, host/selected-plugin SHA-256, and capabilities. Hits still revalidate sources; extraction validates opened-handle and reopened identity before/after, publishing the manifest last; failure publishes no valid entry. Read validates source, parser signature, token, and range, returning at most 4 MiB per binary Response without rerunning the parser. Cache is a rebuildable performance layer with no eviction/total quota yet; manifests validate length, not transport-content digest, and resistance to external cache tampering is not claimed.
[Android IO](src/android_io.rs) reads through scoped descriptor offset/length, at most 16 MiB per segment, and supports bounded multi-chunk, absolute-offset (`x-output-position`), final-commit (`x-output-final`), and failure-cleanup (`x-output-abort`) writes in `android_write_export_buffer` while keeping single-shot writes backward-compatible; non-Android returns unsupported.
The [activity Rust entry](plugins/android-activity/src/lib.rs) connects the [mobile/JNI bridge](plugins/android-activity/src/mobile.rs) and [generation owner](plugins/android-activity/src/owner.rs).
The [Kotlin activity](plugins/android-activity/android/src/main/java/com/rimecut/androidactivity/RimecutAndroidActivityPlugin.kt) rejects old generations/duplicate picker callbacks.
[ActivityBridgeState](plugins/android-activity/android/src/main/java/com/rimecut/androidactivity/ActivityBridgeState.kt) manages URI grants, FD transfer, and export grant journals.
The consumer owns detached FDs; output retains provider descriptors, and finish/cancel completes URIs, deletes failed output, and releases grants.
Recovery may return ManualCleanupRequired; automatic repair of all content providers/process-death paths is not promised.

## Export and Failure Boundaries

The native resource materializer requests exact decoded pictures and retries only explicit native-frame-pending responses while a GOP advances through bounded compressed-packet capacity. Retries keep media alias and requested time unchanged, stop at the existing five-second native completion bound, and preserve terminal failures with texture/media context. A partial decode is flow control rather than export failure; exact demand must not succeed with an old held frame. Preview-only JavaScript retry cannot stand in for this Rust consumer. On Windows, the materializer drains pending publications after each decoded video texture and before offscreen nested-scene and direct session rendering so multi-video frames cannot overflow the eight-slot publication ring and nested scenes observe converted textures immediately. Multi-cut native exports track decoded video texture IDs per occurrence, closing inactive occurrences' decoders and calling `RenderState::release_textures` to forget permanent publication generations (`WindowsPublicationQueue::forget_texture`) and dispose runtime compositor images, planar imports and planar generation entries after each submitted frame and on terminal/session cleanup.

The [export driver](src/headless/export_driver.rs) binds immutable project/Provider/media context, delegating to core plans and shared scene builder, and rejects explicit bitrates above the 32-bit native codec protocol limit before sink startup. Windows imported export-target caches clear on `export_finish`, `export_cancel` (regardless of call outcome) and failed `export_feed_frame` calls so session resource release is never blocked by stale handles after an export error.
Job IDs are reserved before registration and reject concurrent duplicates; pool staging constrains directory/key and root containment. On iOS, `MediaSourceKind::ContentUri` native exports stage `AVAssetWriter` output to a temporary `.mp4`, commit the finished video to Photos via `export_save_to_photos`, and remove the staged file on finish or cancellation. When `headless_export_start` binds a WebView-owned `ExportAudioBridge` (`host_audio_channels`) and the loaded native codec reports `encode.audioMux == true`, the driver passes `"includeAudio": true` to `export_begin`, requests `ExportStep::AudioWindow` spans from the frontend via `rimecut:headless:export-audio:<jobId>`, validates the returned `RCA1` binary packet in `headless_complete_export_audio` ([export_audio.rs](src/headless/export_audio.rs)), and feeds interleaved `f32` PCM through `export_feed_audio_binary_v1`; when `encode.audioMux` is false or no host audio bridge is bound, audio exports return the `public-web` fallback diagnostic.
Native finalize checks actual nonempty output; audio/unsupported visual dependency paths fail explicitly or provide public-web fallback diagnostics.
Successful pool stages remain until frontend chunked OPFS commit and release; they are temporary export directories, not persistent media libraries.
Headless returns structured EngineError; plugins/IO mostly return String, and load status masks paths, so not every error has the same shape.

## Evidence and Pending Verification

[Headless parity](tests/headless_parity.rs) defines fixtures, quotas, fallback, and history-queue checks; module tests also cover owners, events, exports, and reclaim.
[Shared program passes](tests/shared_program_passes.rs) checks real GPU output/resource scopes: Windows requires D3D12, while other targets may skip without an adapter.
The [frontend runtime](../src/headless/runtime-engine.ts) and [native plugin bridge](../src/tauri/native-plugin.ts) are key IPC consumers.
Focused Windows x86_64 host unit and D3D12 hardware tests verify `export_driver` (including 32-bit bitrate bound rejection, per-frame multi-cut decoder/GPU texture retirement, >8-video-layer + nested-scene planar publication draining, and direct session rendering), `render_driver`, `windows_publication`, and `native_plugins` export-target cache clearing across terminal and failed-feed boundaries.
Other platform dynamic libraries/GPU interoperability, Android reconstruction/grant recovery, and asynchronous cancellation/navigation cleanup still need target-environment verification; full cross-platform teardown coverage is not claimed.

## Request-Correlated Readback and Windows Completion

The RGBA readback buffer returns the submitted request's pixels, including the first and last frame. Device polling is limited to five seconds, mapping errors propagate, and failed mappings are cancelled. The native-preview texture readback uses the actual texture format and validates dimensions.

Windows export completion is owned by the synchronous host render callback: it waits at most five seconds for the submitted blit and only then signals the borrowed completion event. There is no per-frame detached GPU waiter. GPU submission retains its textures if a bounded wait fails; the plugin owns and closes its completion event after callback return. This correctness change serializes host completion waiting; prior throughput claims do not apply.
