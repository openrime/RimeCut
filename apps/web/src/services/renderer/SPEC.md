---
id: web-renderer
type: submodule-design
status: draft
title: Preview Rendering Scheduling and Compositing Adaptation
parent: web-app
depends-on: [web-headless-adapter, web-video-cache, core-wasm]
---

# Preview Rendering Scheduling and Compositing Adaptation

## Responsibilities and Non-Goals

This directory owns browser wiring for scene-frame materialization, texture upload, compositor submission, presentation feedback, and independent capture.
The host resolves procedural motion gauge descriptors from the pose provider using the bound occurrence and the source PTS already resolved for the displayed video. Rust owns layer placement and includes successful descriptors directly in the frame. No gauge bitmap or extra video decode is required.
Rust/WASM owns scene evaluation, geometry, and time mapping; this layer does not create separate editing algorithms or Provider-selection policy.
`scene-builder.ts`/nodes adapt call shapes; the actual frame boundary is in `scene-frame-adapter.ts`.
`scene-exporter.ts` executes Rust export actions; destinations are provided by `../../lib/export/streaming-output.ts`.

## Data and Time

Playback's wall clock remains in Rust ticks between project frame boundaries; project FPS limits notifications and determines authored frame indices. The decoded source frontier bounds advancement without repeatedly snapping elapsed time back onto the project frame grid. This keeps different source/project rates from adding periodic decode waits.

RendererManager owns the single preview-input tree cache used by both main-thread Preview and snapshot capture. Inputs include project identity/settings, scene/timeline content revision, tracks, media asset identity, duration and panorama preview overrides; playhead is excluded and remains a per-frame input. Override snapshots are copied when constructing the tree. Preview no longer owns an independent inline tree cache. Async preparation/capture rejects results after the tree identity or content revision changes; capture also fences playhead changes.

SceneFrameRequest carries payload, canvas pixel dimensions, positionScale, background, and contributions.
Request, Rust metadata/texture-request times, and Provider `localTime`/`elementLocalTime` use ticks; only when calling the decode cache are source ticks converted to seconds, and decoded sample timestamps are also seconds. The host multiplies actual sample seconds by `TICKS_PER_SECOND` before passing to Provider; `sourcePtsUs` independently uses microseconds.
The source comment for public API `RenderPrepareContext.localTime` currently says seconds, differing from this execution path and tick assertion in `scene-frame-host.test.ts`; this spec describes the actual path and records the item for coordination, without changing API code or approving a unit change.
`compositor/types.ts` defines frame, layer, transition, and texture descriptions; rotation is in degrees.
Texture kinds distinguish external, rendered, video-frame, native-texture, placeholder, and lut3d. The shared frame host loads Cube LUT assets only when Rust-resolved passes reference them; the descriptor shares the frame/surface lifecycle and compositor texture-set release. Worker preview and export use the same materializer rather than scanning or re-evaluating project effects in TypeScript.
External textures reuse by source-object identity; rendered textures skip rasterization/upload by contentHash; native IDs are not portable pixels.
Provider contributions must be inspectable data; functions, host objects, and invalid passes are explicitly rejected.
`video-cache-resolver.ts` accepts a consumer-owned contract: asynchronous `getFrameAt`/`getExactFrameAt`, awaited-or-synchronous `releaseSourceOwner`, and `hasSecondaryTrack` for freeze-frame sizing. It does not require the concrete Web cache class or its internal synchronous preview method.
Null source materialization means the frame is missing, not that the asset failed permanently; diagnostics are deduplicated by surface.

The compositor/types.ts module defines frame, layer, transition, and texture descriptions; rotation is in degrees. Layer and scene-effect descriptors carry an optional masks[] list of texture ID, feather, and inversion records. Each entry names one independently authored mask texture; the host materializes every referenced mask and rejects stale-frame reuse if any mask texture is missing. Independent-frame namespacing and portable headless transport rewrite every mask texture ID, just as they do layer source IDs.
Canvas2D preview applies a list by rasterizing each source mask into a reusable scratch surface, applying its feather approximation and inversion, combining per-pixel coverage with max, then applying the resulting matte once. This fallback reads pixels on the CPU and is not GPU parity evidence; its output path remains subject to real preview verification.

## Media Dimension Coordinates

