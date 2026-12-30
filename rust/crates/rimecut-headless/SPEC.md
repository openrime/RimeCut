---
id: rust-rimecut-headless
type: module-design
status: draft
title: Project Session and Resource Lifecycle Core
parent: rimecut-architecture
depends-on: [rust-rimecut-timeline, rust-time]
---

## Responsibilities and Non-goals

This crate defines portable project/session contracts and provides reference implementations for an in-memory engine, transactional commits, edit history and resource lifecycle.
It does not own CLI/Tauri transport, UI, concrete decoders, GPU pipelines or encoders; actual execution uses host-injected drivers/providers.
Entry is [`src/lib.rs`](src/lib.rs); current `HEADLESS_API_VERSION` is 0.5.0 and project schema is 2.

## Project and Session Invariants

- `ProjectDocument` stores authored content and choices; scene payloads cross boundaries in owner/schema/hash envelopes.
- `snapshot()` returns authored provider pins from the document, rather than writing startup fallback results back into the project.
- `describe()` returns the active provider set and optional resolution, reflecting current leases and fallback diagnostics.
- Snapshot and describe may therefore have different provider identities; readers must not overwrite authored choices on that basis.
- The session checks expectedRevision for project/edit commands, then atomically commits a new revision.
- Idempotent acknowledgment of an applied commandId may refer to an old revision; obtain a fresh snapshot of the current document rather than overwriting it with an old acknowledgment.
- Failed, conflicting or unsupported edits must not partially modify documents; hosts must not bypass commits by manually incrementing revision.
- Document transactions replay deltas on owned paths; undo/redo commits new monotonic revisions rather than reversing the counter.
- Mixed history must preserve unrelated current media/provider state; grouping and conflict recovery belong to the session, not UI.

## Project File Boundaries

`project_file` owns `.rimp` bundle parsing, stable JSON serialization and exclusion of media bytes. Parsing checks bundle/document versions before decoding the current structure; future schemas return structured `project-schema-outdated`. Existing CLI bare ProjectDocument input remains readable; output is normalized to bundleVersion 1.

`ProjectMediaRef.source` is optional versioned location information using public MediaSourceKind; existing documents with it absent can open offline. A locator does not grant the host file permissions. Share mode removes source and existing metadata location fields without changing the input snapshot, scene or authored Provider selection; legacy inputs encoding paths in mediaId are rejected for sharing to avoid silent disclosure or rewriting clip references. File-read probing, reconnection and atomic writes belong to the host.

## Editing and Dependency Direction

`TimelineSdkExecutor` in [`src/timeline_runtime.rs`](src/timeline_runtime.rs) calls timeline pure editing, template synchronization and settings finalization.
`create_timeline_engine` injects the production edit executor; a custom in-memory engine without a configured executor explicitly returns unsupported.
This layer depends on `rimecut-timeline`, with no reverse dependency; timeline descriptor computation must not be described as a session commit.
Native consumer: [`../../../apps/tauri/src-tauri/src/headless/mod.rs`](../../../apps/tauri/src-tauri/src/headless/mod.rs); CLI: [`../rimecut-cli/src/serve.rs`](../rimecut-cli/src/serve.rs).

## Provider and Resource Lifecycle

- [`src/session.rs`](src/session.rs) defines the state vocabulary created, initializing, ready, rendering, exporting, disposing and disposed.
- [`src/provider.rs`](src/provider.rs) manages acquire/activate/drain/deactivate/dispose lease protocol and set compatibility.
- Interoperable providers must be selected as a compatible set; mismatched gpuBinding must not enter activation.
- Fallback is a runtime decision requiring explicit diagnostics; it must not be presented as an authored provider-pin change.
- [`src/session_renderer.rs`](src/session_renderer.rs) passes a fixed document revision to the host and returns opaque handles for genuinely retained resources.
- Frame handles contain no pixels; callers end ownership with release_frame, and drivers/providers may be released only after session resource cleanup.
- Driver failures must clean resources not returned to callers; shared-driver dispose_session ends only the specified session.
- Readback uses the small shared-memory descriptor in [`src/readback.rs`](src/readback.rs) for format, stride and transfer location, not pixels embedded in JSON.
- Export captures document/provider state and advances, reports progress and cancels through a job driver; encoding and materializing output remain host responsibilities. `ExportJobController` interleaves scheduled `AudioWindow` actions chronologically with `Frame` actions (emitting each pending audio window once `start_micros <= next_frame_pts_us`, plus trailing windows after the final frame) while keeping `completedMicroseconds` monotonic without advancing past unrendered video frames, so streaming MP4 muxers (Windows Media Foundation `IMFSinkWriter`, Apple `AVAssetWriter`, and WebCodecs/Mediabunny) do not experience multi-second stream skew or encoder surface-retention deadlocks. `InMemoryExportJob::with_async_driver` enforces driver-to-session `runtime.media.codec/v1` identity parity unless the request explicitly sets a non-web `encoderConfig.backend`: generic `"native"` permits independent native hardware encoding while the session decode lease stays on WebCodecs, and an explicit concrete provider ID (such as `"org.rimecut.native-windows"` or a third-party native codec ID forwarded by `TauriHeadlessSession`) validates exact parity against the driver's `provider_id()` rather than the session's decode provider, failing closed with `ProviderUnavailable` before initialization if the driver identity does not match.

## Current Catalog and Switching Implementation

The engine in [`src/in_memory.rs`](src/in_memory.rs) shares a catalog through `Arc<ProviderCatalog>`; sessions separately retain lease sets returned by acquire. Factories must provide independent per-session lifecycles; internal singletons may be shared only when reference-counted and lease-safe, and disposing one session must not end another's resources. `Arc` itself does not ensure isolation, and the catalog does not check whether factories return the same lease. The current Rust catalog rejects duplicate capability/providerId entries and lacks TS's unregister interface. Host registration batches use register_batch to validate all duplicate/conflicting keys under one catalog lock before publishing any factories, preventing partial registration on failure.

