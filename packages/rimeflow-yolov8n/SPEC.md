---
id: package-rimeflow-yolov8n
type: module-design
status: draft
title: YOLOv8n Model Operator
parent: rimecut-architecture
---

# YOLOv8n Model Operator

## Responsibilities and Boundaries

This package is the sole source owner of public YOLOv8n weights, preprocessing WGSL, shape constants and detection postprocessing.
Model/runtime separation follows `rimecut-architecture`; this package does not implement ORT sessions, EP selection or host registration.
Tracking association, Worker scheduling, model acquisition and platform fallback belong to callers, not the detection operator.

## Model and Coordinate Invariants

- Input is f32 NCHW `[1,3,640,640]`, in RGB plane order with normalized color values.
- The shader preserves source aspect ratio with centered letterboxing; gray padding is 0.447.
- Padding is target-normalized in shader uniforms; postprocessing needs target pixels.
- Preprocessing bindings are source texture, sampler, output storage and 32-byte uniform, in that order.
- Output decoding reads `[1,84,8400]`: 4 box components and 80 class scores, without additional objectness multiplication.
- Each candidate takes its highest class score; scores below 0.25 are discarded. Inverse letterboxing produces normalized xyxy clamped to `[0,1]`.
- NMS sorts descending by score, is class-agnostic and suppresses only when IoU is strictly above the caller's threshold.
- The tracking adapter currently uses 0.45; this is not a fixed internal operator NMS policy.

## Assets, Errors and Resources

By default only Web model URL `/models/yolov8n.onnx` is exposed; `model-embedded` embeds weight bytes.
The weight source is this package's `rust/rimeflow-yolov8n/models/yolov8n.onnx`; public directories are derived artifacts.
The preparation script verifies length 12,851,098 and fixed SHA-256, exiting on failure; package runtime does not automatically download repairs.
Decoding input shorter than expected returns an empty list; excess data is unread. This is not detailed shape-error diagnosis.
Source dimensions and scale must be valid; current decoding does not proactively validate zeros or all nonfinite numbers.
Postprocessing allocates only result containers and does not own GPU devices, pipelines or sessions; adapters manage those resources.

The package `LICENSE`/Cargo declares Apache-2.0 for code, insufficient to prove approval to redistribute ONNX weights.
The release evidence generator still leaves model license empty and marks review-required; Apache-2.0 code licensing must not be extended into a conclusion about weights.
The preparation script records checksums but not the upstream model revision; missing provenance cannot be inferred from a checksum.

## Source Ownership Decision

This package is the public source of the model operator (Issue #47 decision): weights, preprocessing shader and postprocessing remain in this repository's operator package; generic ORT sessions/EP belong to `provider-rimeflow-webonnx-base`, and tracking composition/scheduling to `plugin-tracking`.

The former cross-repository upstream cutover goal (pin both repositories to the same upstream SHA, then delete local copies, with the bridge owned upstream) **has been formally withdrawn** and is no longer an outstanding requirement. The old plan's body is archived and no longer participates in the pending-decision list. This does not resolve missing weight-redistribution licensing and source revision evidence or authorize changes to model assets, builds or dependencies.

## Evidence and Verification Entry Points

Paths below are relative to this file's directory:

- `rust/rimeflow-yolov8n/src/lib.rs`, `Cargo.toml`: shapes, URL and embedding feature.
- `rust/rimeflow-yolov8n/shaders/preprocess.wgsl`: letterbox, layout and bindings.
- `rust/rimeflow-yolov8n/src/postprocess.rs`: decoding, thresholds, NMS and short-output behavior.
- `../../scripts/prepare-model.mjs`: weight length, SHA-256 and Web staging.
- `../../scripts/generate-release-evidence.mjs`: model provenance field parsing and unresolved licensing status.
- `../plugin-tracking/rust/rimeflow-tracking/src/web_yolo.rs`, `build.rs`: shader/runtime composition.
- `../plugin-tracking/rust/rimeflow-tracking/src/wasm_yolo.rs`: actual inference-output-to-detection/tracking calls.

From repository root, use `cargo test -p rimeflow-yolov8n` to check the crate; current operator source has no dedicated unit assertions.
`cargo test -p rimeflow-webonnx-base` covers letterbox mathematics and uniform size, not shader/detection correctness.
`bun run copy:models` validates and generates assets; `bun run build:plugins:runtime` builds adapters.
Real Web tracking requires observing detections, coordinates and release; build success alone does not prove model availability.
This documentation inspection does not run asset generation, builds or real inference.