`SceneFrameRequest.media` always contains coded-axis width/height and clockwise source rotation normalized modulo `360°` into `[0, 360)`. `scene-frame-host.ts` converts asset dimensions at this request boundary before both Rust metadata resolution and frame construction (matching `SceneFrameMedia::from_portable_metadata` and `rimecut_timeline::resolve` modulo-`360°` handling for negative container angles such as `-90° -> 270°`). Stored assets remain unchanged: absent `dimensionSpace` (including existing persisted Web assets) or `display` means rotated display axes; `coded` means unrotated axes. Quarter-turn display dimensions are swapped once on entry. Explicit request media overrides already use coded axes and are not converted again. Source locator kind and current decode backend do not determine this policy; Tauri may probe a native-path source through Web decoding.

Windows native probing marks its verified coded dimensions as `dimensionSpace: coded`; portable media metadata retains this field through document, Session, Worker and restore copies. Older native assets had no persisted source rotation, so absent-marker restoration preserves their historical zero-rotation behavior. A manually supplied unmarked native asset with nonzero rotation is ambiguous and must declare its dimension space; no source-kind heuristic repairs it.

Worker preview/export use `prepareWorkerSceneFrame` → `prepareHostSceneFrame`, sharing this normalization. Main-thread preview, capture and project covers also use the host. The regression in `__tests__/scene-frame-host.test.ts` compares actual WASM frame transforms for Web display and native coded quarter-turn assets, including a native-path asset probed by Web and a serialized portable Worker copy. It verifies equivalence rather than assuming the staged WASM contains the pending Rust contain-fit fix.

Audit limitation: `export_driver`, `render_driver` and the independent CLI in-process Rust render mapping normalize portable `ProjectDocument.media` quarter-turn display dimensions through `SceneFrameMedia::from_portable_metadata`, whereas the standalone CLI export page (`export-page.ts`) reconstructs media assets from the CLI job server without rotation metadata and still requires separate verification before claiming all-CLI export parity.

## Frame and Surface Resources

Scene acquisition snapshots each decoded frame once per occurrence. That same object, including `pairedRear`, is passed through readback draining to both render.prepareFrame and deferred pre-transform pass resolution; asynchronous cache advancement cannot substitute the rear for a different front. Placeholder samples expose null. The existing decoder/frame lifetime owns the borrowed pair and asynchronous captures retain their explicit clones/leases.

### WebCodecs video upload and analysis luma

The compositor uses the browser's uploaded RGB directly in preview, prepared textures, alternate surfaces and Worker export. The browser upload uses its sRGB destination, including any transfer conversion the browser performs. The decoder can receive the format provider's SDR source-color settings before upload.

An offscreen analysis pass can request decoded luma through the primary and rear coefficient offsets in `frameLumaWeights`. The compositor resolves this against the exact textures in the submission, including prefetched frames. The Windows planar host can attach normalized decoder Y to its corresponding RGB texture. Replacing or releasing the frame also releases the attached Y. DISFLOW and XFeat use BT.709 weights whenever they sample RGB for analysis. Output surfaces use the composed RGB through their existing display and encoding paths.

X5 footage identified by INSV camera metadata can restore source RGB code values after WebGPU upload. For the Full BT.709 NV12 or I420 output with an unspecified transfer, the shared GPU upload decodes sRGB and encodes Gamma 2.2 before texture sampling. Both stereo eyes and prefetched textures use the same policy. RIMV uses its WebCodecs color configuration and the browser-uploaded RGB directly.

A `render.prepareFrame` handler that cannot produce a required frame input may throw `RenderFailure` with code `frame-preparation-failed`. The host rejects the frame before resolving render passes, rather than silently omitting the requested result. Worker transport preserves the diagnostic; preview pauses and reports it, and export acknowledges the frame action as failed. Other handler errors remain isolated.

RendererManager owns `previewSurface`, the shared Worker preview attachment state; Preview drives its attach/release lifecycle and capability failure memory. Playback queries that same state's ready owner for decode clock and warmup routing rather than duplicating scene/backend eligibility. Pending, detached, failed or replaced owners do not qualify as attached Worker decode owners. Preview still owns scene/backend/readback eligibility and renders through the existing main fallback when Worker is unavailable.

Preview uses an `offscreen-canvas` Worker surface when the selected decode backend, scene, and readback requirements allow it. The direct/native-texture Preview attachment and presentation route has been removed from the shared editor UI: Web creates Public Worker sessions, and Tauri filters the native-surface capability before deriving its Worker surface kind. Main-thread `CanvasRenderer` remains the fallback for degraded rendering, readback, incompatible visuals, or unavailable Worker surfaces.
Native texture IDs are opaque handles, not portable pixels; the WASM compositor rejects `native-texture` descriptors. Direct Session and unfiltered Worker surface descriptors remain part of lower-level headless contracts, but are no longer Preview routes in the shared editor.

