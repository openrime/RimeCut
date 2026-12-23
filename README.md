# RimeCut

<img src="rimecut-icon.png" alt="RimeCut" width="256" height="256" />

RimeCut is an independent video editor with **panorama video editing** support. It parses **IMU, GNSS/GPS and other telemetry tracks embedded in supported video files**, providing **video stabilization**, **map trajectory visualization**, and **camera orientation and field-of-view visualization**.

It supports video formats from mainstream **panoramic and action camera models** by **GoPro, Insta360 and DJI**, including MP4 recordings and panoramic formats such as **GoPro .360**, **Insta360 .insv** and **DJI .osv**. Compatibility and available telemetry features depend on the camera model, recording format and embedded metadata.

The editor is built around one Rust core and a shared React UI. Its current Web UI is based on and modified from [OpenCut](https://github.com/OpenCut-app/OpenCut), with OpenCut's MIT license continuing to apply to that forked surface.

The public baseline uses WebCodecs, WebGPU and Web/WASM inference. Next.js hosts the Web app; Tauri hosts the same editor on desktop and mobile. Target directories describe integration surfaces, not verified hardware coverage.

The initial GitHub import retains application version **0.1.15**. Public API packages have independent contract versions.

![RimeCut Chat Cut panorama editing](docs/images/screenshots-1.jpg)

The screenshot above shows Chat Cut editing a panoramic video as an example of the editor's current Web UI.

![RimeCut editing with map trajectory, telemetry gauges and video scopes](docs/images/screenshot-2.jpg)

The screenshot above shows map trajectory visualization, telemetry gauges and video scopes alongside the video preview.

## Get started

Install Node.js, the Bun version in package.json, Rust stable and wasm-pack. Desktop builds also need the platform's Tauri prerequisites (MSVC/WebView2 on Windows, Xcode on macOS, WebKitGTK on Linux).
Windows x64 MSVC builds also need the Visual Studio C++ ATL component. It supplies `atls.lib` when linking the D3D12 shader compiler.

```sh
git clone https://github.com/openrime/rimecut.git
cd rimecut
rustup target add wasm32-unknown-unknown
cargo install wasm-pack
node scripts/with-bun.mjs bun install --frozen-lockfile
bun run build:plugins:runtime
bun run dev:web
```

First-time installation requires Rust (`wasm32-unknown-unknown`) and `wasm-pack`: `node scripts/with-bun.mjs bun install --frozen-lockfile` (or `bun run setup`) automatically runs `scripts/build-wasm.mjs` before `bun install` when `rust/wasm/pkg` is missing, and skips `build:wasm` when `rust/wasm/pkg` already exists. Run `bun run build:wasm` directly whenever you need to rebuild `rust/wasm/pkg` after Rust changes (or pass `--if-missing` to skip an existing package). Never substitute placeholder bindings or regenerate the lock to bypass build ordering.

```sh
bun run typecheck
bun test
cargo test --workspace
bun run build:web
bun run dev:tauri
bun run build:tauri
```

Android/iOS additionally need their SDK/NDK or Xcode toolchains. Optional local backend services use docker-compose.yml; there is no Web application Dockerfile.

## Technology stack

- **Web UI:** React 19, Next.js 16, TypeScript and Tailwind CSS.
- **Desktop and mobile:** Tauri 2 with native Rust host integrations for Windows, macOS, Linux, Android and iOS.
- **Core engine:** Rust for editing, media, timeline, rendering, compositing and headless contracts.
- **Browser execution:** WebCodecs and WebGPU, with Rust/WASM bindings for shared core behavior.
- **Inference and media:** ONNX Runtime Web, Transformers.js, MediaBunny and Web Audio APIs.
- **Build and tooling:** Bun, Turbo, wasm-pack, Cargo and GitHub Actions.

The domain-neutral agent engine is maintained in [openrime/rimeagent](https://github.com/openrime/rimeagent). Web and Tauri depend on the same full Git commit recorded in their package manifests and bun.lock. Its public TypeScript source exports need no prebuilt dist; engine tests and source specifications live in that repository, while RimeCut retains editor tools and host integration tests.

## Repository and contributions

- apps/web: shared editor, browser services and Next.js host.
- apps/tauri: desktop/mobile shell consuming that same UI.
- packages: public APIs, plugins, runtime providers and model operators.
- rust: shared editing, media, GPU, compositor and headless core.
- plugin-dev-template: standalone external plugin starter, checked by bun run test:api-package.
- scripts, ci, tests: builds, delivery and verification infrastructure.

Read [AGENTS.md](AGENTS.md) before contributing. [SPEC.md](SPEC.md), [ARCHITECTURE.md](ARCHITECTURE.md) and module specifications define current ownership. Historical root documentation is archived separately and is not a build input.

GitHub Actions builds WASM before installation, shares generated public plugin artifacts and runs migration lint, type, Rust-logic, TypeScript and Web-build checks. Runner orchestration, private media and hardware acceptance are maintained outside this public source repository. Public baseline builds need no optional private provider.

RimeCut's current Web UI is forked from [OpenCut](https://github.com/OpenCut-app/OpenCut). OpenCut's MIT license continues to apply to the forked Web UI.

## Acknowledgements

The editor's Open Source menu credits these projects; their upstream licenses and notices continue to apply:

- [Chonky2](https://github.com/owlpro/chonky2) — MIT. Provides the shared Web/Tauri media file manager.
- [OpenCut](https://github.com/OpenCut-app/OpenCut) — MIT. RimeCut's current Web UI is forked from OpenCut.
- [gpmf-parser](https://github.com/gopro/gpmf-parser) ? Apache-2.0 / BSD-2-Clause.
- [telemetry-parser](https://github.com/AdrianEddy/telemetry-parser) ? Apache-2.0 / MIT.
- [gl-transitions](https://github.com/gl-transitions/gl-transitions) ? MIT.
- [ISF-Files](https://github.com/vidvox/ISF-FILES) ? MIT.
- [lens_profiles](https://github.com/gyroflow/lens_profiles) ? CC0-1.0.

RimeCut-authored source is licensed under Apache-2.0. Vendored code and models retain their own licenses and provenance; see package notices and license files.
