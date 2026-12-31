---
id: tauri-headless-transport
type: submodule-design
status: draft
title: Tauri Headless Frontend Transport
parent: tauri-host
depends-on: [web-headless-adapter, tauri-native-runtime, package-api]
---

# Tauri Headless Frontend Transport

## Purpose and Non-Goals

This directory connects the public Headless contract to Tauri IPC and provides a main-thread relay for the shared Worker.
Project, edit-history, and transaction semantics belong to the public core; this directory does not duplicate the editor, timeline, or Provider algorithms.
The contract is defined by the [public session interface](../../../../packages/api/src/headless/session.ts), which has seven lifecycle states.
See the [Tauri spec](../../SPEC.md) for host-wide boundaries and the [runtime spec](../../src-tauri/SPEC.md) for native resources.

## Execution Entry Points and Transport

- [runtime-engine.ts](runtime-engine.ts) creates the Worker, MessageChannel, native engine, and relay host.
- The Worker does not access `__TAURI_INTERNALS__` directly; the main-thread executor performs JSON/binary plugin calls.
- [tauri-headless.worker.ts](tauri-headless.worker.ts) installs shared runtime setup first, then installs the handler and gyro/panorama wiring.
- Worker bootstrap and subsequent requests share an initialization Promise; failures return `host-init-failed` to requests.
- [tauri-relay-engine.ts](tauri-relay-engine.ts) matches responses using incrementing request IDs and dispatches session events and export progress.
- [relay-host.ts](relay-host.ts) owns the real session/job; a Worker job is only a proxy for that same task and does not start a separate export.
- [tauri-engine.ts](tauri-engine.ts) exposes a synchronous capability list after discovery and calls `headless_*` with camelCase parameters.
- The unused direct Worker invoke/listen factory and its Vite alias are removed; Worker execution uses the relay path, while `tauri-engine.ts` remains the main-thread native adapter.

## State, Events, and Providers

Events are pushed over `rimecut:headless:session:<id>`; the adapter listens on demand rather than polling session events with a timer.
When listeners have been registered, apply/edit/undo/redo and other operations wait for registration to complete, preventing a commit from preceding the listener.
The direct adapter ignores patches/results with stale revisions; edits update the revision and do not let a document pin overwrite live providers.
After a successful Provider change, `describe` refreshes the actual lease identity; refresh failure is explicit and must not masquerade as an uncommitted change.
The relay also refreshes the Provider descriptor. It ignores `project-patched` events and applied command results whose revision counter is not greater than the current mirror, preventing stale/non-monotonic updates from regressing descriptor state.
[provider-runtime.ts](provider-runtime.ts) normalizes historical identities, prioritizing project pins, then user preferences, and finally filling gaps with deferred computed requirements.
When a requested Provider is unavailable natively, the complete public runtime is selected before open; this is not partial mixing after an edit failure.
Before session acquisition, media descriptors carrying a ProRes codec marker force one project-wide compatible decode pair: Apple uses its native codec/Metal pair, while non-Apple hosts use the complete Public Web codec/GPU pair. The pair override preserves unrelated providers and ignores the saved codec preference only for ProRes-containing projects. Native media import and reopen probing retain the video FourCC in portable media metadata; legacy metadata is probed before the project session opens.
Web codec routing fills only an unlocked or already Web half-pair of codec/GPU, without overwriting native pins, config, or extension fields.
A non-LK tracking model is included in preflight only when active markers/regions exist and a Provider can be resolved; this is not a scan for arbitrary plugin requirements.
The native-surface capability is always filtered at present: no native overlay has been created, so the Worker continues to use an offscreen canvas.

