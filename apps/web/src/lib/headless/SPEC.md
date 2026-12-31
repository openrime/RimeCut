---
id: web-headless-adapter
type: submodule-design
status: draft
title: Browser Headless and Worker Execution Wiring
parent: web-app
depends-on: [package-api, core-wasm]
---

# Browser Headless and Worker Execution Wiring

Worker export injects one job-owned `CodecExportVideoCacheSession` (`VideoCache.createExportSession` imported directly from the Worker-local `../../services/video-cache/service` module rather than the main-thread `@/services/video-cache/service` Tauri router shim) into both resource ownership and frame evaluation. Source decoding stays independent from live preview, raw thumbnails and project covers. The Rust export controller continues to own job timing, acknowledgements and terminal results; the host cache owns decoder drain and retirement after each consumed frame.

## Ownership and Public Boundaries

This layer connects the [public Headless contract](../../../../../packages/api/src/headless/session.ts), owning browser Worker transport, resource adaptation, and export IO.
React/DOM is not part of the public session contract; this directory does not reimplement native relay or the Rust core.
[worker-host-engine.ts](worker-host-engine.ts) assembles `ProviderCatalog` and the reference engine through the explicit `@rimecut/api/headless/host` entry, alongside public fallback and edit/transaction/history WASM executors.
If any of the three canonical bindings is absent, startup is rejected rather than silently falling back to TypeScript editing algorithms.
The engine is a session factory; authority over documents, revisions, and Provider leases comes from the public engine contract.
Lifecycle states are created, initializing, ready, rendering, exporting, disposing, disposed: seven states, not the “five states” in old comments.

## Worker Transport and Host Relay

[runtime-engine.ts](runtime-engine.ts) creates a module Worker and returns an engine and a lease responsible for termination.
[headless.worker.ts](headless.worker.ts) coalesces initial initialization, installs handlers, starts the bridge-dependent panorama runtime, then processes the original request.
[worker-adapter.ts](worker-adapter.ts) provides handler options, Worker surface sessions, and engine-proxy interfaces; `WorkerSurfaceSession.setPlaybackState` ignores transitions once `this.disposed` is set so late playback updates cannot send `thumbnailPlayback` requests after session disposal. The structural surface-session guard lives in `worker-surface-session.ts` with type-only dependencies so playback and UI capability checks do not initialize Worker render/plugin runtimes. Pool/thumbnail recovery loads the storage service at the awaited recovery boundary, not during control-plane handshake. Worker export media/runtime snapshots live in the type-only-dependency `worker-export-context.ts` so registering frame runtimes does not import encoder/output/audio implementations. The page export audio factory loads its mixer only when requested. Export controller construction and revision/provider binding remain synchronous; required provider and bridge readiness are not deferred.
Request IDs correlate pending Promises; session events, export progress, tracking/pose, scope frames, panorama-sphere frames, and FPS are routed separately, not treated as command return values.
When an offscreen Worker preview render requests a Panorama Sphere capture, `worker-adapter.ts` initiates `PanoramaSphereCapture.draw` synchronously after `compositor.render` so borrowed preview textures are encoded and submitted in queue order, then returns the preview `render` response immediately while transferring completed `ImageBitmap` captures via `panorama-sphere-frame` messages to `subscribePanoramaSphereFrames`; unconsumed or post-dispose bitmaps are closed immediately.
Worker error/messageerror and any rejected bootstrap handshake reject all pending and future calls, dispose the Worker export-audio host, and terminate the failed Worker. Structured errors remain recognizable rather than flattened into causeless strings.
Successful delivery of a thumbnail response transfers bitmap-close responsibility to its waiter. Receivers directly close late thumbnail bitmaps with no waiter. See the [thumbnail spec](../../services/thumbnail-cache/SPEC.md) for per-cell backpressure, cancellation, and resumption.
After a WASM compositor trap notifies the host through Worker error, the host terminates that Worker and rejects all in-flight/future requests; reinitializing the same instance must not bypass invalidation. This handling does not imply full resource cleanup for every ordinary startup/transport error.
Native JSON/binary invoke runs through an injected main-thread executor; Web explicitly rejects when no bridge is installed. Binary `native-invoke-response` payloads owning a standalone `ArrayBuffer` (or full-buffer `ArrayBufferView`, excluding `SharedArrayBuffer` and partial subarray slices) transfer ownership zero-copy across `worker.postMessage` (covering `media_read_range`, `media_read_ranges`, `android_read_media_range`, and `read-texture-rgba`, with Tauri `postMessage`-fallback `number[]` range responses normalized once into an `ArrayBuffer` on Main).
Tauri [runtime-engine.ts](../../../../tauri/src/headless/runtime-engine.ts) and [relay-host.ts](../../../../tauri/src/headless/relay-host.ts) own MessagePort, native sessions, and output commits.
This layer consumes the engine exposed by relay; the same contract does not mean browsers own native GPU/file lifecycles.

