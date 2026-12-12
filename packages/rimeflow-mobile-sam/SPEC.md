---
id: package-rimeflow-mobile-sam
type: module-design
status: draft
title: MobileSAM Model Operator
parent: rimecut-architecture
---

# MobileSAM Model Operator

## Responsibilities and Boundaries

This package owns MobileSAM encoder/decoder weights, the fixed export profile, prompt-tensor conversion and mask decoding.
Model/runtime separation follows `rimecut-architecture`; this package neither creates ORT sessions nor selects devices.
It is not the pixel-mask feature framework and does not own capture, Workers, embedding caches, cancellation, element-coordinate reprojection or persistence.
A directory named `rust` does not mean this package has a Rust crate; the current executable operator is TypeScript.

## Input and Prompt Invariants

- The profile is `akbartus-1024x684-f32`; generator identity is `mobile-sam`, version `1`.
- The encoder accepts HWC RGB float32 in range `0..255`, not NCHW or `[0,1]`.
- RGBA conversion only drops alpha; it does not resize or normalize. A length not divisible by 4 throws immediately.
- The exported graph includes resize/normalization; 1024×684 is the current browser execution size, not a fixed ONNX constraint on symbolic axes.
- Boxes are normalized corners mapped to pixel coordinates using the call dimensions, with labels `[2,3]`.
- points currently uses only the first point and pads zero coordinates with label `-1`; an empty list throws, and multi-point combined inference is unsupported.
- Prompt conversion does not validate all coordinate ranges or dimensions; valid input is guaranteed by the call boundary.

## Output, Errors and Resources

Mask decoding requires logits shaped `[1,candidates,height,width]` with data length matching the dimensions.
The number of quality scores must equal candidate count; the highest predicted IoU is selected, with ties retaining the earliest candidate.
Nearest-neighbor mapping by pixel center produces R8 values of 255 only for strict `logit > threshold`, otherwise 0.
Default threshold is 0; output coordinates belong to the input image and are not directly element-local coordinates.
Invalid positive-integer dimensions, lengths, nonfinite threshold/quality or nonfinite logits encountered during reading throw.
The complete structure of scores.dims is not validated, nor are all logits in unselected candidates scanned.
The operator returns a new CPU array and has no releasable session; the caller owns both model handles and cache lifecycle.

## Sources and Derived Assets

The manifest fixes two source repositories, revisions, original paths, byte sizes, SHA-256 values and graph metadata.
Encoder output embedding is `[1,256,64,64]`; the decoder uses the same embedding and prompt/dimension tensors.
Asset URLs and checksums in the profile must stay synchronized with the manifest; do not silently substitute another exported graph.
The manifest separately records the upstream checkpoint/architecture Apache-2.0 and browser-conversion reference repository MIT.
These are source/license records, not independent verification here of upstream authorization or the complete distributed artifact's license.
The preparation script validates canonical assets before copying them to Web/Tauri public; derived copies are not weight owners.

## Evidence and Verification Entry Points

Paths below are relative to this file's directory:

- `src/index.ts`, `src/profile.ts`: complete operator, error behavior and export profile.
- `rust/rimeflow-mobile-sam/models/manifest.json`: source, verification, licenses and encoder/decoder graph contracts.
- `src/index.test.ts`: RGB units, prompt labels, non-square restoration and error assertions.
- `../../scripts/prepare-model.mjs`: length/checksum validation and staging.
- `../../apps/web/src/lib/pixelmask/mobile-sam.worker.ts`: actual resize, dual sessions, embeddings and release.
- `../../apps/web/src/lib/pixelmask/coordinates.test.ts`: feature-side coordinate verification, not owned by the operator.
- `../api/src/capability.ts`: named CPU tensor v2 contract used by the Worker.

From repository root, run `bun test packages/rimeflow-mobile-sam/src/index.test.ts` to verify the pure operator.
`bun run copy:models` validates and copies assets; real Web mask generation additionally requires ORT WASM, a Worker and image-result inspection.
This work only reconstructed the specification; no asset copy or real dual-model inference was run. Unit assertions do not prove model quality.