**Confirmed decision (Issue #47):** offscreen canvas with readback is the formal Tauri preview path; the native surface/HWND overlay goal is **terminated** and is no longer a pending requirement. The native surface capability and versioned attach/render/detach originally planned are no longer contract blockers. However, the original acceptance intent covering menu coexistence and performance must be restated and tested against the current offscreen path; terminating the goal does not mean those constraints are resolved. SIGINT cancellation, close/EOF draining, and resource-cycle gates are unaffected and remain incomplete.

The runtime's capability filter covers the common Tauri Worker route. Preview attaches and renders only an offscreen Worker surface or its main-thread CanvasRenderer fallback. Lower-level direct Session and unfiltered Worker surface contracts remain outside the editor Preview route.
Native texture IDs are opaque host GPU handles, not portable pixels. The WASM compositor rejects `native-texture` descriptors; this SPEC makes no claim that opaque native-texture payloads can fall back through WASM.

Native main-thread preview implements the shared PlaybackManager clock contract, including `isPipelineEos`. It reports exhaustion only when the same occurrence owns a held or prefetched decoded picture whose presentation interval reaches the opened media duration. A different capture occurrence or a released session cannot release that clock. Source close drains started decode and retires both alternating host outputs before closing the native decoder. A stream error requests the existing registry's complete Public codec/GPU transaction; the local WASM compositor must never receive opaque native texture IDs.


## Resource Ownership and Shutdown

The runtime lease owns the Worker/port/in-flight dispatch; the host owns the session, subscriptions, export, and Worker-uploaded textures. The relay owns worker upload IDs until Session disposal; export remains a separate driver path.
Session dispose cancels export, waits for started delivery, releases uploads, then releases the native session and subscriptions.
Runtime dispose rejects new dispatch, cleans up the host, waits for recorded calls, then requests Worker shutdown; it still terminates after a 5-second timeout.
Relay close rejects pending requests and cleans up local mirrors; it does not itself mean native session draining is complete.

## Export Commit and Errors

The direct adapter polls progress while nonterminal; `start`/`result` determine terminal state, and a transient progress failure does not override the result.
When `encoderConfig.includeAudio === true`, `encoderConfig.backend` is neither `"web"` nor `"org.rimecut.web-codec"`, and either the selected `binding === "native"` codec backend advertises `encode.available === true && encode.audioMux === true` or the request explicitly specifies a concrete native provider ID or generic `"native"` override (excluding backends known to report `encode.audioMux === false`), [native-export-audio.ts](native-export-audio.ts) opens a job-scoped `createPageExportAudioSource` mixer against the captured invocation document and media descriptors (`resolveExportMediaAssets` merging document media metadata and source telemetry), subscribes to WebView-targeted `rimecut:headless:export-audio:<jobId>` requests, encodes planar `Float32Array` renders into little-endian interleaved `RCA1` binary packets via `headless_complete_export_audio` (or reports `x-audio-error`), forwards `hostAudioChannels` on `headless_export_start`, and disposes the mixer and listener on completion, cancellation, or fallback.
When `encoderConfig.backend` is neither `"web"` nor `"org.rimecut.web-codec"` on a native-capable host, [native-export-frame.ts](native-export-frame.ts) (`createTauriExportFrameBridge`) binds a job-scoped host-GPU frame preparation bridge (`hostFrameBridge: true`) subscribed to WebView-targeted `rimecut:headless:export-frame:<jobId>` events, forwards `request.encoderConfig?.backend` from `TauriHeadlessSession` into `exportFrameBridge.open(...)`, injects `NativeCompositor` directly into `HostSceneResources` (`compositor: nativeCompositor`, without mutating global `compositorHost`), resolves that exact export job's requested codec provider (`resolveExportCodecBackend`, honoring explicit per-job provider overrides ahead of project document pins and the unified `CodecBackendRouter` selection, resolving generic `"native"` requests against the discovered `binding === "native"` catalog when the session/document is Web-selected without arbitrary fallback for explicit or unset requests, surfacing `resolvedBackendId` on the frame lease and `resolveBackend` so `TauriHeadlessSession` forwards the exact concrete `providerId` to `headless_export_start`, and failing diagnostically when the requested provider is unregistered or omits `services.createExportVideoCache`) to acquire its provider-owned `services.createExportVideoCache({ jobId })` (`CodecExportVideoCacheSession`, removing `NativeExportVideoCache` from Public `apps/tauri` so exact full-resolution dual-track decode, retry backpressure, and per-cut texture-before-session retirement live inside each codec provider), uploads non-portable pixel-mask mattes through `gpu_upload_texture_bin`, completes via `headless_complete_export_frame`, serializes incoming export frame events so `dispatchFramePresentedAsync(prev, true)` (forwarding that frame's `native-texture` descriptors to `nativeCompositor.runProgramPasses`) and `prev.release()` run for frame `N - 1` when frame `N` arrives strictly after Rust submits `feed(N - 1)` and before frame `N` overwrites or retires its native GPU textures, settles any trailing prepared frame with `presented: false` before teardown, and disposes the provider export cache session on completion, cancellation, or error.
Only diagnostics with `detail.fallback = public-web` enter the [public export fallback](public-export-fallback.ts).
Fallback is bound to the document/media sources at invocation time; a revision mismatch fails rather than replacing them with a newer project.
A successful explicit `pool` stage is marked as staging (the public fallback has already written to OPFS and is not staged a second time), whereas editor/Agent exports prepared through `prepareRendererExportTarget` (`native-streaming-output.ts`) target `native-path`, `content-uri`, or an app-owned `app-container-path` delivery stage (`headless_prepare_export_stage_path`) shared by both Native and WebCodecs (`host-export-sink` -> `export_write_file_buffer` / `android_write_export_buffer`), avoiding any `stage -> OPFS` copy and committing staged default exports directly in Rust via `headless_deliver_staged_export`.
[pool-commit.ts](pool-commit.ts) validates directory/key, positive safe-integer length, and file size, with a maximum of 16 MiB per chunk.
It writes OPFS chunk by chunk, closes, then reads back by length to confirm; relay does not publish pool success to the Worker until completion.
Commit failure becomes `export-failed`; it attempts abort/remove, and stage release is best-effort, with the native session boundary able to clean up again.