## Session, Media, and Frame Resources

Worker panorama preparation reports GPU program support from the compositor. Providers can use GPU-backed source and rear textures even when a decoded stereo VideoFrame pair is unavailable for raw luma reads. `worker-panorama-runtime.ts` accepts `sourceFrame?: DecodedFrame | null` on `FrameInput`, forwards `ctx.sourceFrame` in `createWorkerPanoramaPrepare`, and resolves rear stereo samples in `buildWorkerPanoramaFrame` from `rearOverride`, then `input.sourceFrame.pairedRear` (returning `null` for explicit `sourceFrame: null` placeholders or `pairedRear: null` without consulting the global preview `videoCache`, and falling back to `runtime.getRearFrame` only when `sourceFrame` or `pairedRear` is omitted), so isolated `VideoCache.createExportSession` WebCodecs exports emit dual-fisheye stitch passes and forward `registerPrepareTexture` and `decodedStereoFrames`. `worker-panorama-runtime.ts` reads base clip parameters with `allowOutOfDomainSphere: true` and clamps per-frame evaluated projection parameters through `clampPanoramaProjection` (`clampSphereCamera`) while forwarding signed multi-turn `panorama.pan`/`tilt`/`roll` angles (including rotations beyond ±720°) verbatim so single-channel FOV keyframes and curve-overshot lens transitions render without failing `packDirectParams` or provider preparation.

[runtime-session-acquisition.ts](runtime-session-acquisition.ts) acquires lease, session, then media, publishing only after completion.
On cancellation/failure it disposes the unpublished session first and releases the lease in finally; publication transfers ownership to the caller.
The actual caller [editor-provider.tsx](../../components/providers/editor-provider.tsx) unbinds and cleans up in the same order.
Before session acquisition, editor-provider probes legacy video assets without stored codec metadata. The project-document adapter enriches only the decoded codec field of matching canonical media references; scene data, authored fields, and other metadata remain authoritative. A ProRes track selects the complete per-project codec/GPU pair: native Apple on macOS/iOS, public WebCodecs/TurboRes elsewhere. The setting preference is retained in user preferences and restored for projects without ProRes.
The handler tracks media references, surface/compositor, preview/tracking resources, and export jobs by session.
Surface attach/detach uses a serial lifecycle, and rendering queues per session, avoiding interleaving late attach with replacement/release. Offscreen `attachSurface` cancels and drains in-flight session thumbnail streams before replacing the Worker compositor, and `WorkerSession` records queued surface operations and in-flight provider switches/descriptor refreshes before invalidating thumbnails so `waitForThumbnailReady` and synchronous `startThumbnailStream` restarts wait for both queues to settle. Provider commands touching only decode/GPU runtime capabilities (`runtime.media.codec/v1` and `runtime.gpu.device/v1`) signal `preserveAtlas = true` so already-cached timeline atlases are retained across Native/Web decode switches while active Worker streams still drain before lease teardown. Because offscreen `"preview"` belongs exclusively to Web decode (`shouldUseWorkerPreviewForScene`), any stale pre-detach offscreen `"preview"` `render` or `warmUp` reaching the Worker after the Session's active codec lease switches to `"native"` short-circuits immediately (`frames: []` / `false`) without invoking `evaluateWorkerFrame` or spawning an orphaned `NativeProducer`, and detaching `"preview"` drains `releaseNativeProducers()` and clears Worker `videoCache` only when the Session's active codec provider is `"native"` and no offscreen surface, export job, or active tracking configuration remains (leaving WebCodecs pipelines intact during Web decode).
Closing a session cancels its jobs, waits for in-flight renders, drains scene resources, then releases compositor, media references, and session. Within a live Worker session, `worker-adapter.ts` caches the authoritative `ProjectDocument` snapshot keyed by `(revision.counter, revision.hash)` (coalescing concurrent initial fetches, updating directly from `status === "applied"` `executeEdit`/`undoEdit`/`redoEdit`/`apply`/`selectProvider` results without an extra `snapshot` roundtrip, ignoring same-revision async `project-patched` echoes while invalidating on strictly newer external `project-patched` events, and passing explicit `snapshot` requests straight through) so steady-state preview `render` frames issue zero `headless_snapshot` IPC calls.
[media-source-adapter.ts](media-source-adapter.ts) maps files to project/media pool locators; native paths/content URIs pass through descriptors, and `mediaAssetToRenderSourceDescriptor` omits heavy `telemetry` payloads (`gyro`, `panoramic`, `gps`) for memoized `PreviewCanvas` render requests whose session metadata is already synchronized via `openMedia`/`updateMediaMetadata`.
updateMediaMetadata updates portable metadata on open sources without reopening decoders; native relay forwards to the host Session, and the worker synchronizes its asset and releases old gyro sessions when gyro/telemetry readiness identity changes. telemetryStatus, telemetryFingerprint, telemetryError are portable metadata; source updates/deletions invalidate corresponding gauge snapshots and in-flight reads.
Document envelopes differ from source resources; storage rename/fork in [project-document-bundle.ts](project-document-bundle.ts) still calls canonical WASM.