Realtime native preview uses the existing main-thread CanvasRenderer and provider compositor/cache through compositorHost. Native source textures remain on the host GPU through composition; Windows presents shared GPU output through the browser stream and a single explicit WebGPU copy, without an RGBA IPC readback. Web decode retains the Worker surface. Decode clock and warmup follow RendererManager.previewSurface's actual owner, so native playback cannot drive a detached Worker decoder. Source frontiers remain in core-mapped ticks instead of being rounded back onto the project grid. After asynchronous native presentation drains, the same serialized preview owner can resume immediately. Native source-consumption feedback admits at most one next picture into a separate output slot; a held picture remains intact until its next source interval is requested. Retired surface errors cannot affect a replacement preview owner.

Native submission, after queuing source reads and their fence retirement, can admit at most one next picture into an alternating host output. Browser delivery is not a prerequisite for this source retirement. The cache preserves the held picture, clears lookahead on explicit seek and never advances a retired owner. GPU stream failures select the complete Public pair through the existing registry transaction; local WASM fallback cannot consume native handles.

Standalone plugin GPU programs (`onProgramPass: true`) and compute plugin shaders (`stage: "compute"`) register through the active compositor on first `ProgramPassSubmission` or `FrameDescriptor` reference (`compositor/frame-shaders.ts` `collectFramePassShaders`) instead of eagerly compiling every program at initialization. Concurrent submissions share pending registrations; failed registrations remain retryable, and host GPU replacement clears the registration state. `gpu-renderer.ts` (`initializeGpuRenderer`) and `WasmCompositor.ensureGpuReady()` share a single-flight `compositor/wasm-gpu.ts` (`initializeWasmGpuOnce`) guard so concurrent startup calls do not race WebGPU device initialization. Native GPU presentation continues to use the same compositor and source-retirement lifecycle.

