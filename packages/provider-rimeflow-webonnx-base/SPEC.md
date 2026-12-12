---
id: package-provider-rimeflow-webonnx-base
type: module-design
status: draft
title: WebONNX Inference Runtime
parent: rimecut-architecture
depends-on: [package-api]
---

# WebONNX Inference Runtime

## Responsibilities and Boundaries
This package provides TS capability registration, a WASM CPU executor, and Rust/wgpu preprocessing plus a Web ORT bridge.
Model/runtime separation follows `rimecut-architecture`; callers inject model shaders, and this package owns neither weights nor decode/NMS.
Provider identity is fixed as `org.rimecut.rimeflow-webonnx-base`; tracking/mask feature orchestration and native EP implementations are outside scope.

## Three Distinct Surfaces
- TS `runtime.nn.inference/v1` provides only runtime/platform/transport metadata, not an inference interface.
- v1 factory acquire returns a descriptor and empty lifecycle hooks; successful acquire does not prove ORT, WebGPU or model availability.
- Only TS `runtime.nn.inference/v2` provides named CPU tensors, multiple sessions and explicit release, fixed to the WASM EP.
- The Rust bridge is a separate actual GPU/CPU-input execution path, not automatically established by a v1 metadata object.
- Manifest declares web, macos, windows, linux, ios and android; the two headless factory descriptors declare web only.
- There is no unified hardware availability probe in this package; manifest platforms or successful registration do not prove target WebView/WASM/GPU availability.

## CPU Executor Invariants and Release
Before session creation, the host configures wasmPaths/thread count on the same ORT instance; the executor does not probe WebGPU.
Model cache identity uses URL plus checksum, buffer checksum, or buffer object identity when no checksum exists.
Checksum is a caller-provided cache key; runtime does not compute/verify a model hash.
Concurrent creation reserves references in advance; the same model shares a session, while different models (such as encoder/decoder) do not replace one another.
Each handle releases independently; the final reference synchronously leaves the cache, then waits in queue for in-flight runs before releasing the ORT session.
Runs on one session are serialized; one failure does not block subsequent queue items. Repeated release is a no-op; run on a released handle throws.
Input dtype must match its typed array; supported types are float32, int32, int8, uint8 and uint16, not arbitrary ORT dtypes.
Outputs are copied into caller-owned CPU arrays; temporary input/output ORT tensors are disposed on a best-effort basis in finally.
Creation and inference errors propagate; invalid EPs, unknown handles and type mismatches explicitly throw.
Factory dispose/drain remain empty: CPU sessions are not automatically enumerated and released; consumers must call releaseSession.

## Rust GPU Adaptation and Fallback

Preprocessing pipeline reuses output/uniform buffers; callers provide device, shader, usage and submit the queue.
Rust/JS letterbox mathematics must match; padding uniforms are normalized values and returned postprocessing parameters are target pixels.
Build helper injects shader and target dimensions, generating an adapter-owned extern block; non-WASM generates only a placeholder file.
Bridge reuses one session per model URL, uses the first input/output, tries EPs in order webgpu then wasm, and reads output back to CPU.
Pages load from `/ort/` by default; Workers need an explicit ORT module or loadable script. Missing configuration, model HTTP errors and uninitialized calls can fail diagnostically.
GPU buffers must share a device; canvas GPU path also requires device identity and probe success, otherwise it falls back to CPU tensors.
Rust `extract_web_gpu_buffer` currently always returns None; the wgpu-buffer main path must not be described as zero-copy implemented.
`ort_detect_frame` consumes and closes ImageBitmap in finally; OffscreenCanvas remains caller-owned.
`ort_release` releases sessions and cached GPU resources, but is not a complete unload restoring the global requestDevice patch.
The existing canvas GPU branch references undefined scaledW/scaledH; this compatibility path must not be described as verified executable.

## Evidence and Verification Entry Points

Paths below are relative to this file's directory:

- `src/index.ts`, `package.json`: dual capabilities, factory, platforms and CPU resource implementation; `LICENSE` is Apache-2.0 for code.
- `../api/src/capability.ts`, `../api/src/headless/host/provider-catalog.ts`: full tensor/lease and selection contracts.
- `rust/rimeflow-webonnx-base/src/lib.rs`, `rust/rimeflow-webonnx-base/src/preprocess.rs`: re-exports, layout and math tests.
- `rust/rimeflow-webonnx-base/src/ort_bridge.rs`, `rust/rimeflow-webonnx-base/src/build_helper.rs`: extraction limitations and generation rules.
- `rust/rimeflow-webonnx-base/template.js`: actual session, device gates, errors and resource behavior.
- `../plugin-tracking/rust/rimeflow-tracking/src/wasm_yolo.rs`, `build.rs`: actual bridge generation and release calls.
- `../../apps/web/src/lib/pixelmask/mobile-sam.worker.ts`: CPU dual-session consumer.
- `../../apps/web/src/lib/headless/worker-host-engine.ts`: headless factory registration entry.

From repository root, run `bun test packages/provider-rimeflow-webonnx-base/src/__tests__/cpu-executor.test.ts` to check caching/release; it uses an ORT mock and does not prove real inference.
`bun run --cwd packages/provider-rimeflow-webonnx-base typecheck` and `cargo test -p rimeflow-webonnx-base` check TS and letterbox/uniform respectively.
After `bun run build:plugins:runtime`, real Web Worker tracking/masking and target-host smoke tests are still needed to observe fallback, output and release.
This documentation inspection did not run those product checks and does not treat empty hooks or platform manifests as compatibility evidence.