## Worker Scope Execution

`worker-scope-controller.ts` schedules scope capture from real preview submissions in the existing Render Worker. Configure carries enabled/generation/kindsMask; controller-local epochs invalidate pending results when configuration changes. Revision/time deduplication, one in-flight capture and one unacknowledged bitmap bound work without retaining or queuing borrowed frames. The initial ceiling is 20 Hz, reduced to 15 then 10 Hz after capture latency exceeds 50 ms; this measures asynchronous end-to-end latency, not GPU execution time.
`worker-compositor.ts` arms one preview render before submission, then captures the independent scope atlas surface after that render. Rust shares the compositor device, prefers the declared ERP tap or otherwise the logical output, and skips unavailable declared taps. GPU statistics/rendering have no explicit pixel readback or CPU analysis; immediate `createImageBitmap` completes the serialized capture before another job. No browser-internal zero-copy guarantee is made.
If GPU arming is unavailable, legacy readback and `analyzeScope` execute only in this Worker, using 160×160 input at no more than 5 Hz. Analysis/drawing exceeding 12 ms suspends subsequent CPU fallback for the compositor instance. Main has no analysis path.
`scope-frame` events transfer one 960×320 ImageBitmap atlas (Parade/Overlay/Vectorscope), tagged with session/surface, resourceEpoch, generation, sequence and source identity. Successful delivery transfers close responsibility; absent/disposed presentation owners close and acknowledge, and Main closes/acknowledges after drawing or rejecting stale delivery. Only matching generation/sequence acknowledgements clear controller backpressure. Resource epochs distinguish controller instances; configuration epochs suppress late asynchronous capture, closing its bitmap rather than publishing it.
Disable starts drain/release, while surface replacement/session disposal await controller disposal before releasing the compositor. Capture and immediate bitmap jobs drain before scope GPU/readback resources are released; the shared device is not destroyed. Background capture/reporting errors are isolated from preview, and publish failure closes the untransferred bitmap. These contracts describe Web Worker execution, not migration of the native legacy branch.
Scope service/controller, adapter and scope-arming tests are inspection entries, not evidence of browser UI correctness or measured performance; kernel GPU tests and WASM compilation alone cannot establish either.

## Explicit Project Files

`project-file` performs Rust/WASM `.rimp` serialization on a Session snapshot matching the current project, without embedding source media bytes. UI export options pass unchanged through managers: when location information is included, actual sources are obtained from current assets by canonical mediaId, enriching only the export snapshot with source and identity hints rather than silently guessing paths through storage. Offline references retain saved locators; absence of both online asset and locator fails explicitly. Disabling the option lets Rust strip sources without changing Session or timeline. `project-file-import` uses Rust fork for new project identity, preserves the canonical bundle, and creates existing-editor scene/settings projections without adding an old IndexedDB migration chain. The editor projects only supported scene payloads while unknown-owner data remains in the bundle.

Storage and Tauri aliases own file IO; media relinking only saves project-scoped local resources and opens Session sources, without changing scene times or mediaId. When external media sources are unavailable on disk during project restoration or undo/redo resource transitions (`mediaInputSourceAdapter.isSourceAvailable`), `MediaManager` records them in `getOfflineAssets()` rather than opening missing descriptors in `acquireRuntimeSession` or `prepareMediaResources`, `projectToHeadlessDocument` and `relinkProjectMedia` preserve their canonical `ProjectDocument.media` entries even before a legacy project saves its first `headlessDocumentBundle`, and `EditorHeader` exposes the `project_file.relink` menu action whenever missing media exists. Native locators from project files are not permission grants: Tauri must collect confirmation once from the user per import and verify readability through the existing host source adapter; Web does not authorize native locators. Pool references are reused only when locator exactly matches project/media ID, stored metadata agrees, and export SHA-256 matches resource bytes; other cases remain offline. Recovery failures are independent per item, and media bytes are not written into `.rimp`.

## Portable and Explicit Pixel Boundaries

