---
id: package-provider-tracking-yolov8n
type: module-design
status: draft
title: YOLOv8n Detection and Tracking Adapter
parent: rimecut-architecture
depends-on: [package-tracking-contract, package-inference-contract]
---

# YOLOv8n Detection and Tracking Adapter

## Responsibilities and Identity

- See `rimecut-architecture` for model/runtime and capability-selection boundaries; this package owns detection/tracking capabilities and inference Worker adaptation.
- `src/index.ts` exports the feature module, capability set, YOLOTrackingMethod, result construction and Worker descriptor/provider utilities.
- Current provider ID is `org.rimecut.tracking-yolov8n`, model ID `yolov8n`, not the vendor-derived identity in old documentation.
- Publishes `compute.tracking.detect/v1` and `compute.tracking.track/v1`; module has no UI handlers.
- Algorithm index declares yolov8n-track and custom-track; this package's public implementation has only yolov8n-track in supportedAlgorithms. Index declarations do not imply implementation coverage.
- Weights/shaders/decode belong to `rimeflow-yolov8n`; generic execution belongs to WebONNX runtime. Do not duplicate the model here.

## Two Execution Paths

- `src/capability-providers.ts` creates detector/tracker; tracker prefers the Worker factory injected by tracking-contract, otherwise uses the in-process method.
- UI registration and Worker initialization are separate: the host wires factories through `apps/web/src/lib/plugins/registry.ts` and `lib/headless/worker-runtime-setup.ts`.
- The in-process method obtains plugin tracking WASM through the public accessor and currently loads fixed path `/models/yolov8n.onnx`.
- `src/yolo-tracking-method.ts` manages single-instance inference, duplicate-frame/busy skipping, pending target binding and one-shot results; initialization failures propagate.
- In-process detection errors warn and return empty detections; tick errors warn. This is not equivalent to Worker error-rejection semantics.
- Pending targets match the nearest detection with distance threshold 0.15; the in-process panorama path accounts for longitude periodicity, which does not prove the Worker is fully equivalent.
- Rust bridge and ByteTrack are owned by `packages/plugin-tracking/rust/rimeflow-tracking`; this package consumes generated WASM.

## Worker Protocol and Release

- `src/worker/worker-adapter.ts` creates a single-concurrency descriptor, explicitly passing model, WASM and ORT asset URLs and input/output contracts.
- Frames transfer ownership as ImageBitmap/VideoFrame; other CanvasImageSource values are converted to bitmaps. After submission, they must not still be treated as host-owned frames.
- Tracker control operations precede frames; a newer step cancels waiting for an older result, but cancellation does not mean underlying ORT computation was interrupted.
- Initialization failure cleans up sessions; protocol diagnostics, rejection and uninitialized operations explicitly reject Promises.
- `src/worker/tracking-worker.ts` processes all messages serially to avoid async WASM mutable-borrow/dispose re-entry.
- Worker initializes WASM and ORT WebGPU bridge in its realm and closes consumed frames; dispose is queued after in-flight jobs before release/free.
- Unbound targets remain pending rather than being reported lost; loss is reported only after binding.
- Worker adapter dispose invalidates stale steps and starts asynchronous session disposal; synchronous return does not mean release is complete.

## Dependencies and Verification Entry Points

- Depends on API, tracking-contract, inference-contract, onnxruntime-web and plugin tracking WASM; it does not depend on application host classes.
- `src/__tests__/capability-provider.test.ts` covers canonical identity, dual capabilities and no per-frame reconfiguration.
- `src/__tests__/worker-adapter.test.ts` covers frame transfer, correlation, rejection, initialization cleanup and latest-frame policy.
- `src/__tests__/tracking-worker.test.ts` covers blob URLs, direct bitmap input, pending-target grace and serialized release with in-flight work.
- `src/__tests__/yolo-result.test.ts` covers detection bbox results, not verified real-model inference.
- Panorama matching and failure semantics still differ between in-process/Worker paths; real GPU, model and cross-platform execution require separate verification.
