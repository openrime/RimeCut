---
id: web-editor-core
type: submodule-design
status: draft
title: Editor State and Command Coordination
parent: web-app
depends-on: [web-headless-adapter, web-plugin-host, web-storage]
---

# Editor State and Command Coordination

## Agent-authored Scene Content Transactions

`ScenesManager.replaceSceneContent` commits a validated scene payload through the Headless project transaction while retaining the existing scene identity and order. Template parameter reapplication uses this boundary after binding/value validation; it never mutates the displayed scene projection directly. The Session is the authority for rejecting missing scenes or main-scene identity changes, and patch publication supplies one revision and one undoable project-history entry.

## Ownership and Boundaries

`EditorCore` is the shared editor's application-level singleton, assembling managers, subscriptions, and browser services without owning another deterministic editing algorithm.
Project/scene/timeline managers translate interactions into public commands; Rust/WASM is the execution authority for canonical editing and project transactions.
Selection, clipboard, playback position, preview drafts, and UI history annotations are host state, not grounds for reconstructing another project truth.
The public boundary is [HeadlessSession](../../../../packages/api/src/headless/session.ts); execution wiring is in [worker-host-engine.ts](../lib/headless/worker-host-engine.ts).

## Initialization and Session Binding

The constructor in [index.ts](index.ts) starts save subscriptions and playback timeline binding, and supplies active-scene video occurrences to the video cache.
Cache input maps Rust occurrence `mediaId/instanceKey` to actual asset sources, rather than including all imported videos.
Timeline, scene, and media notifications trigger recomputation; the cache service still owns pipeline addition/removal and release.
`ensureRegistries()` reuses an in-progress Promise; on failure it clears this layer's Promise, permitting another attempt at the initialization chain. Its optional empty-project hint comes only from a read-only storage preflight that rejects unknown project fields, nonempty tracks/bookmarks/provider state, or persisted media; uncertain and legacy project shapes retain eager plugin activation. Safe optional content activation may finish after editor readiness without changing provider selection.
The chain registers default effects/masks/transitions before concurrently loading plugins and builtin/user templates; downstream loader retries are not guaranteed.
`bindHeadlessSession()` creates the same adapter for project, scenes, and media, passing null on unbind.
Codec selection projects into codec/GPU Provider locks; currently two commands are queued separately, not an atomic dual-lock transaction.
Provider subscriptions read authored snapshots rather than overwriting persisted user intent with actual runtime-descriptor fallback.

## Commands, Projections, and History

[headless-project-adapter.ts](managers/headless-project-adapter.ts) covers transactions, edits, history, media-resource coordination, and projection subscriptions.
Project commands, timeline edits, and undo/redo share the adapter dispatch queue; one failure does not poison later queued work.
Revision is read at the serial boundary; bound operations check current session/scene, and stale bindings cannot publish to a new project.
Command capture records real commit IDs and revision chains using synchronous origin markers, without mistaking unrelated UI commits during asynchronous work for agent commits.
[scenes-manager.ts](managers/scenes-manager.ts) batch-projects scenes and currentSceneId from session patches, then notifies the editor.
Scene-content patches rebuild lists from canonical snapshots, but navigation is projected only when ops explicitly modify `/currentSceneId`; completion of asynchronous edits to an old scene cannot navigate UI back to it. Unpublished navigation signals superseded by updated snapshots remain until the next valid projection.
[timeline-manager.ts](managers/timeline-manager.ts) submits interaction intents; preview patches are not committed documents and cannot replace canonical results. `getPreviewTracks()` overlays active preview patches onto the current committed `activeScene.tracks` cached by `(tracks, version)` rather than retaining a frozen pre-edit track snapshot, ensuring canonical commits (such as newly upserted keyframes) remain visible on the timeline even while an unrelated preview overlay is active. Canonical clip-effect mutations (`addClipEffect`, `removeClipEffect`, `toggleClipEffect`, `reorderClipEffects`, `updateClipEffectParams`, and `commitEffectUpdates`), settled `commitParameterUpdates` writes, and `deleteElements` prune stale uncommitted `effects` or `params` preview overlay fields for the mutated element while preserving unrelated sibling preview fields (such as active mask drafts), so unblurred inputs on WebKit/WKWebView hosts cannot shadow deleted LUTs or updated parameters after canonical commits.
[commands.ts](managers/commands.ts) stores host annotations such as selection restoration and forwards undo/redo to authoritative session history.
History bindings use `historyOwner`, projectId, and token; after switching sessions, identical tokens must not cause old UI history to be reused.

