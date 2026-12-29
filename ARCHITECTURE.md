---
id: rimecut-architecture
type: architecture-design
status: draft
title: Shared Core, Hosts, and Capability Architecture
parent: rimecut-goals
tags: [architecture]
---

# Shared Core, Hosts, and Capability Architecture

Shared codec policy lives in `@rimecut/api`: `CodecWorkQueue` bounds request replacement and invalidates obsolete publications; `PlaybackScheduler` admits and selects complete outputs; `CodecBufferBudget` and `CodecByteBudget` account within explicit domains; `CodecResourceScope` retires resources through adapter-owned callbacks. Metadata-only source admission applies the shared stereo invariant to native source owners. Web GOP/feed/reorder/VideoFrame mechanics and native packet rings/DPB/leases/fences/interop remain backend responsibilities. Workload caches and render targets stay isolated. The optional semantic `CodecSession` adapter is not a prerequisite for these policies and is not treated as a product-wide session migration.

## Layering and Dependency Direction

Product goals belong to `rimecut-goals`. This specification owns cross-module boundaries; local contracts remain in their module specifications. Engineering contribution rules and verification commands remain maintained in [AGENTS.md](AGENTS.md) and [README.md](README.md).

The shared React editor calls host services through the public API, plugin frameworks and capability selection; browser services/Workers and Tauri adapters send data to the public Rust core. Project transactions, timeline evaluation and deterministic transformations must not be reimplemented in each host. TypeScript owns the DOM, interactions, browser storage, scheduling, plugin loading and host wiring.

Dependency direction is app → plugin/provider → public contracts → core; feature framework → capability contract/registry → selected implementation. Model adapters compose model operators with runtimes and do not move model-specific logic into a generic runtime. Lower-level contracts must not depend upward on app UI, host state or concrete vendors.

## Hosts and Shared UI

The Web Next.js routes and Tauri React Router routes use the same editor under `apps/web/src`. Tauri replaces unavailable browser services through precise sub-entry aliases, shims and command bridges in `vite.config.ts`, rather than copying product features; any Tauri `@/` shim shadowing an `apps/web/src` module must preserve the shadowed module's full value and type export surface while Worker-owned execution paths bind Worker-local services directly rather than main-thread router facades. `apps/tauri/src-tauri/src/lib.rs` assembles native plugins, rendering and the Headless runtime, and cleans up owned sessions on page reload/window destruction.

Web calls the core through public bindings in `rust/wasm/src/wasm.rs`; native hosts and the CLI use Rust crates. Bindings are a transport boundary, not a second owner of business logic. Public core WASM and plugin-owned WASM are different module instances: plugins must declare binding compatibility and register the backend and construct the compositor in the same instance. Opaque handles from different devices must not be treated as interchangeable resources.

Desktop update state and About controls live in the shared Web UI. The Tauri adapter alone owns native download and installation commands. Windows installer selection re-fetches distributor metadata and validates version, platform, filename, size and SHA-256 before staging; only a native-owned verified installer can be handed to the post-exit helper. macOS keeps the ordinary release-page workflow. No installer URL, local path or shell command crosses from the renderer as authority.

## Plugins, Capabilities and Selection Authority

`RimeCutFeatureModule` defines main-thread/Worker initialization, handlers, providers, optional WASM and dispose. `PluginManifest` declares capabilities and platform requirements. The loader validates candidates and platforms first, then performs capability preflight and dependency ordering, and finally registers and initializes. Manifest-source declarations in `getProviders()` must match the manifest; missing or invalid plugins must be diagnosable and failures isolated.

Duplicate candidates and registration ID conflicts are different layers: candidate discovery may ignore lower-priority duplicates according to existing priority and record diagnostics; Provider/method registration must not silently overwrite a stable ID. Frameworks enumerate the public registry and do not infer behavior from vendor prefixes or package names.

Provider selection is project/session state. The project snapshot preserves user-written selections and configuration; the session descriptor expresses the Provider actually acquired and fallback diagnostics. Runtime fallback must not overwrite user intent. Persistent migrations of stable identities use existing normalization entry points rather than global replacement based on similar package or capability names.

## Portable Baseline and Resource Compatibility

The public baseline is WebCodecs, WebGPU, onnxruntime-web and Rust/WASM; native paths replace only corresponding stages through capability selection. The base editor must start with zero optional plugins: the loader retains Web codec/GPU baseline candidates. This does not mean every computation or NN feature remains available after disabling all optional plugins.

