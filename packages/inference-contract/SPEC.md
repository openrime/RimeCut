---
id: package-inference-contract
type: module-design
status: draft
title: Inference Worker Message and Resource Contracts
parent: rimecut-architecture
---

# Inference Worker Message and Resource Contracts

## Responsibilities and Dependencies

This draft owns generic Worker message envelopes, descriptors, frame inputs and diagnostic vocabulary; it does not own the scheduler, Worker implementation, model weights, tensor shapes or runtime selection. [rimecut-architecture](../../ARCHITECTURE.md) owns model/runtime layering.

`src/index.ts` exports four contract groups, using browser Worker, ImageBitmap, VideoFrame and ArrayBuffer types. It is therefore not a browser-free type entry that can directly replace the Headless JSON protocol.

## Identity and Message Invariants

- The full descriptor in `src/descriptor.ts` contains createWorker/createInit factories, protocol, input/output contracts, cancellation declarations and fixed `maxConcurrentJobs: 1`. It stays on the host and is not sent whole.
- The Identity variant is only the providerId/capability/modelId triple; `descriptorIdentity` uses NUL separators and maps missing modelId to a trailing empty string. It contains neither configuration nor input/output contracts.
- The metadata variant in `src/protocol.ts` contains input/output contracts and evaluated init; `descriptorMetadata` calls createInit and strips factories, concurrency and compatibility declarations. These three shapes must not be conflated.
- The protocol is fixed at `inference-worker/v1`. Every message has a nonempty sessionId; job/result/cancel correlate through requestId, init requires a descriptor, and dispose does not require requestId.
- payload/result/init remain opaque; generic guards check the envelope, not model-specific content or capability compatibility, and do not guarantee extra fields are serializable.
- The metadata guard requires key strings and an own init field, but does not fully validate optional modelId; passing it is not full descriptor validation.

## Frames, Resources and Failures

`src/frames.ts` distinguishes image-bitmap, video-frame and rgba8. frame/time are checked only for finite numbers, and width/height for positive integers; object source checks are not brand checks, and rgba8 pixel byte length is not checked. Producers/adapters validate actual sampling safety and layout.

This package does not transfer, close or terminate resources. Host and Worker must agree on ownership transfer, reclaiming unsubmitted frames, cancellation completion and dispose; `supportsCancellation` does not mean a job has stopped or automatically suppress late results.

`src/diagnostics.ts` defines code/stage/message/recoverable and optional identity, with shape checks. Listing a timeout diagnostic code does not mean this package implements timeouts or retries.

## Consumers and Verification Entry Points

- `src/__tests__/protocol.test.ts`: requests/responses, wrong protocols, missing identity and diagnostic rejection.
- `../../apps/web/src/lib/inference/worker-registry.ts`: full descriptor registration and duplicate identity rejection.
- `../../apps/web/src/lib/inference/worker-session.ts`, `worker-scheduler.ts`: message correlation, one-running/one-pending queue, replaced-frame release and termination.
- `../../apps/web/src/lib/inference/__tests__/worker-session.test.ts`, `worker-scheduler.test.ts`: host lifecycle and resource regression entry points.
- `../provider-tracking-yolov8n/src/worker/worker-adapter.ts`: an example of model adapter composition.

Run `bun test packages/inference-contract/src/__tests__/protocol.test.ts`. This draft records source boundaries, not model correctness, real Worker media workloads or any product/platform verification.