## Evidence and Known Limitations

- [Adapter tests](tauri-engine.test.ts), [event tests](tauri-engine-events.test.ts), and [replay tests](tauri-engine-replay.test.ts): wire protocol, listeners, revisions, and live Providers.
- [Provider tests](provider-runtime.test.ts), [relay tests](tauri-relay-engine.test.ts): preflight, pin priority, and proxy shutdown.
- [Export tests](tauri-engine-export.test.ts), [relay export tests](tauri-relay-engine.export.test.ts), and [pool tests](pool-commit.test.ts): fallback, cancellation, commit failure, and chunking.
- The [shared Worker consumer](../../../web/src/lib/headless/worker-adapter.ts) and [native compositor](../shims/native-compositor.ts) are key wiring evidence.

These are source/test-definition evidence, not results from this run; this document was added without running builds or tests.
It does not yet demonstrate that every AbortSignal behavior across IPC, monotonicity under out-of-order relay events, or asynchronous teardown races is covered.
OPFS length checking is not a content hash or power-loss transaction guarantee; real media, platform compatibility, and resource reclamation during shutdown still require target-environment verification.

## Bulk Authored-State Transport (Issue #53)

Snapshot, apply, select-provider, execute-edit, undo-edit, redo-edit, and fallback
`headless_drain_events` responses serialize their complete existing JSON shapes
as UTF-8 bytes in `tauri::ipc::Response`, not Tauri's JSON response envelope.
The adapter decodes ArrayBuffer, Uint8Array views (respecting offset/length),
and Tauri 2.11.5 custom-protocol-to-postMessage fallback plain byte arrays for
these commands only. Numeric array candidates must contain only integer bytes
0–255 before conversion (no coercion/wrapping); malformed UTF-8/JSON rejects.
Injected objects and object/event arrays remain supported, including ambiguous
empty arrays, which are preserved rather than interpreted as zero-length JSON.
Real direct-IPC UI probes decode in the browser realm before returning evidence
through WebDriver using a test-owned shared helper, without importing app source. Export's
captured fallback snapshot uses the same decoder. No document/patch/history or
extension fields are omitted or compacted to fit a transport threshold.
Malformed UTF-8/JSON rejects; native EngineError rejections and failed result
envelopes remain unchanged. Successful results still update descriptor revisions.

The 256 KiB render/control metadata quota and pixel prohibition remain unchanged;
authored state size is not a pixel detector. A committed mutation is no longer
reported as a quota transport failure merely because its result exceeds 256 KiB.
Serialization failures remain HostMessageInvalid and do not roll back an already
committed mutation. Binary responses still allocate complete JSON bytes; this is
not streaming, a memory quota, or a delivery/rollback guarantee.

`describe`/open/list-session descriptors contain identity/revision/provider
resolution, not project documents or patches, and keep their existing control
transport. Pushed session events already emit complete JSON without the 256 KiB
command guard; only the patch-bearing fallback drain needed binary responses.
Event delivery, bounded fallback queue behavior, and lack of automatic drain are
unchanged. Regression definitions in `tauri-engine-state.test.ts` and native
module tests are unverified locally (remote CI only).

## Worker Provider Lifecycle Bridge

