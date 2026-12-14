---
id: web-app
type: module-design
status: draft
title: Shared Web Editor and Application
parent: rimecut-architecture
depends-on: [package-api, core-wasm]
---

# Shared Web Editor and Application

## Responsibilities and Non-Responsibilities

The Web application owns Next.js site/service entry points, the shared React editor, application state, and browser execution wiring. Tauri reuses this product UI through aliases; host differences must not evolve into a second feature implementation here. Cross-layer boundaries belong to `rimecut-architecture`.

`EditorCore` assembles project, scene, timeline, media, playback, rendering, save, audio, selection, and other managers; UI accesses business state through existing services/stores/managers. It is not another owner of platform-neutral editing algorithms. Deterministic editing/project transactions use public Headless contracts and Rust/WASM execution entry points; independent project semantics must not be reconstructed from React local state.

## Main Internal Boundaries

Components/hooks and managers connect product interactions; domain adaptation in lib passes user intent, project documents, plugin capabilities, and media resources to services; renderer/cache/Worker handle browser scheduling and resource transport. Persistence, browser media handles, and server databases have different lifecycles; runtime handles must not be written as portable project data.

Server-side responsibilities of site routes and APIs are not the editing core. Tauri avoids Next.js service dependencies through shims. Public API packages, feature frameworks, Providers, and model packages are consumed through workspace exports; current Provider combinations are assembled through explicit registration/catalogs rather than spreading vendor imports into product UI.

The shared Projects header exposes `.rimp` import through a square outline file-import icon button beside New Project. Its localized import label supplies the accessible name and hover title; the decorative icon is hidden from assistive technology. The control stays disabled while project data initializes or an import runs, and opens the existing `.rimp` file input and store import flow before navigating to the imported editor.

## Sub-boundaries and Dependency Wiring

Shared components/hooks/UI stores in `web-interaction-state` submit business intent through `web-editor-core`, without owning another project. Timeline gestures, snapping, and animation-channel entry points belong to `web-timeline-interaction`, with core evaluation still in Rust; template archives, bindings, and asset remapping belong to `web-template-assets`.

`web-editor-core` connects session projections in `web-headless-adapter` with persistence in `web-storage`. `web-media-ingest` handles sources and admission, then `web-video-cache` manages occurrence decoding; `web-renderer` materializes and presents frames, `web-export` binds export jobs/destinations, and `web-thumbnail-cache` owns independent sampling and strip caching, without conflating decoded-frame ownership.

`web-plugin-host` owns candidate validation, registration, parameters, and capability wiring; `web-inference-host` manages Worker registration and scheduling. Interactive model masks belong to `web-pixelmask`, and telemetry gauges to `web-gauge-runtime`; they consume model/runtime and telemetry contracts, without owning those underlying sources.

`web-ai-domain` wires domain tools for the independent external `openrime/rimeagent` engine pinned to the same full Git commit by Web and Tauri. Next.js explicitly transpiles the installed rimeagent TypeScript source through `transpilePackages`; no generated engine dist is needed. `web-genai-tasks` owns explicit remote generation tasks and result import; default agent-message rules cannot replace outbound boundaries for media generation. `web-i18n` provides shared language state and plugin translations, and `web-site-services` manages pages and server adaptation; the server database and local project library are not the same persistence domain.

`web-animation-adapter` covers channel/time-conversion wiring for animation/movement/retime; `web-audio-mixing` owns browser resource contracts for audio preparation, mixing, and export windows. `web-waveform-cache`, `web-transcription`, and `web-scope-analysis` respectively own waveform, transcription Worker, and scope-analysis lifecycles. `web-tracking-integration` owns tracking results and wiring that bakes them into projects, without replacing plugins or algorithm Providers.

Small static definitions, graphics/effect/mask registration, and display adaptation such as text/fonts/stickers/background/gradients are jointly covered by this module and the corresponding renderer, timeline, and interaction sub-boundaries, rather than per-file specs; see the implementation coverage inventory for specific ownership. Coverage of auxiliary directories by higher-level specs does not mean every file and error branch has been audited.

## Initialization, State, and Release

`ensureRegistries()` coalesces concurrent initialization and clears its cached Promise on failure for retry; default effects/masks/transitions, plugin parameters, and templates register in its initialization chain. The plugin loader performs manifest/platform checks, capability preflight, dependency ordering, and isolated diagnostics; invalid optional candidates do not abort all loading.

Once a Headless session is bound, project, scene, and media managers connect through the same adapter; codec settings project into project Provider locks. User intent in the snapshot and actual runtime fallback must remain separate according to the public API; the backend shown in UI must not be written back into persisted configuration.

The video cache collects source/instanceKey from actual timeline media occurrences; scene, media, or timeline changes trigger recomputation, and removed entries should release their pipelines. Cancellation/draining of browser export and rendering tasks follows each service's lifecycle; `EditorCore.reset()` merely nulling the singleton must not be interpreted as releasing all external resources.

## Inspection Entry Points and Verification

Entry points: [core assembly](src/core/index.ts), [plugin loading](src/lib/plugins/loader.ts), and [Worker Headless wiring](src/lib/headless/worker-host-engine.ts). The latter requires all canonical edit, project transaction, and history WASM bindings, otherwise failing explicitly rather than silently falling back to another editing implementation.

Verification entry points: `src/core/managers/__tests__/headless-project-adapter.test.ts`, `src/core/managers/__tests__/media-manager-session-lifecycle.test.ts`, `src/services/renderer/compositor/__tests__/session-release.test.ts`, and root-level `bun run typecheck` and `bun run test:e2e:web:core`. This package-level body was checked against source and test entry points; the second batch added the responsibility sub-specs above, but spec coverage still does not mean all source branches or product runtime acceptance are complete. Executed local checks and unverified scope are recorded in the implementation coverage inventory; pending commands are not passing results.
