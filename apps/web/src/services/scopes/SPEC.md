---
id: web-scope-analysis
type: submodule-design
status: draft
title: Scope Frame Readback and Analysis Scheduling
parent: web-app
depends-on: [web-renderer, rust-scopes]
---

# Scope Configuration and Bitmap Presentation

## Ownership and Pixel Boundary

`scope-service.ts` owns UI configuration, subscriptions and RAF-coalesced presentation, not sampling or analysis. Main-thread scope analysis has been removed entirely. The existing Render Worker owns GPU scope work and the CPU fallback; no second media session or GPU device is created.
`types.ts` fixes atlas order to `rgb-parade`, `rgb-overlay`, `vectorscope`: three 320×320 tiles in a 960×320 bitmap. Only subscribed kinds are requested. Listeners borrow the bitmap synchronously; ScopeCanvas draws its tile with `drawImage` and must not retain it.

The GPU path shares the compositor device and samples the armed preview render after presentation, preferring a declared panorama intermediate ERP tap, otherwise the logical output. A declared but unavailable tap skips the sample rather than silently changing sources; nested globe projections do not publish a main-scene tap. Closed scopes omit the optional panorama capture request.
The shared Rust GPU pipeline computes statistics and renders a scope-owned atlas, presented on an independent OffscreenCanvas and transferred as an ImageBitmap. This public GPU path has no explicit pixel-buffer readback or CPU analysis; browser-internal bitmap copies/readbacks and zero-copy performance are not guaranteed.

## Configuration, Delivery and Release

The service binds a `ScopeWorkerSource`, configures `preview` with enabled/generation/kindsMask, and increments generation on attach, detach or source replacement. Source replacement and teardown clear pending bitmaps, unsubscribe the prior frame listener and update `source` before disabling the retiring `ScopeWorkerSource`, and both synchronous throws and asynchronous rejections across `configureScopes`, `subscribeScopeFrames` and `acknowledgeScopeFrame` are caught (quietly ignoring `session-disposed` when a parent session disposes first, and logging other configuration/subscription failures without poisoning subsequent sessions). It accepts only the current source, surface, generation, resource epoch and increasing sequence within that epoch; stale/replaced/pending frames are closed and acknowledged to their original owner.
Events carry session/surface, resourceEpoch, generation, sequence, source revision, time and source kind. Worker resource epochs distinguish controller lifetimes; controller-local epochs invalidate asynchronous work after configuration changes. These are not media timestamps or GPU resource IDs.
The service retains at most one pending bitmap until RAF. Presentation catches individual listener failures, then closes and acknowledges in finally. Detach cancels presentation and releases pending delivery; it does not clear subscribers or synchronously await Worker teardown.
Worker delivery allows one capture in flight and one unacknowledged bitmap, not an accumulating queue. Matching resourceEpoch/generation/sequence acknowledgement permits another capture; old surface acknowledgements cannot unlock a replacement controller. Disable invalidates late results, drains capture/bitmap work, then releases scope-owned resources; surface replacement/session disposal await controller disposal before compositor release. The shared device remains alive.

## Scheduling and Fallback Budget

Scopes run from real Worker preview submissions, not a main-thread analysis RAF or repeated paused-frame polling. Unchanged source revision/time is deduplicated; blocked submissions are dropped rather than retained. Main supplies a revision computed per render from `ScopeService.sourceRevision(signature)`, where `PreviewCanvas` (`resolvePreviewScopeRevision`) caches only the serialized input signature (`projectId`, `project.settings`, `sceneId`, `renderInputVersion`, and `panoramaOverrides`) across steady-state frames and never caches the returned numeric revision across `ScopeService.invalidateSource()` `seekEpoch` advances, so seek-only playhead moves without document edits advance `sourceRevision` alongside `expectedRevision` and keep open scopes updating; Worker also checks canonical document revision. New content invalidates old captures even while busy. Main discards already-delivered pending bitmaps after source invalidation; normal playback may display a recent asynchronous result rather than waiting for exact PTS. The capture ceiling starts at 20 Hz and steps down to 15 then 10 Hz when end-to-end asynchronous capture exceeds 50 ms. This is a latency heuristic, not GPU timestamp measurement or measured throughput.
When GPU scope arming is unavailable or ordinary initialization/bitmap transport fails, that WorkerCompositor remembers the failure, releases GPU scope resources and selects the diagnosed compatibility path on later real frames. Fatal WASM errors still invalidate the runtime. In compatibility mode, the Render Worker alone uses legacy explicit readback at 160×160, at most 5 Hz, and CPU analysis into the same atlas layout. If the analysis/drawing section exceeds 12 ms, subsequent CPU fallback work is suspended for that WorkerCompositor instance. It is not moved back to Main. Fallback readback strips GPU row padding and canonicalizes BGRA to RGBA in Rust; GPU and CPU outputs are not promised pixel-identical.

## Evidence Boundary

`scope-service.test.ts`, `components/editor/panels/preview/preview-render-policy.test.ts`, `lib/headless/worker-scope-controller.test.ts`, `lib/headless/worker-adapter.test.ts` and renderer `__tests__/scope-arming.test.ts` are lifecycle/presentation/arming test entry points. Rust `compositor/tests/gpu_scope_pipeline.rs` exercises the shared kernel, not the browser UI. This documentation update does not establish test execution, UI correctness or performance. The native legacy branch is not claimed migrated; Web Worker wiring does not prove native/Tauri/mobile scope behavior.