Capabilities that exchange GPU/media handles must resolve as a complete compatible set. Probe, acquire or activation failures must be diagnosed and use a complete compatible public fallback, not a half-native/half-Web resource combination. Codec availability does not imply ML runtime availability. Codec providers register through `@rimecut/api` (`CodecBackendExtension` with open `CodecBackendId`, `CodecProtocolDescriptor` major-version plus capability-flag negotiation, `PlaybackScheduler`, `CodecSession`, `CodecVideoCacheService`, and `CodecExportVideoCacheSession`) and `rimecut-plugin-api` (`ExternalTextureImportV1` / `GPU_RESOURCE_EXTERNAL_TEXTURE_IMPORT_V1`), owning their internal preview/export caches, slot pools, and platform synchronization callbacks while Public hosts dynamically discover `runtime.media.codec/v1` manifests without vendor-specific cache implementations or hardcoded plugin allowlists.

Sessions own long-lived resources; rendering/export and Provider switches must respect cancellation, in-flight operations and release ordering. Share `gpu::GpuContext`; do not create devices, pipelines, sessions or large buffers per frame. CPU readback is allowed only at explicit IPC, export or fallback boundaries; a native decode GPU path must not be misrepresented as zero-copy preview end to end. Host/core module specifications own the details of transport and release.

## Models and External Agents

Model operators own weights, provenance validation, input/output shapes, preprocessing shaders and decode/NMS. Inference runtimes own sessions, execution providers, tensor transport, caching, release and availability; they do not own model weights or postprocessing. Adapters compose these parts and must not copy models into another runtime package.

The Headless contract is independent of React/DOM; agent tools operate through stable editing/Headless contracts. The external public `openrime/rimeagent` repository owns the domain-neutral engine; `web-ai-domain` owns only RimeCut domain tools, skills, context and host adaptation. Web and Tauri pin the same complete Git commit in their manifests and the Bun lockfile, consuming the root, Vercel backend and Web storage public exports as TypeScript source without generated engine output. Engine provenance, MIT licensing and standalone tests live in that repository's UPSTREAM.md, LICENSE and tests. Dependency upgrades require host transport, recovery and bundling checks. Preserve BYOK; media must not implicitly leave the device because a tool was added.

## Contract Edges Between Core Modules

The application layer consists of `web-app` and `tauri-host`, which both consume `package-api`; Web consumes the Rust core through `core-wasm`, while Tauri/CLI consume the same crate contracts directly. `rust-rimecut-headless` manages project sessions and commits and delegates deterministic editing/evaluation to `rust-rimecut-timeline`; the latter depends on time and frame-description contracts, not the session layer. compositor combines GPU, effects, transitions and masks; transport and codec implementations do not belong to compositor.

Feature packages register capabilities through contracts: the gyro framework composes gyro-contract, telemetry and the shared gyro engine; the panorama framework consumes panorama-contract and stitch providers; the tracking framework consumes tracking-contract, and its LK and YOLO Providers use the public wiring. YOLO model assets/postprocessing belong to the model operator, while its runtime bridge belongs to the WebONNX package. MobileSAM also executes through a runtime executor; this does not transfer weight ownership to the runtime. This section records composition across sibling boundaries; each module specification documents its specific lifecycle and current implementation limitations.

## Delivery and Verification Infrastructure

`build-tooling` owns builds, generation, model preparation, staging and repository-boundary checks; `ci-environment` owns runtime images, runner/mirror and pipeline orchestration; `test-surfaces` owns executable surfaces and evidence collection. These represent artifact preparation, execution conditions and observable results respectively; a successful build or the existence of a manual job cannot replace platform acceptance. `plugin-template` is the starting point for public plugin contributions, not a user-project template or a new registration standard.

Internal application-domain wiring is described by sub-boundaries of `web-app` and `tauri-host`; public packages and core crates retain their contracts. Referencing an algorithm or model from an application Worker does not transfer source/asset ownership.

## Inspection Entry Points and Evidence Scope

Inspected `packages/api/src/feature-module.ts`, `default-provider-set.ts`, `headless/session.ts`, shared `EditorCore`, the plugin loader, Tauri aliases and host assembly, and WASM project-transaction/timeline entry points. The actual state type in `session.ts` has seven states; an old comment's “five states” is not a specification source.

This specification states architecture boundaries to follow and inspected entry points; it does not endorse every implementation path. Verification should combine API contract tests, affected Rust crates, real Web/Tauri/CLI media surfaces and target-platform measurements. These product verifications were not run during this documentation reconstruction; implementation discrepancies are recorded in the implementation coverage list and must not be silently corrected by documentation.
