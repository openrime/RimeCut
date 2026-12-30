---
id: package-api
type: module-design
status: draft
title: Public TypeScript API and Headless Contracts
parent: rimecut-architecture
---

# Public TypeScript API and Headless Contracts

## Shared Codec Policy

After a codec backend candidate activates, post-activation capability rejection or probe failure drains that candidate through one awaited deactivation before selection fails. Cleanup failure does not replace the original terminal code/platform detail, and a later selection or termination cannot release the rejected activation twice. An asynchronous retirement completion cannot overwrite a newer selection epoch.

`codec-pipeline.ts` exports `CodecWorkQueue` (one active and one replaceable pending request, invalidation and IO drain) and `CodecResourceScope` (per-workload frame-use ledger with serialized retirement and retryable failed releases). Active work receives an explicit current-request predicate and must check it after asynchronous decode/materialization before publishing. Scope owners serialize frame preparation with retirement; backend callbacks retain GPU fence and handle responsibility. Retire texture/frame resources before decoder sessions and drain sessions before releasing their GPU namespace.

`codec-buffer-budget.ts` provides weighted frame capacity within an explicit device/backend/workload domain; adapters supply bytes per complete output, progress floor, maximum and held-output reservation. Floors permit budget overshoot to preserve progress. `CodecByteBudget` supplies hard byte/entry admission with idempotent leases for thumbnail and pixel allocations. These APIs do not infer compatibility from frame types or merge distinct devices.

`codec-pairing.ts` owns stereo admission: nonempty finite metadata, total frame-count difference at most two, and the earliest 60 presentation-order samples agreeing within 500 microseconds and on keyframe flags. Web can supply complete arrays; metadata-only native qualification supplies counts and a bounded head. Runtime pairing consumes complete ordinal outputs, without eye-to-eye PTS chasing. `PlaybackScheduler.takeTarget` returns one complete output and skipped complete outputs, preserving a future-only FIFO on a miss.

## Responsibilities and Entry Boundaries

This draft owns plugin/host interfaces, capability identities/declarations, provider-selection data and portable session commands, and provides routing, validation and in-memory reference implementations. It does not own product UI, concrete codecs/GPUs/models, host IPC or Rust editing business rules. See [rimecut-architecture](../../ARCHITECTURE.md) for cross-layer invariants, not redefined here.

Entries published by `package.json` deliberately distinguish runtime environments:

- `src/index.ts` has top-level `use client`, exporting React context/hooks and plugin APIs; it does not prove the entire public package is React-free.
- `src/shared.ts` provides shared capabilities, manifests, provider data and movement; `src/plugin.ts` provides plugin wiring, `src/web.ts` browser-pipeline types, and `src/react.ts` explicit UI hooks.
- `src/headless/index.ts` is the portable session contract: it exports versioned data, protocol types and parsers without host lifecycle/reference implementations. `src/headless/host/index.ts` re-exports that contract and adds the explicit host entry for `ProviderCatalog`, active leases, the in-memory reference engine, and host-only readback/edit helpers. Web and Tauri consumers resolve both subpaths to workspace source via their existing TypeScript/Vite alias boundaries.

## Render Error Contract

`render-error.ts` exports stable codes, a normalizer and `RenderFailure` through shared and top-level entries. Classification uses known codes only; unknown objects/legacy strings explicitly become unknown while retaining bounded readable messages. Error wrapping prevents existing string-only consumers from receiving `[object Object]`. Optional textureId, epoch, requestId and operation carry only observed context; resource identity or decoder generation must not be inferred from messages. No current error authorizes automatic retry; MissingTexture alone does not prove source-not-ready. Extra fields are not forwarded; oversized/invalid context is discarded.

## Plugin and Media Contracts