Resolution in [`src/provider.rs`](src/provider.rs) first filters platforms and prioritizes explicit preferred choices; otherwise primary wins, then provider_id string order, independently of HashMap registration/iteration order. Set acquisition traverses selected capabilities in sorted capability order so partial acquisition cleanup is deterministic; activation traversal remains a separate lifecycle concern. Session startup lets project choices override user choices; without explicit selection it directly pins the configured public_fallback identity (unlike TS's no-preferred path). Compatibility is checked after set acquisition and conflicts rejected before activation; in_memory manages full public-fallback retries and diagnostics, publishing READY only after the whole set activates. Final activation failure enters disposed. Mid-acquire factory failure disposes every previously acquired lease before returning the factory error.

In the current serialized command path, set-provider to a different identity acquires the candidate, validates it with the other active leases, drains/deactivates old, activates candidate, commits document/revision and replaces leases, publishes ProjectPatched/ProviderChanged, then disposes old; the same identity does not rebuild leases. Acquisition/activation failure does not commit selection/revision; failure paths independently attempt candidate disposal and reactivate old if its lease was deactivated, retaining cleanup/recovery errors in structured detail. Failed old-provider recovery runs full session teardown under the existing apply lock, rather than marking the session disposed while retaining resources. Old-lease disposal failure after commit terminates the session and returns a structured provider runtime error. Session render and command operations share the apply lock, so provider drain waits for any in-flight Rust render to complete.

These are source facts, not proof that differences are resolved. In Issue #47 maintainers established these three target contracts, with gaps awaiting implementation: the registry design (historical design archived separately) is authoritative; its implementation plan (historical design archived separately) places drain before acquire, inconsistent with the design, whose order takes precedence:

- The portable namespace is data-only, with lifecycle interfaces and reference implementations only under the `@rimecut/api/headless/host` subpath; export tests cover the migrated TS barrels.
- Old-provider recovery failure means fatal disposal, including export/render/provider resource teardown. The queue-safe cleanup helper is shared with ordinary disposal so fatal cleanup cannot deadlock by reacquiring the apply lock.
- Switching order is acquire→drain→deactivate→activate→commit→event→dispose. Full-set compatibility is validated before draining, and events precede old-lease disposal. The shared apply lock serializes render and commands; host lease drain implementations still own pending GPU work.

Rust reports candidate cleanup and old-provider recovery failures on the structured switch error (including `cleanupError`, `recoveryError`, and `recoveryFailed` details); the switch remains uncommitted. Old-lease disposal failure after commit performs full teardown and reports the committed revision rather than pretending selection was rolled back. Its structured failed command result is cached before returning; matching commandId/payload replay is resolved before the disposed guard, while new commands remain rejected. `provider_switch_replay` and the gated real-render test in `provider_lifecycle` cover these observable boundaries.

## Errors and Verification Entries

Structured `EngineError` distinguishes disposed, revision conflicts, command rejection, provider, render and other failures; see [`src/engine_error.rs`](src/engine_error.rs). Project transaction mutation helpers return errors for malformed wrappers, scene ordering, linked clip/transition structures and settings objects rather than relying on production `expect()` after validation.
The in-memory engine's ability to create sessions does not imply real-media renderability; paths without actual drivers provide no hardware-compatibility evidence.

- [`tests/idempotency.rs`](tests/idempotency.rs), [`tests/revision_counter_domain.rs`](tests/revision_counter_domain.rs): retry and revision.
- [`tests/project_transaction_session.rs`](tests/project_transaction_session.rs), [`tests/edit_history.rs`](tests/edit_history.rs): transactions and history.
- [`tests/provider_lifecycle.rs`](tests/provider_lifecycle.rs), [`tests/provider_identity_migration.rs`](tests/provider_identity_migration.rs): leases/identity.
- [`tests/resource_lifecycle.rs`](tests/resource_lifecycle.rs), [`tests/session_render_resources.rs`](tests/session_render_resources.rs), [`tests/readback_lifecycle.rs`](tests/readback_lifecycle.rs): resource responsibilities.
- Run `cargo test -p rimecut-headless`; this work only inspected code/references and claims no test, real-provider or cross-platform verification.

### Host preparation of generated session identity

`InMemoryHeadlessEngine::open_session_with_prepare` is a hidden concrete-host seam:
a synchronous fallible callback runs after identity generation and document validation,
before any provider acquisition/initialization. Tauri uses it to reserve WebView
ownership and Worker dispatch for persisted pins. The public `HeadlessEngine` open
uses a no-op callback; ID generation, authored pins and catalog resolution are unchanged.

## Atomic Runtime Provider Sets

project.set-providers carries a nonempty providers map and updates all named selections in one revision. It uses the same serialized lifecycle as project.set-provider: acquire every changed lease, validate the proposed full set before touching the old leases, drain all, deactivate all, activate all, commit once, publish events, and dispose all retired leases. Failure attempts every candidate cleanup and old-lease recovery; failed recovery disposes the session. A disposal failure after commit retains committed: true and the committed revision. Fatal failed results are cached for identical commandId/payload replay. Omitted capabilities retain their leases and selections.
## Scene Content Replacement

`scene.replace-content` is a distinct atomic project operation for an existing scene identity. The executor preserves current order, requires the original main/non-main role, refreshes the scene reference hash, recomputes project duration and rejects a missing target without changing the document. It uses the normal project transaction history and revision path so a template parameter reapplication publishes one reversible project commit.
