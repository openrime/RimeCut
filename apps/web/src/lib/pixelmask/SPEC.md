---
id: web-pixelmask
type: submodule-design
status: draft
title: Interactive Pixel Masks and Model Adaptation
parent: web-app
depends-on: [package-rimeflow-mobile-sam, package-provider-rimeflow-webonnx-base]
---

# Interactive Pixel Masks and Model Adaptation
## Responsibilities and Dependency Boundaries

This module owns box/point prompts, preview image preparation, dual-model Worker orchestration, element-local reprojection, and project pixel-resource wiring.
The [MobileSAM operator](../../../../../packages/rimeflow-mobile-sam/SPEC.md) owns weights, profiles, prompt tensors, and mask decoding.
The [WebONNX runtime](../../../../../packages/provider-rimeflow-webonnx-base/SPEC.md) owns the generic executor and session caching/release; this directory is only a composition adapter.
It follows the model/runtime separation in the [architecture](../../../../../ARCHITECTURE.md), without copying weights or implementing another runtime.
Current [mobile-sam.worker.ts](mobile-sam.worker.ts) uses a dedicated generate/cancel message protocol, not the [generic inference session](../inference/SPEC.md).

## Public Inputs and Interaction State

[generator.ts](generator.ts) exports warmup, generate, dispose, and profile lookup; results are row-major R8 bytes of width×height, with an optional PNG snapshotBlob.
A prompt is an ordered normalized box, or exactly one normalized foreground/background point; threshold must be finite, and logits threshold defaults to 0.
Before generation it checks that the registered capability is onnxruntime-web WASM v2; incompatibility errors directly and GPU/codec availability does not imply NN availability.
This check is only a gate: the Worker constructs its own CPU executor rather than directly calling the executor instance found in the registry.
Input ImageData is copied before transfer, so the caller's original is not detached; cacheKey defaults to the ImageData object and may also be supplied explicitly by the caller.
[selection.ts](selection.ts) stores selection session, preview time/revision/bounds, and selecting/generating/committing state.
Cancel during committing does not clear the session; the state store itself does not commit a project and does not guarantee an asynchronous result still belongs to the current project.

## Worker Preparation and Dual-Model Execution

- The Worker configures same-origin `/ort/`, single-threaded WASM, and creates encoder and decoder handles from same-origin URLs in the profile.
- Original RGBA is downsampled in OffscreenCanvas to a maximum long edge of 1024, then resized to the profile's 1024×684.
- The encoder receives HWC RGB float32 in 0..255; normalization/model math belongs to the operator and exported graph, not rewritten in UI.
- warmup and generate are serialized through a Promise chain; this is not a bounded one-running/one-pending replacement queue.
- The embedding cache retains only the most recent cacheKey; on a hit only the decoder runs, and callers must ensure the same key means the same snapshot.
- The decoder uses embedding, prompt, zero mask_input, has_mask_input=0, and profile dimensions; output must be float32 masks/IoU.
- The operator selects a candidate by quality score, binarizes by threshold, and restores to downsampled image dimensions; this is not directly an element mask.
- Local reprojection occurs only when both bounds and canvasSize are provided; otherwise the result is a preview-space mask.
- [coordinates.ts](coordinates.ts) preserves center rotation, negative-width/height flipping, pixel-center nearest-neighbor sampling, and zero outside the preview; local maximum edge defaults to at most 512.
- The PNG encoded by the Worker is a snapshot of downsampled input, not the 1024×684 RGB tensor or the full original preview dimensions.

## Cancellation, Resources, and Persistence

AbortSignal immediately rejects the main-thread call and sends best-effort cancel; the Worker checks the flag between stages and does not interrupt an in-flight executor.run.
Late results after cancellation are ignored because pending was removed; after PNG encoding there is no further cancellation check, so fully suppressing late sends is not promised.
warmup is best-effort and its failure is not reported in UI; generate failures reject through an error response, and Worker crashes reject all pending calls and terminate.
warmup schedules idle termination after five minutes; generate itself does not reset this timer, so it is not strict release after the last task becomes idle.
disposePixelMaskGenerator directly terminates and rejects pending calls; although the Worker has a dispose-message branch for releasing both sessions, the current main thread does not wait for it.
[assets.ts](assets.ts) validates positive integer R8 dimensions/exact length, copies bytes and saves SHA-256, metadata, and a stable project-local ID.
It captures the project before saving; if the project has switched after I/O, it deletes the new resource and throws; restoring R8 validates format, length, and checksum.
The cache indexes by projectId/matteId and matteId and coalesces in-flight loads of the same resource; PNG snapshots do not use the R8 renderer cache.
[prepare.ts](prepare.ts) scans current main/overlay layers and deduplicates pixel masks for restoration; strict failures propagate, otherwise errors are recorded.
It does not recurse through nested template-clip; this scan is not complete preparation of nested project resources.

## Commit Boundary and Observed Limitations

The [mask panel](../../components/editor/panels/properties/tabs/masks-tab.tsx) checks session, project, time, and contentRevision after generation and disk writes.
It saves snapshot/matte then commits through timeline.updateElements; unpublished resources are discarded best-effort in finally, and committing is not the model Worker's responsibility.
Generated pixel masks append to the target element's existing masks[] group through the same timeline update path; existing mask IDs, parameters, and animations are retained. Pixel matte bytes remain project-local resources referenced by the newly appended mask. This source contract does not prove the UI commit succeeds across project switches or that generated masks render correctly in every host.
Snapshot storage metadata is passed the original canvas dimensions by the panel, while the PNG is actually downsampled; this consistency risk remains to be verified and is not corrected in this document.
These paths read local pixels and obtain model/ORT assets without media upload wiring; new Providers must not implicitly send media externally on that basis.

## Inspection and Verification Entry Points

- [coordinates.test.ts](coordinates.test.ts): translation, rotation, flipping, cropping, and invalid geometry/length.
- [Model operator tests](../../../../../packages/rimeflow-mobile-sam/src/index.test.ts): prompts, RGB units, candidate decoding, and errors.
- [Runtime tests](../../../../../packages/provider-rimeflow-webonnx-base/src/__tests__/cpu-executor.test.ts): mock ORT dual sessions and reference release.
- [renderer manager](../../core/managers/renderer-manager.ts) and [preview panel](../../components/editor/panels/preview/index.tsx): resource preparation outside the render loop.

This draft checks only source and tests; no build, tests, or real dual-model inference were run. It does not guarantee browser, WebView, or host availability, nor prove segmentation quality.