PreparedSceneFrame.release() is idempotent and releases only this frame's immutable nested snapshot, not cached decoded frames.
Consumers release in finally after submission/encoding/capture; preparation failures also reclaim snapshots already accepted.
`scene-frame-host.ts` `HostSceneResources` creates a namespace per renderer/Session and accepts explicit optional `videoCache` and `compositor` overrides (used by Tauri native export's `NativeExportVideoCache` and `NativeCompositor` without mutating global `compositorHost`), forwarding `nativeGpu: true` in `RenderPrepareContext` when targeting a native GPU compositor. `portable-frame.ts` treats `mask-shape` entries with `shape === "pixelmask"` or `matteTextureId` as host-uploaded textures rather than Rust shape recipes.
Exact capture owns a surface-scoped decoder owner; non-exact preview reads the timeline session.
Readback is cached per surface; a surface drained first must not consume another's feedback.
dispose() immediately rejects new prepare calls but queues teardown asynchronously; callers needing to wait use whenDisposed().
First await render.surfaceDispose, then release the owned decoder owner, clear the GPU namespace, and finally drain leftover frames.
Provider teardown failures log warnings and still enter finally rather than skipping all cleanup after one throw.
Limitation: some program-namespace releases in clear are fire-and-forget; whenDisposed does not guarantee all those Promises have completed.

The optional compositor submission callback means source reads have been queued, not that pixels have reached the browser. CanvasRenderer preserves actual presented feedback until its render Promise settles. For an ordinary single native source with actual PTS metadata, Preview serializes preparation and can retain three submitted browser deliveries. Temporal/effect, multi-layer and sphere work remains serial, and non-overlap native preview completion resumes immediately only when playback time has advanced past the rendered frame (`shouldContinueNativePreviewPlayback`, matching Worker `shouldContinueWorkerPlayback` on `nextTime > renderedTime`, `!isScrubbing`, and matching seek revision). The first stream handshake does not release preparation before its browser reader exists. Native texture IDs are frozen into queued descriptors, and lookahead admission matches both the reused slot and its decoded PTS so an old frame cannot advance a newer occupant of that slot. `LatestBoundedQueue` removes settled operations from `active`/`activeKeys` and promotes pending work before resolving the submitted entry promise (so immediate post-`await` submissions observe an idle queue rather than stale `activeKeys`), short-circuits against `lastSettledKey` only when idle (`active.size === 0` and `pending === null`), clears `lastSettledKey` when an unkeyed item settles or textures mutate (`clearLastSettledKey`), and never promotes a pending item as settled after a failed active run.

## Panorama Sphere

The timeline toolbar shows the Panorama Sphere toggle icon button as its rightmost control only when a single selected timeline video clip resolves to recognized fisheye media or verified equirectangular MP4 projection metadata, omitting the button when no clip or an ineligible clip is selected, and mounts the docked Panorama Sphere panel only after explicit activation. The fixed panel mounts inside the timeline body immediately to the right of the audio meter panel and shares the selected clip's preview camera context through the editor provider, without floating-window move or manual resize controls. Its square sphere stage scales automatically with main-window and timeline resizing, its reset control resets the camera pose, and clicking the toolbar toggle again dismisses the panel. Color scopes have a separate lifetime. Selecting another clip or project clears sphere activation.

The inspector registers demand for an active track, clip, and media occurrence. The normal preview prepares it from the paired decoded samples and evaluated corrections in its existing GPU owner. A neutral Direct ERP already produced by the preview or scopes can supply the sphere if its projection and occurrence match. The preview refreshes the inspector's private tap only when the source samples, projection or output size change. An ambiguous scopes tap is ineligible. Otherwise the existing globe pass projects the already-uploaded front and rear textures into a 384 × 192 neutral ERP. The compositor retains one neutral ERP for camera edits at the same decoded sample.

The sphere faces the output camera and uses its FOV to draw the footprint; `resolvePanoramaCameraView` (shared with preview camera handles, alongside `motion-gauge.ts` output-direction evaluation) reads static clip fallbacks with `allowOutOfDomainSphere: true` and clamps evaluated spherical `(fov, distortion)` and AVM bounds via `clampPanoramaProjection` before passing footprint parameters to `Compositor::encode_globe`. Its drag, wheel and pinch gestures share the main preview's camera controller. Drag uses angular input relative to the sphere canvas and the selected clip's view adapter. The ERP footprint has 360° coverage. Paused input commits through the timeline's existing undo and keyframe rules, and playback input hands the camera back to the timeline. Closing the sphere cancels its active gesture. A committed camera change affects the authored scene used for export.

The shared inspector shader draws a 30° latitude/longitude grid with thin antialiased lines at 50% overlay opacity. The equator and canonical 0° meridian are red; other lines, including the opposite 180° meridian, are yellow. Red wins at grid intersections. Grid colors are applied after sphere lighting; the forward marker and camera footprint edge appear above them. Line width follows render pixels as the docked stage scales, without a separate overlay canvas or new capture resources.

A closed, hidden, out-of-range, or exporting panel withdraws demand. A seek invalidates the old capture generation. Independent presentation borrows preview texture IDs and uploads no source textures. The inspector bitmap follows the docked canvas size and device pixel ratio, with a maximum edge of 192 physical pixels; matching-dimension WASM captures create the bitmap directly from the independent surface without high-quality resize resampling. Steady playback requests at most 15 captures per second before either preview path prepares an ERP tap. Opening, seeking, scrubbing, sphere interaction, and committed stage-size updates from container resizing can refresh outside that cadence. Worker preview queues the sphere GPU submission synchronously after preview presentation and transfers completed bitmaps out-of-band via `panorama-sphere-frame` events without holding preview `render` responses behind `onSubmittedWorkDone`; main-thread WASM preview likewise avoids awaiting bitmap completion inside the render gate, while native presentation preserves serial D3D12 slot ownership and reads back over IPC with the host GPU mutex released during device wait. The panel is outside the timeline scene used by export. Late bitmaps are discarded and closed. Dismissal releases the inspector surface, retained neutral ERP, and any private output tap after pending work drains.

## Submission, Epochs, and Pending Work

`canvas-renderer.ts` awaits compositor initialization before plugin capture and records resourceEpoch.
Ordinary renderPrepared returns unpresented on an old epoch; renderPreparedExport does not perform the same WeakMap check.
Feedback is dispatched once per prepared identity: false means dropped, and rejected rendering is not falsely reported as displayed.
`compositor/compositor-host.ts` defaults to WASM; install/reset only swaps instances and does not automatically release or increment epoch, and export paths inject their target compositor explicitly into `HostSceneResources` rather than overriding this global preview singleton. `RendererManager` forwards the effective `encoderConfig.backend` (`"native"`, or `"web"` when WebCodecs is selected or required for audio muxing on `audioMux === false` native encoders).
Explicit releaseSessionResources(expectedOwner) ignores a mismatched owner, coalesces concurrent releases, and increments epoch.
It notifies surface dispose first, then invalidateAndWait, then releases captured owners; initialization waits for that release.
`compositor/wasm-compositor.ts` repeatedly drains present queue, tracked operations, and independent bitmap tails.
Tracked operations include program passes, readback, tap sampling, and independent renders, and wait for tail cache cleanup as well.
An active export lease blocks session release; missing releaseCompositor binding explicitly requires rebuilding WASM.
Session release retains the shared device/canvas for reconstruction after caches clear; permanent dispose also clears the canvas. Because Rust's WASM compositor owns one thread-local `COMPOSITOR_RUNTIME` per loaded binding module, `WasmCompositor` tracks active session ownership per guarded binding object: initializing an instance evicts any displaced instance's session/texture/shader/frame mirror state (releasing the displaced runtime before creating an offscreen replacement so prior swapchains unconfigure cleanly), displaced non-owners never release or clear a live successor's runtime, textures, independent surfaces, scopes, or program resources, and `renderIndependentBitmap` re-checks session ownership after awaiting per-namespace serialization tails.
The WasmCompositor binding guard shares invalidation state by module object: synchronous/asynchronous WebAssembly.RuntimeError retains the first cause and panic diagnostics, then rejects later binding calls on that instance; ordinary Result errors do not permanently invalidate it. Fingerprint/last frame publish only after successful render, and failure is not cached as presented. Disposing an invalidated instance only clears host references; it does not call cleanup exports that may still hold Rust borrows. In Worker, reportError notifies the host to stop the entire instance; recovery requires a new Worker/page reload, with no automatic export retry.
`latest-present-queue.ts` is actually one active plus FIFO pending, not a single latest slot.
invalidate cancels pending/prefetch and waits for active/prefetch completion; it does not forcibly kill underlying GPU operations.
`latest-bounded-queue.ts` instead provides bounded concurrency plus one replaceable latest pending item; the two backpressure policies must not be conflated.

<a id="字体参数与宿主字节"></a>

## Font Parameters and Host Bytes

Text/Text Mask documents store only a family string (Text parameter name `fontFamily`, default `Arial`, not keyframeable); directory, provider, version, URL, and license are not new persisted fields. Preview/export consume the same canonical font parameters and public Rust recipe contract, which does not mean different hosts obtain identical font bytes or pixels.

[scene-rasterizer.ts](scene-rasterizer.ts) `HostTextureRasterizer` calls [loadFontBytes](../../lib/fonts/google-fonts.ts) for Text/Text Mask, caches WASM font instances by actual resolved source, then passes recipes to the [Rust rasterizer](../../../../../rust/crates/compositor/src/rasterizer.rs). Rust shaping/rasterization requires explicit fonts and does not discover system fonts; the [WASM binding](../../../../../rust/wasm/src/rasterizer.rs) interprets empty bytes as lazy loading the built-in Noto Sans. The current loader diagnoses system-font requests, unavailable fonts, or a single subset unable to cover the text, then selects that fallback while retaining the requested family name; this does not rewrite the document to Noto Sans or guarantee glyph availability for the selected family.

Remote font CSS/file requests, including response body consumption, have a 3-second abort deadline before using the existing diagnostic/bundled fallback. This prevents unavailable Google resources from indefinitely blocking scene preparation and the project-cover step before persistence; it is not a general GPU/save timeout guarantee.

The picker's `loadFullFont` waits for browser stylesheet/FontFaceSet loading; that is not equivalent to the renderer obtaining font bytes. UI name previews/browser fallback cannot substitute for validating Rust host bytes. Selection interaction belongs to the [components spec](../../components/SPEC.md#字体选择). The historical statement that “browser fallback can still render” is not direct acceptance evidence for the current Rust path; this records existing host boundaries only and approves no new resource protocol, second layout/export implementation, or cross-environment same-family pixel guarantee. Real font-load failure, preview/export, and Web/Tauri verification have not been run.

## Inspection and Verification Evidence

Consumers: `../../core/managers/renderer-manager.ts`, `../../lib/headless/worker-exporter.ts`, `project-cover-renderer.ts`.
`canvas-renderer.test.ts` covers initialization before switching, dropping stale epochs, and presentation feedback.
`compositor/__tests__/session-release.test.ts` covers readback draining, same-canvas reconstruction, and missing binding.
`__tests__/scene-frame-resources.test.ts` covers nested snapshot independence, failure cleanup, and idempotent release.
`__tests__/latest-present-queue.test.ts` and `compositor/__tests__/render-independent-isolation.test.ts` are queue/independent-capture inspection entry points.
This review statically read source/tests and checked paths only; no tests, browser, GPU, or Tauri verification was run, and test files are not evidence of execution in this run.