`RenderPrepareContext.sourceFrame` is the borrowed immutable decoded sample that owns the prepared source texture and its optional `pairedRear`, and `RenderPrepareContext.nativeGpu?: boolean` tells plugin prepare handlers whether the current scene preparation targets a host native GPU compositor (for example, host-prepared native export while preview runs on WebCodecs) without mutating global compositor state. The host forwards that same sample to deferred pre-transform pass resolvers. Cache advancement during awaited preparation must not change the selected rear, and providers must not re-resolve it through a mutable time lookup. Missing/placeholder samples use null; they do not authorize borrowing another pair. VideoFrame lifetime stays with the existing frame owner; asynchronous captures retain their existing clone/lease rules.

The native decode command accepts optional `sequential` demand alongside `exact`. When `exact` is false or omitted on initialized Windows preview playback, `sequential: true` consumes the next presentation output ordinal after the alias's last published sample; when paired with `exact: true` during monotonic forward or slow-motion export (`decodeNativeExportFrame`), or during non-Windows forward playback, `sequential: true` informs the time-targeted decoder that presentation timestamps are non-decreasing so GOP boundaries, `<0.5x` slow-motion repeats, and VFR intervals advance continuously without reverse seeks or decoder flushes. Pending packet or consumer submission does not succeed with a held picture when an unsubmitted frame is in flight: callers retain the completed stereo mate and retry only the pending decoder. Camera tracks are assumed frame-locked, and pairing uses ordered completion without comparing their timestamps. Omission retains time-addressed sampling. Generated host and plugin payloads upgrade together through the paired revision.

The canonical native codec schema adds optional `exact` to `media_decode_frame`, generated into the Tauri TypeScript and native-plugin Rust payloads. It requests the target picture for paused sampling or discontinuous seek, rather than accepting an intermediate sequential-chase result. Omission preserves existing playback demand and export behavior. The platform decoder may report its explicit bounded native-frame-pending condition while filling its packet ring; the host owner retains cancellation and publication lifetime. This does not change provider ABI layout or add a second seek scheduler.

`src/feature-module.ts` defines main-thread/Worker initialization, handlers, manifest providers, optional WASM and dispose. Worker services provide assets only, not a full editor UI host. The optional manifest `activation` is a host-validated opt-in (`empty-project-background` or `after-editor-ready`); omission means eager activation, and it never implies provider selection or permission to change project data.

`src/capability.ts` owns versioned capability grammar, extensible CapabilityMap and lookup; unregistered extension capability implementations are unknown. `src/plugin-manifest.ts` validates manifests; `src/provider-identity.ts` and public schema data maintain identity migrations, not package-name inference.

`src/types.ts` and `src/injection-points.ts` define media admission, parameters, shaders, preparation/presentation/release, thumbnails, audio and tool integration. AssetThumbnailVideoSource supplies independently owned keyframes at or before each requested source time (or the first keyframe for leading empty time); exact GOP fallback does not satisfy that thumbnail source contract. Native media_thumbnail uses an optional keyframesOnly demand; omitted demand preserves exact capture semantics. Thumbnail paint must be called synchronously within the consuming iteration body; potentially closed frames must not be retained across await. Audio source ranges use seconds, not editor ticks.

`media.telemetryExtract` context may provide host-owned `extractWithHost(requiredExtension)`. Format handlers only declare required extensions and process format-specific output; this function does not grant file-opening permission. Surfaces without it must diagnose explicitly, not select another native service. The function is a temporary current-realm call capability, not a serializable Worker message or persisted field.

`src/pipelines.ts` distinguishes browser frames from native textures and isolates surface decode sessions by sourceInstanceKey; front/rear lenses on the same surface must use the same owner. prepare/presented surfaceId and output dimensions must not be replaced with occurrence or source dimensions.

`TexturePipelineService` exposes only `getDualTrackFrame` and `getExactFrame`. Issue #60 removes `getFrame` and `hasDualTrack` without compatibility aliases. Cached primary-frame consumers use `getDualTrackFrame(...)?.primary`; exact-time consumers await `getExactFrame`. Available paired frames are described by the returned `primary`/`rear` fields, not a public decoder-presence probe. This removal is a breaking change for the next major API release; Premium source has no dependency on the removed members.

