---
id: build-tooling
type: module-design
status: draft
title: Build, Asset Staging, and Repository Verification Tools
parent: rimecut-architecture
---

# Build, Asset Staging and Repository Verification Tools

## Ownership and Non-goals

This directory owns build orchestration, derived-artifact copying, cleanup, repository-boundary checks and evidence production/verification entries.
It does not own media algorithms, public plugin types, model weights or host business logic; these remain with their crates/packages.
The performance browser-driver aborts current warmup/sampling on the first GPU/panic/preview-render error, retains the case's first error, stops playback/observers and does not continue that case's later preview/export; normal workloads, windows and thresholds are unchanged. See the [performance contract](../tests/performance/README.md).
Root `package.json` owns commands/workspace wiring; `turbo.json` owns task dependencies/cache declarations.
Root `bunfig.toml`, `biome.json`, `tsconfig.json`, `.npmrc` and `.cargo/config.toml` constrain testing, checks, resolution and build environments respectively; this spec does not replace configuration.
`prepare-cargo-vendor.mjs` runs standard `cargo vendor --locked --versioned-dirs --respect-source-config` over the Public workspace and records its lock digest and pipeline/commit identity in a generated source artifact. It does not regenerate the lock or implement a registry client. `prepare-windows-cargo-home.mjs` selects this same-pipeline directory source after checking provenance and path containment; required consumers fail on a missing artifact. Cargo verifies vendored package/file checksums, and strict Turbo build children retain this Cargo home and selected toolchain/cache locations. For jobs without source compilation the helper can retain the maintained base-image registry policy; it never copies machine credentials or changes TLS validation. Registry/Git stores reuse existing runner caches and developer Cargo configuration stays untouched. Regression executes an actual Turbo child and an offline Cargo dependency build, rejects modified source/lock/provenance, and verifies unexpected job configuration fails closed.
Pipeline scheduling belongs to `../ci/SPEC.md`; test surfaces and acceptance scope belong to `../tests/SPEC.md`.

## Builds and Artifacts

The optional `installers.windows-x86_64` manifest object contains the exact versioned NSIS filename, byte size and SHA-256 calculated from the uploaded artifact. Manifest production streams the checksum and rejects a Windows filename that does not match the release version. It accepts either one supported platform or both, rejects an empty artifact set, and lists only the installers currently present. `prepare` supplies the Public HTTPS `downloadBaseUrl` separately from the release-page base; downstream distributors must supply their own download base (and explicit `allowHttp` if self-hosted over plain HTTP without an HTTPS endpoint) to enable installation. macOS still publishes its ordinary DMG and advertises manual installation.

Desktop release uses separate manual Windows and macOS workflows without time inputs. Each reads the selected workflow commit's committer timestamp through `git show -s --format=%ct github.sha` and passes the exact Unix seconds through the installer build and advisory manifest. The shared `publicVersionSuffix` derives the existing UTC hour suffix from that timestamp; job start time, runner timezone and reruns do not change the identity. Publication concurrency is shared by commit SHA. Each workflow builds one ordinary installer, uploads it to the shared versioned GitHub Release, regenerates `latest.json` from all platform assets currently attached, and publishes the release immediately after its own installer succeeds. A later run on the same commit can add the other platform and update the manifest without unpublishing the release. No signing variables, updater archives or .sig files are required. macOS remains Apple Silicon-only; existing E2E/performance disablement remains in force.


Ordinary E2E remains disabled on all platforms by explicit user request due to execution cost. performance-test also remains disabled. Build, lint, type, unit and Rust-logic checks stay enabled. The completed hardware diagnostic is manual-only (workflow_dispatch), with no PR/push trigger; its source and previous evidence remain available. Re-enabling E2E requires a new user instruction and does not imply a change to the prefer-hardware export policy.