Direct desktop Vite builds resolve a concrete host platform when TAURI_ENV_PLATFORM is absent or empty, while explicit Tauri cross-compilation targets remain authoritative. The same platform reaches main and Worker factories, preserving exact runtime descriptor identity with the native catalog. Mismatched descriptors still fail with provider/platform diagnostics; no compatibility check is weakened.

Worker tracking factories publish their complete data-only ProviderDefinitionDescriptor
(capabilityVersion, priority and platforms included) before initialization. The same
native ProviderCatalog performs resolution and the same ProviderLease protocol awaits
Worker acquire/activate/drain/deactivate/dispose; this is not a second selector or a
whole-runtime fallback. The Worker binds actual active implementations to the relay
session, with independent per-session cleanup and candidate/active identity tracking.
The relay's capability list describes this combined native-session/Worker execution
host: native capabilities plus configured Worker factory descriptors, not fabricated
native-process providers. The Worker host filters both its published descriptors
and acquisition lookup by the actual platform; a foreign-platform factory cannot
make preflight claim availability or execute through a forged lifecycle request.
The shared Worker handshake reads that list before the
outer provider-aware preflight is constructed. Persisted tracking pins therefore
remain on this same session path; acquisition still validates through the native
catalog and never bypasses compatibility or factory registration.

Registration batches are atomic in the native catalog, and identical descriptors may
be registered by multiple WebViews. Registration failure does not bind a dispatcher;
frontend failure releases its listener and disposes the opened session. Completion
requires both WebView ownership and the matching pending request's session; a wrong
session cannot consume the ID. Pending IDs are removed on dispatch error, cancellation,
completion or unbind. There is no invented lifecycle timeout: completion or session
unbind resolves outstanding calls. Navigation unbinds before awaiting native cleanup.

The main-thread listener unwraps the Tauri payload and forwards a Worker MessageEvent.
Provider events use an explicit Webview target on both listen and emit, rather than
broadcasting requests; relay completions remain dispatchable while shutdown drains
native session disposal. Worker cleanup waits for accepted lifecycle operations.

Evidence: worker-provider-host.test.ts and worker-provider-bridge.test.ts cover actual
Worker factory leases, relay completion reentrancy, session isolation and teardown;
native worker_provider.rs tests cover catalog forwarding, atomic registration,
foreign completions, cancellation and disconnect cleanup. These mock/transport tests
are not a real WebView/GPU/plugin acceptance run.

### Open-time reservation

The relay subscribes a nonce-named WebView-targeted Worker channel before invoking
native open, carrying the complete descriptors with that open. The concrete Rust
engine's hidden prepare hook exposes its generated identity before catalog acquire
(no public HeadlessEngine contract change and no caller-chosen identity). Native
open registers that identity under the captured WebView generation, registers the
same catalog factories, and binds the dispatcher before initialization. Completion
requests therefore work before the session is published READY. A Worker acquire
while open is pending creates the per-session lease state; the returned RelaySession
binds that same state rather than replacing it. Authored pins are never removed.
Failed native opens unbind and revoke ownership; navigation also unbinds reservations.
For each failed open, the relay requests disposal of only that open's provisional
Worker sessions and waits for a matching cleanup request ID and session ID receipt
before rejecting open and releasing its listener. Cleanup waits for queued lifecycle
operations; cleanup failure is returned together with the original open failure.
Cleanup receipts remain dispatchable during shutdown and do not cross native IPC.
The non-Worker direct open retains its original path.

## Native Presentation and Runtime Leases

### Required native frame transport boundary (Issue #73 revision)

The user requires the existing Web UI and WebGPU compositor to remain usable without per-frame CPU transport. The only permitted frame-data copy is one native-GPU-to-WebGPU transfer at the render boundary. Decode, inference, effects and native composition must reuse compatible same-device resources and explicit leases rather than introducing staging copies, CPU readback, RGBA IPC or repeated browser uploads. Rendering/compute kernels that produce a new semantic output are distinct from resource transport; intermediate compatibility copies are not permitted.

This is an acceptance requirement, not a claim about the current implementation described below. Audit the decoder's existing NV12 staging/plane publication and every presentation conversion as well as newly introduced transport. A candidate WebView2 texture/video API must demonstrate its actual copy chain, GPU synchronization, frame identity, retirement and disposal before adoption. Encoded-video or shared-CPU-buffer detours do not satisfy this requirement. HWND presentation is paused while an in-WebView GPU handoff is investigated. No implementation is accepted merely because an API accepts a native resource or reports a high frame rate.