Persistent undo history in old projects uses an **invalidation notice** policy (Issue #47 decision): opening an old project must clearly state that history cannot be restored, while project content loads normally; snapshot→initial Session undo-stack conversion is not implemented. ProjectManager currently clears command history on open without notification, an implementation gap; silent discard and missing notice both violate the decision. Old `TCommandHistory` fields may remain in existing data; existence means neither usability nor migration.

Settled `moveElements` moves use Session: a single existing-track move can send `timeline.move` alone, or combine a batch when empty tracks need cleanup; multiple moves/track creation also use one `timeline.batch` combining add-track, move, ripple, and prune. Failures do not fall back to old local MoveElementCommand; only applied results with current bindings update selection and host history. The old staged plan saying “only single moves migrated; others remain coarse commands” no longer describes current behavior. This conclusion comes from manager/contract-inventory source inspection, not reexecution of all move/UI acceptance.

## Preview Playback Clock

PlaybackManager owns the visible preview clock shared by Web and Tauri. `syncClockForRafFrame(rafTimestamp)` advances the clock on demand ahead of `PreviewCanvas`'s `useRafLoop` render pass and deduplicates against `PlaybackManager.updateTime(rafTimestamp)` for the same browser `rAF` timestamp (resetting the guard on `play()`, `pause()`, `seek()`, and `syncPlaybackOrigin()`), preventing stale-timestamp `rAF` renders followed by redundant same-VSync `scheduleContinuation()` passes while preserving standalone `updateTime` progression when `PreviewPanel` is unmounted. When the active main-track video decoder lags, playback clamps to the buffered source time mapped through trim/retime and reanchors the wall clock, discarding waiting-time debt; the buffered `readyTime` decode frontier ceiling-aligns sub-tick source boundaries (`timelineTimeForSource(..., "ceil")`, normalizing `-0` to `0`) so 120 kHz tick quantization never rounds down into the held frame's `[timestamp, end - 1e-6)` validity interval and pins playback on non-integer-tick frame durations (such as 59.94 fps 90 kHz MP4, VFR, or retimed clips) while preserving canonical `ZERO_MEDIA_TIME` at origin. End-of-timeline detection uses that same constrained playback time; an independent elapsed-time deadline must not skip unplayed content or force a seek to the end. When `pause()` transitions from playing to paused, it notifies update listeners and dispatches the playback update event with the exact paused `MediaTime` tick so playhead visuals and property-panel keyframe state stay aligned on sub-frame stops.

Main-thread and Worker preview decode reports share the same clamp-release policy: release at the clip's final frame to cross its boundary, or after source completion once the playhead reaches the last buffered frame. Only `tracks.main` video elements act as `findVideoClockSource` master-clock gates (overlay tracks advance on wall time), whereas `prewarmCurrentVideoClip` (at timeline origin) and `prewarmAdjacentVideoClip` / `warmOneClip` (within the 3-second lead window, capped by `MAX_PREWARMED_PIPELINES`) prewarm visible video elements across both `tracks.main` and `tracks.overlay` using each track's qualified `getSceneVideoInstanceKey(scene, track.id, element.id)` occurrence key. Source completion includes decoder flush and pending outputs; demux EOS alone cannot establish the final buffered timestamp. Buffered tail playback must finish before release. Gaps and non-video timelines use wall time. While a Worker preview `OffscreenCanvas` is attaching (`previewSurface.isAttaching(session)`), `warmVideoFrame`, `prewarmCurrentVideoClip`, and `warmOneClip` all defer rather than falling back to main-thread `videoCache.warmUp`, avoiding duplicate main-thread WebCodecs pipelines and clearing the per-element prewarm guard so adjacent clips warm through the Worker once attached. Decoder failures and missing-frame recovery remain owned by the decode/render lifecycle; they cannot be hidden by a forced end seek.

## Panorama Auto-Zoom Session State

TimelineManager's default `getVersion()` advances for all existing notifications, including transient panorama preview updates and clears. `getVersion({ includePanoramaPreview: false })` excludes only those camera notifications so RendererManager can distinguish a newer camera sample from a scene edit during asynchronous preview preparation. Pose-axis clears, whole-element clears and clear-all follow the same rule, and no-op camera updates retain the current version. Subscribers still receive camera changes, immutable preview trees still capture each camera sample, and snapshot/export consistency is not relaxed.

TimelineManager shares an H/e path origin between panel buttons and canvas wheel input, invoking public Rust/WASM geometry after coercing incoming animated `(fov, distortion)` samples into the reachable spherical domain via `clampSphereCamera`; the cache checks element, project, time, and output aspect. Manual adjustments and preset changes reset it, and external lens departures from the old path establish a new origin. The cache serves interaction only, is not stored in projects, and does not participate in playback/export; H/e commit as one Session edit and restore together on undo/redo. When `editAnimationIntents` receives a coupled spherical (`little-planet`) `panorama.fov` + `panorama.distortion` `property-value` batch on an element where only one of the two lens channels currently has keyframes (and neither channel is movement-owned and the captured tick falls within the clip span), `expandCoupledPanoramaLensIntents` expands the unkeyframed partner channel into anchor `upsert` keyframes at the keyframed channel's existing timestamps using the partner channel's current base value plus the target-time `upsert` in the same `timeline.batch`, preserving earlier keyframe lens geometry and keeping static `element.params` valid. See the output camera contract (historical design archived separately) for boundary and post-saturation reversibility.

## Media and Persistence Lifecycle

[media-manager.ts](managers/media-manager.ts) owns host assets, archive resources, and background-task generations; sessions own canonical membership. Project media restoration reads stored assets, runs admission checks and telemetry restoration with bounded concurrency while preserving deterministic asset order and discarding background tasks on superseding generations, and publishes basename progress updates; `acquireRuntimeSession` likewise opens session media handles with bounded concurrency and drains in-flight opens before teardown. When background telemetry patches, metadata updates, asset refreshes/relinks, media removals, or `clearAllAssets` change or retire an asset's gyro telemetry state, `MediaManager` releases the corresponding main-thread gyro pose session (and invalidates the renderer on active telemetry transitions) in parity with the Render Worker session lifecycle.
The media participant prepares source open/close before canonical transactions; failure rolls back preparation without publishing the asset catalog early.
After transaction success only target membership is published; publication-listener exceptions are logged without undoing successful canonical commits.
Deleted source bytes remain for undo; runtime close is not permanent deletion, and generation/project/adapter guards prevent late tasks from contaminating new projects.
[save-manager.ts](managers/save-manager.ts) debounces saves and coalesces in-flight writes, restoring dirty on failure; `stop()` does not drain saving.
[project-manager.ts](managers/project-manager.ts) preloads remote Google Fonts asynchronously during restoration (invalidating the renderer on completion instead of blocking project open on remote font timeouts), defers missing/blank project-cover regeneration or cleared-cover persistence to post-session `refreshProjectCoverIfNeeded`, guards `saveCurrentProject` cover capture (`prepareAsync({ projectCover: true })` and `renderProjectCover`) against active playback, active scrubbing, and degraded rendering across every asynchronous boundary (aborting cover rendering, releasing any prepared cover frame, and preserving the existing thumbnail if playback or scrubbing begins mid-save), and coalesces concurrent exits: cancels background tasks, attempts flush, then awaits compositor invalidation before closing.
Exit flush exceptions are logged and closing continues; successful disk writes are not guaranteed on every exit, and beforeunload cannot guarantee asynchronous save completion.
[editor-provider.tsx](../components/providers/editor-provider.tsx) coordinates acquisition/release: unbind first, then dispose session, finally release the runtime lease.

## Evidence and Current Limitations

The following is source/test-reading evidence, not results executed in this review or a full audit of every manager.
- [headless-project-adapter.test.ts](managers/__tests__/headless-project-adapter.test.ts): serial revisions, intent projection, pixel rejection, and command capture.
- [command-manager-session-history.test.ts](managers/__tests__/command-manager-session-history.test.ts): retry after failure, cross-binding isolation, late-result guards.
- [media-resource-participant.test.ts](managers/__tests__/media-resource-participant.test.ts): prepare/rollback, undo/redo, publication exceptions not undoing commits.
- [media-manager-session-lifecycle.test.ts](managers/__tests__/media-manager-session-lifecycle.test.ts): storage/source failures and stale-project isolation verification entry points.
- [project-manager-exit.test.ts](managers/__tests__/project-manager-exit.test.ts): concurrent-exit coalescing and closing despite flush failure.
- [project-manager-cover-playback-guard.test.ts](managers/__tests__/project-manager-cover-playback-guard.test.ts): skipping cover capture during scrubbing and aborting `renderProjectCover` with prepared-resource release when playback starts during `prepareAsync`.

`EditorCore.reset()` only nulls the static instance; it does not stop saving, unsubscribe cache, or dispose external sessions, and is not a total teardown API.
This layer has no unified destructor guaranteeing release of all managers/services; resource release must be traced through actual owners.
Scene serialization strips template posters, rejects embedded pixels, and generates portable hashes; runtime media handles are not project persistence data.