The router in `src/codec-backend.ts` maintains one unified active codec backend selection (`configured`, `selected`, `epoch`, `terminalError`, and `capabilities` — while preserving separate `capabilities.decode` and `capabilities.encode` declarations) across open `CodecBackendId` / `CodecBackendPreference` identities (`"native" | "web" | (string & {})`), exposing `list()`, `findByProviderId()`, `getSelected()`, `select()`, `retry()`, `terminate()`, `confirmSelection()`, and `reportSelectionFailure()` so host UI, migrations, and headless sessions resolve official and third-party codec backends 1:1 with `runtime.media.codec/v1` + `runtime.gpu.device/v1` session locks without hardcoded vendor allowlists; duplicate IDs/API mismatches reject registration, and stale activation cannot overwrite current selection. `CodecBackendActivationContext` carries router `epoch` plus optional host lease metadata (`sessionId`, `leaseId`, `leaseGeneration`) without conflating router epochs with lease generations. Its autoFallbackCount is fixed at 0 and it implements no automatic fallback; catalog whole-set fallback must not be generalized to this router. `src/playback-scheduler.ts` exports the shared generic `PlaybackScheduler<T>` across `@rimecut/api`, `@rimecut/api/plugin`, and `@rimecut/api/shared`, while `src/codec-backend.ts` defines `CodecProtocolDescriptor` (`major`, `minor`, `capabilities`, `resolveCodecProtocol`, `isCompatibleCodecProtocol`, `NATIVE_CODEC_PROTOCOL_MAJOR = 4`), `CodecSession` (`openOccurrence`, `hintPlaybackWindow`, `acquireFrame`, `drainAndClose`), `CodecVideoCacheService`, and `CodecExportVideoCacheSession` so codec providers own their preview/export session state machines internally.

ML interfaces coexist but must not be conflated: `src/ml-inference.ts` is a session/tensor API, while nn/v1 in `src/capability.ts` describes runtime and nn/v2 is a CPU named-tensor executor with opaque sessions.

Decode codec names include ProRes for container-backed software decoding; encode codec names remain the H.264/HEVC export set. `packages/api/schemas/native-codec-protocol.json` (protocol `4.2`, adding optional `rotation` clockwise degrees on `NativeVideoInfo` alongside declared capability flags and dead `windows_request_frame` removed) is the single schema source for `NativeCodecDimensions`, `NativeEncodeMaxDimensions`, and `NativeVideoInfo` (generated into both Tauri TypeScript and native-plugin Rust protocol modules), while `src/codec-backend.ts` exports `CodecDimensions`, `CodecEncodeMaxDimensions`, `SPEC_MAX_ENCODE_DIMENSIONS` (`h264: 4096×2304`, `hevc: 8192×4320`), and optional `CodecCapabilities.encode.maxDimensions` for runtime-probed hardware ceilings. This does not imply native ProRes encoding support.

Activation in `CodecBackendRouter.select()` gates on `capabilities.decode.available`, runs `candidate.activate()`, and re-queries `candidate.capabilities()` after activation so post-GPU-init adapter capabilities (`decode.gpuInterop` and adapter-scoped `encode` availability/codecs/limits on Windows) are published atomically without an encode-only deferred preflight branch. A backend whose hardware decode is available while `encode.available` is `false` still activates cleanly so preview retains hardware decoding while export boundaries decide per-job WebCodecs fallback from `capabilities.encode`.

## Panorama Editing Host Seams

`PluginEditorAPI.project` provides actual output aspect and project subscriptions; `timeline.zoomPanoramaCamera/resetPanoramaZoomCurve` reuse host interaction paths rather than reconstructing geometry in plugin UI. Preview overrides may carry paired fov/distortion; animation evaluation seams include continuous movement channels and discrete mode to keep UI/rendering consistent. Tool host `PluginToolHost.getOutputAspect` gives Agent lens editing the same aspect constraint. See [Output Camera Contract](../../docs/panorama-output-camera-contract.md) for H/e definitions.

## Headless States, Revisions and Resources

