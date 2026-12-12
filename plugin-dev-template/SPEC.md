---
id: plugin-template-historical
type: module-design
status: draft
title: Public Plugin Development Template
parent: rimecut-architecture
depends-on: [package-api]
references: [web-plugin-host, build-tooling]
---

# Public Plugin Development Template

## Ownership and Non-goals

This directory owns minimal external-plugin source, manifest, typecheck/build settings and development instructions.
It is outside root `apps/*` and `packages/*` workspaces; root installation/build does not imply template acceptance.
Public types and manifest validation belong to `packages/api`; discovery, preflight, loading and failure isolation belong to the host framework.
This template is not a decoder, Provider, complete format implementation, React UI, native-library or WASM distribution example.
Follow root AGENTS vendor-neutrality and owned-namespace rules, without copying host UI or depending on internal state.

## Source and Identity Contracts

`src/index.ts` only type-imports `AnyInjectionHandler`, `RimeCutFeatureModule`, and default-exports a Feature Module.
Module ID, handler featureId and `package.json` `rimecut-plugin.id` are currently all `example`.
Derived plugins must coordinate these identities, not infer module/Provider/capability identity from npm package names.
`media.formatRegister` declares `.example`, `video/mp4`, video and mp4 container.
`media.typeDetect` checks filename suffixes case-insensitively, returning undefined for non-`.example`.
It neither reads media bytes nor probes streams, and does not implement `.example` decoding or correct playback.
The module has no providers, init/dispose, resource creation or asynchronous tasks; this does not mean complex plugins may omit lifecycle management.
Capability extensions should use existing public declaration/registration contracts and handle unavailability, initialization failure and release.

## Configuration and Artifacts

`package.json` declares ESM, main `dist/index.js`, types `dist/index.d.ts`, and files listing only dist.
The package is currently private with an example scope, not guaranteed published or directly distributable.
The manifest declares content type, API semver range and six platform categories; declarations do not mean per-platform verification.
API is a peer/dev dependency; runtime code uses only type contracts, without host `@/` paths.
`tsconfig.json` uses ES2022, ESNext, Bundler resolution and strict, checks only src and defaults to no emit.
`bun run typecheck` runs `tsc --noEmit`; `bun run build` uses tsup for ESM/declarations and clears old output.
The two dist files are derived artifacts; source ownership remains in configuration/src.
Passing types proves only static resolution; successful packaging does not prove correct host loading, manifest or media functionality.

## Host and Staging Boundaries

`README.md` describes installing, checking and building, then linking the whole package directory into the desktop development-plugin directory.
`RIMECUT_PLUGINS_DIR` points to a discovery directory containing multiple packages, not a single JS file treated as a complete plugin.
The template follows README's single-file ESM convention; React UI distribution should await a stable shared-runtime mechanism.
Host split-ESM-graph support does not change the minimal template convention or guarantee arbitrary bare imports.
`RIMECUT_PLUGIN_STAGE_DIR` is external build input to `scripts/stage-plugins.mjs`, distinct from development discovery variables.
Staging checks identity, manifest, platform, entry/assets and relative script graphs; it does not initialize Feature Modules.
Hosts must still check apiVersion, platforms, requires and module identity, diagnosing failures and isolating the current plugin.
The public baseline must still start with zero optional plugins; the template has no privilege to replace core behavior.

## Failures and Evidence Limits

Identity mismatches, missing entries and API/platform incompatibility should lead back to manifests, builds and host diagnostics, not loading despite ignored errors.
Detection returning video does not imply decodability; acceptance must distinguish handler calls, import results and real media output.
New assets/native libraries/WASM require separately declared contracts and cleanup paths, without implicit host-file paths.
Platform lists do not prove browser discovery, packaged loading or mobile-device compatibility; contributors own licensing and asset distribution.

## Inspection and Verification Entries

This work fully read `README.md`, `package.json`, `tsconfig.json`, `src/index.ts`, comparing root AGENTS and architecture.
Future steps from the template directory: `bun install`, `bun run typecheck`, `bun run build`, then integrate into a development host per README.
Runtime acceptance checks default export/ID, positive/negative cases for both handlers, failure isolation and actual import of supported media.
External staging additionally uses `scripts/stage-plugins.mjs` and retains host logs, not only dist.
This work did not install, build, test or launch hosts; actual dependency resolution, discovery, media behavior and all target platforms remain unconfirmed.