Publication checks out the exact workflow commit and locates its single installer recursively inside the downloaded artifact, preserving nested build directories and spaces in filenames. Missing or duplicate installers fail before upload; a draft remains pending when the other platform has not uploaded its installer.

All macOS CI and desktop release jobs use Apple Silicon only. The independent platform workflows build Windows x86_64 and macOS aarch64 on macos-15, verify the macOS host is arm64, and reject Intel macOS assets from the complete Public updater manifest.

The Apple Silicon-only encoder probe uses macos-15 and asserts uname -m is arm64 before Chrome starts, so Intel runners cannot enter the evidence set. GitHub retired macos-14 on 2026-11-02.

The manual-only Apple Silicon encoder diagnostic retains its recorded Windows/Apple VM observations without participating in PR or release checks. It uses the same actual-frame probe; unsupported results are diagnostic outcomes, and browser startup/transport failures fail the job.


On a fresh checkout, `rust/wasm/pkg` must exist before frontend installation can resolve its `file:` dependencies. Workspace `bun install` / `bun i` invocations routed through `with-bun.mjs` (and root `bun run setup`) check `hasBuiltWasmPackage` (`package.json` with a valid name, `<stem>.js`, and non-empty `<stem>_bg.wasm`): when `rust/wasm/pkg` is missing or incomplete, `with-bun.mjs` automatically invokes `build-wasm.mjs --skip-install-refresh` before launching pinned Bun (failing early with actionable Rust/`wasm-pack` setup guidance if prerequisites are missing); when `rust/wasm/pkg` already exists, `with-bun.mjs` skips `build:wasm` entirely without requiring Rust or `wasm-pack`. Non-workspace `--cwd` installs (such as `tests/ui_automation` or external consumer directories) bypass core WASM checks. No placeholder bindings or lock regeneration are part of setup.

`ci-cargo-fetch.mjs` supplies macOS Rust/native and portable Rust jobs with locked dependency preparation: offline cache check, bounded original-source fetch, configured Git mirror fallback and a final offline verification. Git URL rewriting uses a temporary configuration removed after the transaction, without changing the dependency URL/revision, developer settings or TLS policy. Linux retains its existing cache/quarantine/fetch helper, and Windows consumers retain the same-pipeline Cargo source artifact.

`build:plugins:runtime` prepares model/ORT assets, builds the API and tracking/inference contracts before plugins, then builds the YOLO provider after tracking WASM generation. The provider owns the emitted main entry, Worker bundle and relative WASM asset required by the shared Web/Tauri consumers. GitHub CI runs this same root command and publishes the declared contract and provider artifacts.
`build-wasm.mjs` builds public bundler-target WASM by default, retaining unstable Web API flags; SIMD is explicit opt-in (`--simd`). It supports `--if-missing` to skip rebuilding when a complete package already exists (without checking Rust/`wasm-pack` or running install refresh), verifies Rust (`rustc`/`cargo`) and `wasm-pack` availability before spawning `wasm-pack`, checks generated manifests, adjusts package names/startup calls as needed, cleans stale nested workspace copies, and refreshes local installs when `node_modules` exists unless `--skip-install-refresh` is passed; failures exit nonzero.
`build-plugin-wasm.mjs` clears specified output and builds plugins with web target/SIMD using an independent `target/wasm-pack` graph.
`stage-plugin-wasm.mjs` only copies specified binaries to plugin `dist` and removes old `dist/wasm`; it does not generate bindings.
`build-tauri.mjs` forwards host-build arguments; Android removes bundles arguments, and WebDriver features are explicitly passed into the frontend environment.
`build-export-bundle.mjs` generates `dist/cli-export` from the existing Headless export page, copying WASM vendors and rewriting browser-loading glue.
Successful export-bundle generation does not prove encoding/download success; glue export parsing and runtime loading still need verification.

### iOS Native Framework Packaging

