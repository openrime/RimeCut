---
id: web-plugin-host
type: submodule-design
status: draft
title: Plugin Loading, Registration, and Capability Wiring
parent: web-app
depends-on: [package-api]
---

# Plugin Loading, Registration, and Capability Wiring

## Ownership and Public Interfaces

This layer owns candidate discovery, main-thread registration, injection-point dispatch, and capability/codec service wiring; feature semantics and Provider implementations remain with their packages.
The authoritative interface is [feature-module.ts](../../../../../packages/api/src/feature-module.ts): init, initWorker, handlers, providers, optional WASM, and dispose.
`PluginHostServices` accesses editor/UI/host and capability queries; `WorkerPluginServices` provides only assets and is not the same host object.
[host-provider.tsx](host-provider.tsx) adapts the shared editor into PluginHost; getters requiring a host throw when it is not mounted.
Plugin code executes in the same realm as the host, not a security sandbox; UI/Worker separation is an import/service boundary, not a permission-isolation guarantee.

## Candidate Priority and Loading Stages

Candidate order in [loader.ts](loader.ts) is bundled → local discovery → static; an already loaded copy with the same manifest ID takes precedence.
Invalid manifests/unsupported platforms are skipped first; distinct manifest IDs import their candidate modules concurrently, while candidates sharing a manifest ID try `load()` sequentially in priority order so module load failures fall through to lower-priority same-ID candidates and accepted modules reassemble in original declaration order.
Successful load immediately wins its manifest-ID group; if capability preflight later rejects it, a lower-priority same-ID candidate is not enabled automatically. Foreground plugin imports and `featureRegistry.register` initialization steps publish plugin labels and `(current/total)` counts to the project-loading progress channel.
Candidate priority and runtime registration ID conflict are separate stages, not later loads overwriting earlier ones.
`NEXT_PUBLIC_DISABLE_PLUGINS` retains Web codec/GPU static candidates and disables local/optional static lists; explicit bundled lists still precede them.
This provides a baseline, not a promise that all NN/compute features remain after optional modules are disabled.
`loadPlugins()` caches one Promise; unlike EditorCore, it does not clear the cache on failure or guarantee retry.
Local discovery exceptions are logged and return an empty set; an individual candidate load failure is isolated and does not abort all optional modules.

## Capability Preflight, Dependencies, and Registration

[capability-registry.ts](capability-registry.ts) accepts only source manifest, valid capability grammar, and matching manifest/runtime capability sets.
The legacy-adapter exemption in old comments is not the implementation contract; panorama stitch also checks the output camera contract.
Preflight computes requiresCapabilities across all candidates and transitively removes candidates whose dependencies are lost, before any init.
[dependency-order.ts](dependency-order.ts) sorts feature requires; the loader then checks features/capabilities against the live registry, so failed dependencies do not incorrectly initialize consumers.
[registry.ts](registry.ts) checks module/manifest ID and handler.featureId; Provider declarations are validated before and after init.
Initialization failure rolls back capability installation and attempts dispose; dispose exceptions are logged without masking the original initialization failure.
Duplicate feature IDs are logged and skipped; duplicate `(capability, providerId)` retains the original owner, warns, and skips the conflicting item.
The latter neither hard-rejects the whole plugin nor overwrites it; other nonconflicting Providers may still install, so registration is not strictly atomic.
Duplicate/incompatible codec backends are also logged and skipped; the generic dispatcher collects handlers and is not replaced by method-registry uniqueness contracts.

## Selection, Invocation, and Resource Lifecycle