Windows realtime native preview uses Public's existing CanvasRenderer, compositorHost and native cache/compositor adapter. Same-device decoded outputs enter the fixed native descriptor ring; native composition renders directly into its compatible SDR presentation target. A three-slot WebView2 TextureStream provides GPU-backed VideoFrames for one copy into the existing WebGPU canvas. GPU-write query completion, polled by one bounded stream task on the owning UI thread, precedes shared-mutex release and browser publication. Slots reserved by pending native writes cannot be acquired twice even if TextureStream still lists them as available. Browser frames close only after their WebGPU copy completes. Preview composition follows the project canvas resolution up to a 4096px maximum dimension (matching WebCodecs across 1080p–4K projects instead of downscaling to the displayed CSS viewport before NV12 4:2:0 conversion, while bounding >4K frames such as 8K to even dimensions <=4096px); original source dimensions remain intact. Web retains the Worker compositor, without restoring HWND overlays. Experimental API availability and a measured browser/driver copy chain remain acceptance gates.

Native cache feedback reports the Rust-owned decoded interval frontier for the same media/instance owner. Continuous playback is nonblocking with one pending decode per owner, and native packet submission limits each chase to available ring slots before mutating the DPB. Backpressure therefore holds a real picture and cannot fail halfway through an unbounded catch-up walk.

Paused sampling, scrubbing and a cancelled timeline seek request `exact` through the existing `media_decode_frame` protocol. The optional flag defaults off for existing clients. An exact target can fill the bounded packet ring across retries without leasing intermediate pictures; the cache keeps one operation per owner, retries only the explicit native-frame-pending result under a deadline, and leaves ordinary playback nonblocking. A separate seek revision invalidates cancelled results while retaining their pending owner gate through publication retirement; a newer decode must not reuse an obsolete result's slot before cleanup. Capture thumbnails retain their independent decoder path. The schema's Windows frame-request declaration has no active handler and is not used as a second scheduler.
Late cancelled results and unconsumed lookahead retire through the existing texture-release command with `retainImage`, under the owner's pending gate. This returns the decoder's lease without deleting an image an older prepared frame may still reference; ordinary source/session disposal performs full removal. Dropping lookahead metadata alone is insufficient because its unpublished consumer dependency can otherwise stall the next seek.
This also applies to a repeated/nonadvancing lookahead result: retire its unused output while leaving the currently held identities intact. Windows playback requests the next output with optional `sequential` demand after initial positioning. Camera tracks are assumed strictly frame-locked and paired by output ordinal. A decoder under packet/submission backpressure reports pending instead of returning its held picture as successful next output; the same bounded owner operation retries only that eye while retaining the completed mate. Commit both results atomically, with no runtime eye-PTS comparison, alignment seek, or catch-up discard. Timestamps remain timeline metadata, not a stereo synchronization mechanism. Behavior regressions cover delayed rear output without resubmitting the front, ordered pairing with differing timing metadata, and unused lookahead retirement.
Retiring a publication before import still uses the graphics queue captured at its admission. CPU readiness may follow successful enqueue of that completion, but consumer fence completion itself is always ordered by the GPU queue, including discard. An older queued signal cannot rewind a newer discarded value and permanently block subsequent native decode.
Conversion submission is the last decoder-allocation read and immediately queues its retirement. Subsequent prepare passes and scene presentation read the retained compositor image, so neither may delay producer readiness. This prevents the next-pair capture from waiting for current-frame presentation while current-frame preparation awaits that capture. No separate ready-source lease pool remains.
The TextureStream presenter owns physical canvas dimensions. Repeated compositor initialization updates requested source geometry but leaves the presenter's current canvas allocation intact, preventing prepare from resizing or clearing it before the browser copy settles. The RGBA fallback retains its existing initialization sizing.
The shared scene host carries its immutable source sample and paired rear through both preparation and projection. Cancelling buffered lookahead retires front and rear with retainImage, and holds the pending owner gate until both releases settle before a later exact request starts. Source conversion's earlier retirement does not remove this complete-pair cleanup responsibility.
The shared renderer's `getNextNativePreviewPair` capture hook consumes that same cached lookahead and pending owner gate. Its ordered-playback abort signal scopes the native stereo clock; it does not allocate an independent capture decoder or prefetch queue. A ready pair remains buffered until timeline sampling consumes it, and source/session teardown clears its ordered clock metadata.