build-ios.mjs accepts staged plugin manifests, one RIMECUT_IOS_TARGET and a configured Xcode environment. It resolves declared dylibs inside each plugin's dist/native, checks the selected architecture and iOS/device-versus-simulator build platform, rejects duplicate names, and generates iOS 14 framework metadata. Library identities and references to other declared runtime dylibs become framework @rpath paths; an unbundled non-system dependency is a build error.

The script preserves the source stage and creates a separate resource copy without loose dylib/so/DLL files. Its derived Tauri configuration supplies that resource mapping, the exact framework list and the app's iOS 14 minimum version to ios init/build. Regeneration updates embedding/signing inputs when plugins change; Xcode performs signing with the caller's configured team. A missing stage is allowed for zero optional providers, but missing declared files, target mismatches and failed tools do not silently downgrade to another packaging path. Info.ios.plist supplies Photos add-only permission text; native compilation and export algorithms are outside this script's ownership. Generated framework trees, configuration and Xcode projects remain untracked artifacts.

The packager reads base and iOS-specific Tauri configuration before writing its override. Each host framework field must be an array or absent/null; other shapes fail before project generation. Existing host framework paths are preserved and merged with generated plugin frameworks; duplicate identical paths collapse, while equal identities at different paths fail closed. The apps/tauri debug entry passes --debug explicitly.

## Staging and Cleanup Boundaries

`stage-plugins.mjs` first rebuilds the target staging directory; there is no default built-in plugin-directory list.
Resolved external `RIMECUT_PLUGIN_STAGE_DIR` must lie outside the repository; each package uses public manifest validation and directory-name/ID checks.
Plugin main entries must be inside `dist`, native/runtime libraries inside `dist/native`; declared WASM/assets must remain within the plugin.
Packages are filtered by target platform; duplicate IDs, missing files and Windows-solver artifacts on non-Windows are rejected.
`staged-module-graph.mjs` resolves relative JS/MJS and literal dynamic imports, then copies the complete script graph.
Path escapes, cross-root symlinks, cycles, unparseable source and graph-budget excess error explicitly; bare imports are left to host-runtime allowlists.
This is not a security sandbox for arbitrary plugin code and does not prove hosts supply all bare namespaces.
`clean-plugins.mjs` first stages, then removes runtime plugins directories from each profile under `.cargo-targets` and explicit target roots.
Thus both clean/stage have deletion side effects and are not read-only diagnostics; failure does not guarantee old staging remains intact.
`prepare-model.mjs` checks canonical-source size/SHA-256 then copies derived YOLO/MobileSAM assets, without downloading or redefining models.
`stage-ort-wasm.mjs` requires eight installed ORT loader/WASM variants, then copies them into Web/Tauri public directories.
These public, pkg, dist, resources/plugins and target outputs are neither source owners nor execution evidence.

## Boundaries and Evidence Limits

Generated, installed and private-checkout directories are excluded; passing only means scanned text meets rules, not whole-repository dependency/runtime isolation.
`ci-build-artifacts.mjs` records/rechecks core WASM, public-plugin file sets, sizes, digests and commit/pipeline.
`ci-artifacts.mjs` selects delivery roles and generates manifests/SHA256SUMS; currently it supports only macOS, Windows and Android.
`product-evidence.mjs` writes observations and checks fixed oracles, revision chains, protocols, digests and file containment, prohibiting oracle regeneration from runs.
`verify-contract-lanes.mjs` combines TS/WASM and CLI logs, fixed case sets and provenance of Cargo-produced binaries.
Integrity/provenance consistency is not cryptographic execution proof; actual commands/failure logs from trusted runners must also be inspected.
`generate-release-evidence.mjs` outputs SBOM, license, model and patent manifests, retaining partial/pending defaults.
Manifest generation is not release approval: release validation requires complete dependencies, license/model distribution approvals and manual patent review.
The parser source is now a pinned external Cargo dependency, so repository lint and license policy carry no exception for a bundled `rust/crates/telemetry-parser` tree. Transferred GPS conversion retains its module-level third-party provenance and license texts in `media-telemetry-parser`; dependency sources continue through the existing Cargo vendor artifact and the SBOM's stated transitive-dependency limits.