[capability-lookup.ts](capability-lookup.ts) consumes project/preference selections; candidate discovery order must not masquerade as Provider selection.
The registry's simplified ProviderSet resolver chooses the first registered entry without an explicit pin; this is a **confirmed contract** (Issue #47 decision), not silent fallback. It applies only to this simplified resolver, and callers must still resolve complete compatible sets; without a pin they must not choose a different registered non-first Provider or partially mix sets.
Fallback must supply the whole requested set, not combine partial public GPU and native codec; this resolver itself does not prove opaque-handle compatibility.
The codec router installs selected texture/media/compositor as a set, overriding generic extensions to avoid splitting a backend's resource combination.
Startup resolves codec preferences against registered backends. When a persisted backend is absent, that operation starts with Web for the current session and leaves the stored preference available to other builds. Explicit switches still report backend failures.
If a registered native backend fails capability probing or activation during startup, the host records its diagnostic, awaits backend deactivation and owned compositor cleanup, and then selects Web for that operation. Decode service rebuilding and provider-lock projection use the resulting complete Web codec/GPU selection before project initialization. This recovery does not rewrite saved preferences or change explicit switching/runtime error policy; failed cleanup prevents that operation's fallback and leaves its original terminal error visible.
Disabling or switching decode—including when `providerLockSink` is bound—preflights candidate registration and decode availability before tearing down an active backend, transitions `decode.selected` to `null` while awaiting outgoing `deactivate` and owned `compositorHost.releaseSessionResources` (before rebuilding host services to fallback), projects the selection through `providerLockSink` to session locks, runs incoming `activate`, and commits under the single transition epoch while skipping redundant `confirmSessionCodecProvider` rebuilds when the session reports the already-confirmed decode backend.
[dispatcher.ts](dispatcher.ts) invokes in ascending priority order and isolates handler exceptions except for an [explicit required-frame failure](../../services/renderer/SPEC.md#frame-and-surface-resources); a Promise from a synchronous injection point is an error.
Media admission/telemetry exceptions produce explicit rejection/error results, not unclaimed media.
unregister attempts dispose, then removes handlers, capabilities, owned codec backends, and the module record; clear attempts dispose in reverse order.
`resolveRequires()` can report invalid dependencies, but unregister does not cascade-unload consumers or guarantee all plugin-owned resources are released.

## UI and Worker Realms

[plugin-candidates.ts](plugin-candidates.ts) declares optional loadWorker; successful main-thread loading does not mean the Worker registry or module instance exists in sync.
[worker-panorama-provider.ts](../headless/worker-panorama-provider.ts) loads only stitch candidates with loadWorker concurrently while preserving candidate priority order, serving worker placement and available modes through initWorker/assets; Web and Tauri headless Workers initialize their Gyro and Panorama Worker provider sets in parallel.
The runtime starts after the native bridge is installed and resets when compositor changes; implicit state from an old GPU store cannot be reused.
[worker-gyro-provider.ts](../headless/worker-gyro-provider.ts) is an exception: it filters pipelines by two capabilities then calls load, rather than uniformly requiring loadWorker.
It requires fusion/filter to share providerId and methodCatalog and support Worker; on failure it attempts dispose and continues, throwing if all fail.
Thus not all Worker plugins currently go through loadWorker/full main-thread preflight; packages and dedicated loaders enforce Worker-safe dependencies.

## Deferred Activation

Manifest `activation` is opt-in and validated by `@rimecut/api`. Deferral additionally requires the host-owned audited candidate ID allowlist; an external/local plugin cannot authorize itself by setting a manifest field. Only allowlisted content modules without providers may defer on a positively identified empty project. Provider candidates remain in their original candidate sequence in the foreground to preserve first-registration selection. Unknown, duplicated, data-bearing, or dependency-ambiguous project/plugin metadata fails closed. Tauri discovery returns manifest-backed lazy loaders: scanning and staging source does not execute external module code. Deferred modules are serialized and deduplicated; explicit waits drain the same queue, and media probes/imports wait for registration before dispatch. Derived parameter application is key-idempotent and republishes after activation.

## Startup Diagnostics

`startup-timing.ts` emits realm-local `[startup-timing]` JSON records for discovery, individual imports/initialization, codec selection, and the editor/core startup boundaries. Records contain phase, elapsed milliseconds, outcome and optionally the manifest plugin ID; they do not retain operation values, errors, project IDs, sources or filesystem paths. Diagnostic sink failures cannot fail startup. These durations describe nested operations and must not be summed as independent elapsed time; they are not cross-realm readiness or navigation-to-editable measurements.

## Evidence and Open Scope

The following is source/test-reading evidence, not tests or real host verification executed in this review, and not a complete plugin-subsystem audit.
- [capability-registry.test.ts](__tests__/capability-registry.test.ts): declaration matching, legacy rejection, first-owner retention, missing pins, and complete fallback.
- [plugin-candidates.test.ts](plugin-candidates.test.ts): public candidate identity, dependency order, and WASM asset resolver.
- Future dedicated Worker-path verification entry points: [worker-gyro-provider.test.ts](../headless/__tests__/worker-gyro-provider.test.ts), [worker-panorama-runtime.test.ts](../headless/worker-panorama-runtime.test.ts).

unregister does not explicitly delete individual-module wasmProviders entries, and the host-provider effect has no cleanup clearing the host; disappearance of all references after unload is not promised.
There is no unified teardown protocol for loadPromise, i18n merging, or derived-registry reload/hot-unload consistency; this draft does not describe them as resolved.