The state union in `src/headless/session.ts` actually has seven states: created/initializing/ready/rendering/exporting/disposing/disposed; do not use the old “five-state” comment. Sessions own document, surfaces, media, frames and provider leases. Dispose and cancellation are host lifecycle operations, not GC substitutes.

The host reference implementation in `src/headless/in-memory.ts` preserves provider selections written into the document; describe reports actual lease identity and fallback diagnostics. Fallback neither overwrites authored selections nor hands original provider config to another identity; without a lease, the descriptor retains document selection.

`src/headless/project-command.ts` uses commandId/expectedRevision for idempotency and concurrency preconditions. Timeline edits and project transactions have separate protocol versions and parsers; transaction parsing validates wire data only, with execution through injected executors. The TS parser is not business authority.

Successful edits atomically commit related scenes/settings and one revision; undo/redo creates new revisions, while grouping merges history rather than forming an atomic transaction. Unsupported edits return structured edit-command-unsupported without partial writes.

`src/headless/portable-media.ts` represents host resources with data source/frame handles; closeMedia/releaseFrame/dispose explicitly end owned resources. SharedFrameBuffer in `src/headless/readback.ts` is a transport description, distinct from frame-pass readback carrying Uint8Array in `src/readback.ts`; old comments must not be used to invent a public release method.

Project files use `.rimp` and contain `ProjectDocumentBundle` (bundleVersion 1), not IndexedDB ProjectRecord. Media references may carry `source: { version: 1, kind, locator }`; this is location data, not file-access authorization, and absence means host resolution/reconnection is needed. Sharing serialization removes source locators by default, retaining media identity clues in metadata. Rust headless owns file parsing, stable serialization and validation; Web consumes them through WASM without a separate TypeScript business implementation. This additive contract does not change existing source-free ProjectDocument schema 2 documents.

Errors differ by boundary: manifest/grammar return validation results, codecs use CodecTerminalError, and Headless uses code/message/detail from `src/headless/engine-error.ts`. Concrete adapters must still map errors; declarations do not automatically isolate every failure.

## Host Catalog and Session Leases (Current)

The engine owns the catalog in `src/headless/host/provider-catalog.ts` and shares it across sessions; factory acquire receives sessionId/platform, and each session must receive a lease with an independent lifecycle. An underlying singleton may be shared only with reference counting and lease safety; releasing one session must not release another's resources. Factories own this responsibility; the catalog does not check returned objects for independence. register rejects duplicates by capability/providerId; unregister affects only later lookups, not existing leases.

Current resolution filters platforms first, then uses explicit preferred; without preferred, primary outranks fallback, with peers sorted by providerId localeCompare, independent of registration order. Session startup prioritizes project over user selections; explicit selections request only corresponding advertised capabilities, while without selections capabilities come from publicFallback but selection still follows catalog priority. Missing/incompatible selections may use only a compatible publicFallback covering all requested capabilities. After acquire/activation failure and candidate cleanup, at most that whole set is retried; cleanup failure stops fallback. READY is published after whole-set activation; final activation failure enters disposed without committing a project revision.

Current `in-memory.ts` queues commands and renders; a different-identity `project.set-provider` acquires candidate, validates candidate plus remaining live leases for compatibility, drains/deactivates old, activates candidate, then commits document/revision and lease, publishes project-patched/provider-changed, and disposes old. Acquire failure leaves the old lease untouched; activation-path candidate cleanup and old reactivation are attempted independently and failures are returned in structured detail. Compatibility uses the actual candidate and remaining live lease descriptors; unregistering or re-registering a factory cannot change compatibility metadata on an already acquired lease. Same identity does not rebuild the lease. The command/render queue serializes render against provider switches (reference renders have no asynchronous frame backend).

Distinguish sources from requirements: the [registry design](../../docs/plans/2026-08-18-engine-owned-provider-registry-design.md) and [implementation plan](../../docs/plans/2026-08-18-engine-owned-provider-registry-implementation.md) source the goals below, not evidence of current behavior.

