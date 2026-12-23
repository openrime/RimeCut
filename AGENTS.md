# Agent and Contributor Guide

## Ownership

This repository is rimecut, the public host and shared engine. Requirements are in SPEC.md, cross-module boundaries in ARCHITECTURE.md and module contracts beside their source. Read the governing contract and consumers before changing a boundary.

Public owns Web/Tauri UI, public APIs, plugin frameworks, Web/WASM providers, public model operators and platform-neutral Rust business logic. Optional external providers depend on public contracts; Public must never depend on private packages, repositories, artifacts or credentials. Core startup must work with zero optional providers.

All product UI belongs in apps/web/src or its public plugin. Tauri consumes the same implementation through explicit service aliases and shims. Never duplicate editor behavior in another shell.

## Architecture and identities

Use capability contracts, registries and ProviderSet. Frameworks enumerate registered methods and provider-owned labels without concrete vendor imports, prefix branches or vendor allowlists. Reject duplicate identities with diagnostics. Missing optional providers must not block core startup.

Package, plugin, provider, capability, method and model IDs are distinct. Preserve persisted identities through migrations. Community packages use contributor-owned scopes and stable vendor slugs, never another vendor's identity. rimeflow names one vendor, not a mandatory community prefix.

Use plugin-<feature> for frameworks, provider-<vendor>-<feature> for implementations and provider-<vendor>-<runtime>-base for reusable runtimes. A model operator owns weights, provenance/checksums, tensor shapes, preprocessing, decode and postprocessing; it must not own sessions, execution-provider selection, runtime downloads, host registration or platform fallback. Adapters compose a single authoritative model with a runtime; do not copy weights, WGSL or postprocessing.

Opaque GPU/frame handles require a complete compatible provider combination. Probe/acquire before activation; failed startup must drain resources and restore the full public fallback. Cleanup failures and errors during active sessions remain diagnostic errors. Reuse the host gpu::GpuContext; avoid second long-lived devices, per-frame sessions/pipelines and unnecessary copies/readbacks.

Plugins own initialization, async drain, disposal and registry cleanup. Manifest provides match runtime manifest-source entries exactly. Preflight required capabilities before initialization. Plugin-owned WASM can consume shared compositor source but cannot copy it or exchange incompatible device/module handles.

## TypeScript and React

- Keep state/business logic in existing editor/store/services.
- Default to Next.js Server Components; use client only for hooks/browser state.
- Use top-level import type and public cross-package imports, never another package's src path.
- Prefer named exports; retain the Feature Module default export convention.
- Fixtures implement current contracts; never conceal missing fields with as unknown as.
- Provider translations use their namespace; frameworks consume label keys.

## Rust and GPU

- Production code outside main.rs and one-off benchmarks returns diagnostic Results instead of unwrap/expect.
- Every unsafe block requires a SAFETY comment describing ownership, lifetime and invariants.
- Avoid unnecessary allocation, clones, GPU/CPU copies, parsing and per-frame resources.
- Target dependencies use target-specific cfg sections, not development-host assumptions.
- Rust/TypeScript changes update generated bindings, host/Worker consumers, protocols, manifests and focused tests together. Rebuild generated bindings instead of hand-editing them.
- Preserve Web/native postprocessing parity and shared coordinates/tensor contracts.
- Format only changed Rust files.

The domain-neutral engine is maintained in the public openrime/rimeagent repository, retaining upstream provenance, MIT license and formatting requirements in its UPSTREAM.md. Web and Tauri must pin the same full Git commit and use public entry points; do not reintroduce an embedded engine. Editor tools/adapters belong in the host. Preserve BYOK and do not upload user media merely because a provider/tool was added.

## Builds and verification

Desktop updates check once at startup and manually from About, comparing distributor version, build time and supported platform. The status-bar chip opens the shared About UI. On Windows x86_64, Download update stages the ordinary NSIS installer and verifies its declared size and SHA-256; a separate Save, exit and install action flushes the current project before handing off to an acknowledged helper that waits for application exit, verifies the checksum again, then launches the installer in passive update mode and relaunches RimeCut. Failed downloads and handoffs remain retryable. macOS retains manual installation from the distributor-owned Releases page. Older metadata without installer checksums and distributors without a configured HTTPS download base retain manual installation. Build-owned configuration determines release and download URLs; renderer requests never supply URLs or local executable paths. Public GitHub and downstream channels remain independent; lower base versions and stale same-base builds are ignored. No updater plugin, signing key or in-place OTA archive is required.


Use the pinned Bun through node scripts/with-bun.mjs. Workspace installs through `with-bun.mjs` (or `bun run setup`) automatically build real WASM (`rust/wasm/pkg`) before `bun install` when `pkg` is missing (requiring Rust/`wasm-pack` on first-time install) and skip `build:wasm` when `pkg` already exists; run `bun run build:wasm` explicitly to rebuild after Rust changes:

```sh
node scripts/with-bun.mjs bun install --frozen-lockfile
bun run build:plugins:runtime
bun run typecheck
bun test
cargo test --workspace
```

Before pushing, run BIOME_BASE_REF=origin/main bun run lint:biome using your shell's environment syntax. GitHub first-import CI lints migration integration scripts and checks the public boundary, types, Rust logic, TypeScript tests, plugin artifacts and Web build. The legacy source tree has pre-existing whole-repository Biome diagnostics, so do not reformat unrelated imported files to make the initial migration pass. Maintain the GitHub workflow; downstream checks consume real generated WASM/plugin artifacts before installation. Private runner scheduling is not stored in this public repository. Do not assume internal registry fixtures or private runner images are available on GitHub-hosted runners.

Use focused behavioral tests that fail when changes are reverted. Reproduce bugs before fixing, then repeat the same path. Verify UI/loading changes on the real Web/Tauri surface. Shaders need validation/rendering evidence; model changes need operator and adapter parity. Host checks do not prove another OS, hardware or performance. Report unavailable target/toolchain evidence precisely.

The external starter is plugin-dev-template/. Keep API verification and instructions synchronized. Update root/module specifications to describe current behavior, not just historical proposals.

## Contribution discipline

Never add floating Git dependencies, duplicate public models/operators or compatibility aliases without an explicit support window. Limit Cargo/Bun lock changes to the intended dependency graph. Do not commit generated pkg/dist/WASM/native libraries, target directories, Tauri generated projects, test output, credentials, machine paths or user media.

Preserve unrelated work and isolate worktree build targets. One commit/PR handles one concern. Inspect the final diff, verify changes and sign off imperative commits with git commit -s and a FIX/NEW/REFACTOR/DOC/CI tag. Report security-sensitive findings privately through the existing project process.

Historical root docs are archived separately. Public builds and setup must not depend on that archive.