The cache's single owner operation can overlap the current conversion IPC response with one successor pair's decode, within the existing FIFO depth and native submission/fence backpressure. Both publishing and successor pairs reserve capacity; depth one stays serial. Pair publication remains ordered, while ordered capture can consume a ready head before that operation finishes its successor. Cancellation, conversion failure and owner teardown drain started decode and retire both eyes before later exact decode or close. This is host admission overlap, not a new native decode scheduler or a verified FPS claim.

Realtime native preview uses Public's existing CanvasRenderer, compositorHost and native cache/compositor adapter. Source textures stay on the host GPU through composition; the established presenter reads back the composed, preview-scaled output. The Web codec retains the Worker compositor. No full-resolution source-frame RGBA roundtrip is used for realtime native preview, and no HWND overlay is restored.

Explicit native Worker frame requests can materialize a published texture through gpu_read_texture_rgba into a real RGBA VideoFrame, transferring standalone `ArrayBuffer` and full-buffer typed-array views zero-copy on `native-invoke-response`. This on-demand boundary includes GPU-to-CPU readback, binary IPC and browser upload; it is not the realtime route or a zero-copy/speed claim. Native texture IDs remain rejected by WASM. Local native-path, app-container-path and Android `content-uri` identities survive Worker asset-URL preparation; the host decodes the locator and grants local/descriptor access at media_open, while `NativeProducer` forwards `exact`/`sequential` decode hints, retries `native-frame-pending:` under request-generation preemption, and records fulfilled dual-track texture IDs via `Promise.allSettled` before propagating partial eye failures. Host-prepared native exports (`ExportFrameBridge`) instead advance exact full-resolution clip decoders on the host GPU through single-IPC `headless_export_decode_frame` (which retries `native-frame-pending:` and drains Windows publications inside Rust without WebView timer polling). Unsupported source/adapter combinations produce native-preview-unavailable.

Codec/GPU host-managed leases forward lifecycle over the session Worker bridge. Main owns native backend cache/compositor hooks through `HostRuntimeLeaseController` (`host-runtime-lease-controller.ts`), tracking reservations and active leases by `(sessionId, leaseId, leaseGeneration)` with live `CodecBackendRouter` decode `epoch` forwarding, activating a candidate backend strictly before replacing the live active lease (so failed candidate activation never orphans prior lease ownership), releasing provisional reservations on failed `openSession` and `disposeSession` cleanup, and supplying the discovered `providerId -> nativePluginId` mapping (`nativeCodecPlugins`) to Worker bootstrap (also translating `providerId` to `nativePluginId` in main-thread `nativeInvoke` and `NativePluginRegistry::invoke_raw_owned`); Worker leases register each advertised codec provider's `nativePluginId`, activate `setVideoCacheDecodeBackend("native", nativePluginId)` plus `setActiveNativeVideoPluginId(nativePluginId)` so third-party Worker `NativeProducer` pipelines invoke their own native plugin across `media_open`, `media_decode_frame`, and `media_close`, and drain `NativeProducer` operations and cache resources on deactivation. Runtime singletons reject competing sessions; lease IDs and producer UUID generations prevent retired cleanup from touching replacements. Frame decode plus materialization is serialized per producer; teardown awaits in-flight open/decode/readback before closing its media alias.

Ordinary Session deactivation and Native-to-WebCodecs decode switches also quiesce `NativeCompositor` (`drainPreviewSession` draining in-flight `directQueue` / `inFlightOps` renders, clearing stale `nativeTextureIds`, blocking trailing main-thread `render` / `renderLastFrame` calls while the router has not yet confirmed `"web"`, and suppressing false preview-failure recovery toasts) and drain the Worker before main-thread `videoCache.releaseAll({ suspend: true })` deletes native preview texture slots (`video:...:frame:0..4`). The backend releases its own native compositor resources even while the Worker owns presentation; producer disposal releases its decoded host texture IDs through the binary preview bridge before closing its own media alias. Out-of-band host fallback projects the complete provider patch into every transport mirror before provider-change listeners run.

Until the shared headless package extraction, runtime leases intentionally consume the shared provider identity map, NativeProducer lifecycle and video cache rather than creating a second resource owner. Their integration test uses the same producer implementation. Direct and relay transports consume the shared provider-state projection used by the Worker transport. These exact Tauri-to-Web imports are recorded in the boundary allowlist; other imports remain rejected.