## Confirmed Boundary Decisions

Maintainers ruled in Issue #47 that the following five items are **target contracts**; approval does not mean current implementation satisfies them:

- **Plugin compatibility policy**: method semantic/result changes are breaking and require a major upgrade; compatibility permits only purely additive changes without behavior changes. See [plugin API stability](../../docs/rimecut-plugin-api-stability.md); that document also contradictorily says semantic changes use minor. This decision takes precedence.
- **Schema/validator parity and configSchema gate**: before release, JSON Schema and TS validator decisions must agree; plugin-declared `configSchema` resources must be resolved before initialization, rejecting activation if unresolvable. Currently only `configSchema` path format is checked, not resource resolution: an implementation gap.
- **Portable namespace retains its data-only commitment**: host lifecycle interfaces and reference implementations belong only in `@rimecut/api/headless/host`. The portable barrel no longer exports them; consumers that instantiate the reference engine, catalog, or host helpers must import the explicit host subpath. Export-boundary regression tests cover both sides.
- **Old-provider recovery failure means fatal disposal**: the session cannot continue. TS cleanup now runs in the serialized command via the queue-safe disposal path, releases session resources and leases, and leaves the session terminal. If old-lease disposal fails after commit, the result is memoized as a fatal `provider-disposed` failure with `detail.committed: true`, so command replay cannot report an uncommitted switch.
- **Switch order and frame boundaries**: acquire→drain→deactivate→activate→commit→event→dispose. Commands and renders share the reference engine queue; an accepted in-flight render completes before provider drain starts. An injected asynchronous render executor participates in that same queue. Host backends remain responsible for their lease's drain contract and GPU completion.

Failure tests cover compatibility rejection before draining, independent candidate cleanup and old reactivation attempts, fatal resource disposal after failed recovery, committed cleanup failure replay, and event observers seeing committed state before the old lease is released. These reference tests do not establish real WebView/GPU target coverage.

## Verification Entry Points and Evidence Scope

- `src/__tests__/exports.test.ts`, `plugin-manifest.test.ts`, `codec-backend.test.ts`: public exports, portable-vs-host Headless boundary, declaration validation and router.
- `src/headless/host/provider-catalog.test.ts`, `provider-session-lifecycle.test.ts`: compatible resolution, acquire failure, switching, actual identity/saved intent and release.
- `__tests__/project-transaction-session.test.ts`, `headless-resource-lifecycle.test.ts`, `headless-readback-lifecycle.test.ts`: transaction/resource regression entries.
- `../../apps/web/src/lib/plugins/registry.ts`: plugin-consumer wiring; real host behavior needs further verification in the corresponding application.

Run the Bun tests above and this package's `typecheck`. In-memory reference implementations and contract tests are not real codec, GPU, export-quality or product/platform verification; this draft makes no such completion claims.

## Atomic Provider Selection

project.set-providers accepts a nonempty providers map of capability to ProviderSelection. Codec and GPU choices cross binding domains through this single command, with one revision and full candidate-set compatibility checking before any old resource drain. Host reference lifecycle order matches the Rust session; failed cleanup after commit remains committed and replayable. Selection controls await the authoritative result and preserve the executed identity with a diagnostic if a switch is rejected.
## Scene Content Replacement Transaction

`scene.replace-content` accepts a portable persisted scene reference for an already existing scene. The Rust executor requires the replacement ID to exist, preserves its current order, forbids changing main-scene identity, refreshes the payload hash, and atomically publishes the updated project scene set and derived timeline duration. It is distinct from `scene.insert`; an unknown scene is rejected and no partial content replacement is committed.

## Timeline preparation status

`timeline.clipStatusRanges` optionally returns a subscribable status source for a video occurrence. Plugins provide immutable half-open ranges in absolute source ticks. The host clips and retimes them to the element, displays pending gaps in gray, active work in blue, ready spans in green and unsupported or failed spans in red. No source means no strip. Strips do not receive pointer input. Providers release subscriptions on unmount and keep editing parameters independent of transient progress.