## Inspection and Verification Entries

`windows-installer-handoff.test.mjs` executes the packaged PowerShell helper against compiled Windows process/installer probes. It covers the readiness acknowledgement, normal parent exit, the five-second timeout for an unresponsive parent and companion or a surviving same-path instance, exclusion of a same-name executable in another installation directory, rejection of a mismatched installation directory, and checksum rejection. The installer probe refuses to run while any tracked application process remains alive. This verifies process handoff rather than actual NSIS replacement or packaged UI behavior.

windows-installer-file-readiness.test.mjs checks the Tauri hook configuration and compiles with the real include order: hook source first, binary/product defines afterward. It rejects unknown-variable/constant compiler warnings. Windows cases with NSIS exercise transient read locks, shared writers, mapped readers, persistent locks, fresh creation, and restoration on failures before and after extraction. A compiled old executable and real NSIS uninstaller cover uninstall-then-reinstall; an additional case drives the packaged PowerShell helper through process exit, uninstall and installation while a separate process retains an old-file mapping. The fixture stubs only the Tauri process-check macro and excludes production shell/registry changes; the existing helper tests cover process termination. An additional isolated fixture was bundled with the pinned Tauri 2.10.1 CLI and its actual installer template, then installed, uninstalled and reinstalled while a separate process retained an old-executable mapping; that path passed. The fixture executable is a small compiled probe, so this does not identify the reported lock holder or prove the full packaged RimeCut upgrade on affected machines.

The above was statically checked against complete source of same-named scripts and root command configuration. Brand scanning covers maintained text assets in the repository tree; generated, installed and private-checkout directories are excluded.
Future artifact-chain entries: `bun run build:wasm`, `build:plugins:runtime`, `copy:models`, `copy:ort`.
Evidence entries: `bun run test:contracts`, `test:cli`, `test:evidence`.
Regression locations: `build-wasm.test.mjs`, `with-bun.test.mjs`, `stage-plugins*.test.mjs`, `product-evidence.test.mjs`, `ci-artifacts.test.mjs`.
These are future execution entries, not passing records here; real media, GPU, external plugins and each platform still need independent evidence.

## Repository Migration and CI

The agent engine is an external Git dependency from public openrime/rimeagent, pinned to the same full revision in the Web and Tauri manifests and bun.lock. There is no embedded engine workspace or upstream-source lint exclusion. `rimeagent-dependency.test.ts` verifies immutable matching pins, resolution through installed public source exports and browser bundling for both hosts; standalone engine tests and provenance are maintained in the external repository. The license policy no longer carries an exception for an embedded engine package; release evidence retains its stated limits for transitive dependencies.

API verification resolves the standalone plugin-dev-template at the repository root. Incremental lint accepts GitHub PR/push base revisions through BIOME_BASE_REF and checks the full tracked tree for a parentless GitHub import. WASM generation precedes installation; public plugin runtime artifacts are passed to downstream GitHub checks.

The API consumer probe copies plugin source/configuration but omits the repository-only SPEC.md; specifications stay in the source repository and do not travel into generated external-plugin test fixtures.


GitHub CI lints the migration integration entry points. Incremental lint chunks large file lists below process argument limits. The historical imported tree retains pre-existing whole-repository Biome diagnostics and is not reformatted as part of the migration.

The iOS build entry packages manifest-owned staged native libraries as device/simulator-checked frameworks, rewrites their install identities and declared runtime-library dependencies to @rpath framework paths, rejects unbundled non-system dependencies, and regenerates Tauri iOS init/build with the exact framework list for Xcode embedding/signing. Zero optional providers remains valid. Info.ios.plist owns the Photos add permission; this source-level packaging contract is not device-signing evidence.