Synchronous conversion in [portable-frame.ts](portable-frame.ts) permits only data such as native handles, asset paths, drawing recipes, and LUTs. Unrepresentable host bitmaps fail explicitly; Canvas/pixel arrays are not inserted into JSON render payloads.
Asynchronous materialize uses an injected uploader for readback/binary upload at an explicit CPU→native boundary, then rewrites frame references to texture IDs. The Worker uploader caches by content hash/source identity; failure releases newly created textures and finalization evicts old ones.
Worker-owned portable texture uploads are released by the host relay at Session disposal. The Web host has no native texture scope disposer.

## Export Responsibilities and Error Terminal States

[worker-exporter.ts](worker-exporter.ts) synchronously constructs Rust ExportJobController, binding revision/actual Providers before host IO.
Runtime fallback enters only the execution snapshot, not authored Provider pins.
The Rust controller determines initialize/drain/complete, progress, and terminal state; TypeScript handles frame preparation, audio, encoder, streaming output, and OPFS.
Web Worker accepts `pool` destinations with `directory/key` locator on Browser Web (streaming directly into `OPFS/<directory>/<key>`, or directly into a forwarded `FileSystemFileHandle` registered through `picked-export-handles.ts`), while Tauri's `@/lib/export/streaming-output` shim (`native-streaming-output.ts`) routes `native-path`, `app-container-path`, and `content-uri` destinations over the Worker `host-export-sink` raw binary bridge into the shared Rust `AtomicFileOutput` / `android_write_export_buffer` sink.
The handler rejects duplicate active jobIds, preventing replacement of the original job's cancellation/result ownership. During Worker export execution, `worker-adapter.ts` retains the exported scene's `collectSceneVideoInstances` inventory under a job-scoped `WorkerMediaSource.retainTimelineInstances` lease—unioning export occurrences with any active preview occurrences without overwriting or evicting live preview pipelines (including when exporting non-active or zero-video scenes) and releasing the scope in `finally` after `HostSceneResources` `releaseSourceOwner` teardown—while standalone CLI `export-page.ts` synchronizes `collectSceneVideoInstances` onto its `WorkerMediaSource` before attaching `videoCache` and clears `videoCache` on completion so overlapping clips of one `mediaId` never collapse onto a shared bare-`mediaId` decoder.
Export AbortSignal remains on the main thread and becomes cancellation messages; cancel waits for the same result, without structured-cloning the signal.
Failure/cancellation cleans partial resources and attempts deletion of uncommitted output; cleanup exceptions do not overwrite Rust terminal state. Audio is adapted through the export-audio/worker-export-audio bridge.

## Evidence and Open Scope

All items below are reading evidence; tests were not run in this review and do not represent cross-platform real-media verification.
- [runtime-session-acquisition.test.ts](runtime-session-acquisition.test.ts): late sessions are not published; lease release is awaited despite release failure.
- [worker-adapter.test.ts](worker-adapter.test.ts): startup errors, surface replacement, dispose, relay error codes, export cancellation, and asynchronous `panorama-sphere-frame` Worker capture/subscription entry points using an explicitly injected `panoramaProviderModule` without relying on ambient global provider initialization.
- [worker-host-engine.test.ts](worker-host-engine.test.ts): canonical edit, atomic transaction, and history replay wiring entry points.
- [portable-frame-materialize.test.ts](__tests__/portable-frame-materialize.test.ts): binary upload, caching, failure release, and scope cleanup.
- [worker-exporter.test.ts](worker-exporter.test.ts): pool restrictions, initialization failure, early cancellation, revision binding, and terminal-state consistency.

The handler's synchronous cleanup function only starts some asynchronous release, without guaranteeing all sessions/jobs have drained; dispose sessions before releasing the lease.
Web leases terminate directly, including on startup-handshake failure; full resource teardown after a crash is not promised.

## Preview Telemetry and Presentation Feedback

Preview attachment creates a `previewSessionId` used only for telemetry. The
shared host snapshots it at prepare start and forwards it with the actual
surface scope, occurrence, submission index and decoded PTS to provider frame
contexts and presented source observations. The overlay requires an exact match
on all five fields; the UI's logical `preview` name is not the provider's
`__scene:...` resource scope. Retiring an attachment clears only its samples.
Overlay visibility never gates capture, solving, temporal commit or telemetry.
Presented frame identities stay current in a ref while the overlay is hidden;
only the visible overlay publishes them to React state. Enabling it snapshots
the current frame before paint, including when preview playback is paused.

Both main-thread and Worker preview paths report failed/dropped presentations
as `presented: false` before releasing the prepared frame. This settles provider
history barriers without promoting an unpresented candidate. Errors still
propagate; stale callbacks never cancel another pending frame.

The [preview render gate](../../services/renderer/preview-render-gate.ts) keeps
one render in flight per renderer. Surface reattachment invalidates presentation
but lets the old task release its own slot after draining. Renderer replacement
resets the gate; a late or repeated completion cannot release a newer task.
