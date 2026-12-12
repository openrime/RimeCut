---
id: web-inference-host
type: submodule-design
status: draft
title: Inference Worker Registration, Scheduling and Sessions
parent: web-app
depends-on: [package-inference-contract]
---

# Inference Worker Registration, Scheduling, and Sessions

## Responsibilities and Boundaries

This module owns browser-side descriptor registration, independent Worker sessions, message correlation, and bounded task scheduling.
Protocol envelope/frame/diagnostic vocabulary belongs to the [inference contract](../../../../../packages/inference-contract/SPEC.md), not a model API redefined here.
Model weights, tensor shapes, preprocessing, postprocessing, and ORT sessions belong to model operators/runtime/Provider adapters; this layer does not execute models.
Cross-layer ownership follows the [architecture](../../../../../ARCHITECTURE.md); application wiring belongs to the [Web application](../../../SPEC.md).

## Registration and Selection

- [worker-registry.ts](worker-registry.ts) indexes NUL-separated identities of providerId, capability, and optional modelId.
- register requires protocol v1, nonempty Provider/capability/input-output contracts, and `maxConcurrentJobs === 1`; duplicate identities throw.
- resolve matches exactly; unregister removes every descriptor for the same Provider, and clear empties registration without disposing existing sessions.
- Registration does not probe runtimes, validate compatibility, implement ProviderSet selection, or provide automatic fallback.
- [worker-host.ts](worker-host.ts) creates sessions only from identities explicitly specified by the caller, with one Worker per session.
- Missing descriptors, creation failure, and a disposed host respectively produce invalid-descriptor, worker-create-failed, and unsupported-platform diagnostics.
- The host retains a session set, removing disposed entries when creating subsequent sessions; host.dispose is idempotent and awaits disposal of all sessions.

## Message and Scheduling Invariants

[worker-session.ts](worker-session.ts) exposes ready, submit, cancel, result/error subscriptions, and dispose.
States are starting, ready, failed, disposing, disposed; construction sends init, and only a ready response resolves the initialization Promise successfully.
init sends evaluated createInit metadata, not the factory; a send failure immediately removes events and terminates.
submit accepts only in ready state, generating a session-local increasing requestId; other states return null and reclaim incoming media transfers.
[worker-scheduler.ts](worker-scheduler.ts) allows at most one running and one pending item per session; a new pending item replaces the old one.
The scheduler returns replaced items for session release, without completion notification to replaced tasks; it is not a FIFO or generic Promise queue.
Only a result for the current running request notifies subscribers and promotes pending; results with old requestIds are ignored.
Invalid envelopes or responses for another session fail the session rather than being silently discarded; payload remains opaque and is validated by the Provider.

## Cancellation, Resources, and Errors

Canceling pending removes and reclaims it; canceling running retains its slot, sends cancel if support is declared, and waits for its terminal result before promoting the queue.
Cancellation is not a hard interrupt and does not automatically suppress the running result; callers must end their own wait/filter obsolete results.
If the Worker sends no result after cancellation, running blocks; there is no task timeout, retry, or separate cancelled acknowledgment here.
releaseInferenceTransfer closes only ImageBitmap/VideoFrame, not arbitrary business handles or ArrayBuffer.
Successful postMessage hands media ownership to the Worker; unsent replaced frames are reclaimed by the host, and actual Workers must close consumed frames.
Failure notifies error subscribers, rejects ready, and clears the queue, but does not automatically terminate; consumers must still dispose.
dispose clears the queue and sends dispose, forcibly terminating on same-session disposed or after 250ms, and clears subscriptions.
250ms is a release fallback; it emits no dispose-timeout diagnostic and does not prove graceful model-runtime draining.
Queue clearing currently traverses running transfers; fake Worker tests cannot prove actual post-transfer object state or repeated-close safety.
Disposing directly in starting state does not explicitly settle the ready Promise; consumers cannot rely on its rejection.

## Actual Calls and Lifecycle

[Plugin registration wiring](../plugins/registry.ts) creates a registry/host for YOLO factories, registering descriptors through sessionFactory before creating sessions.
This wiring unregisters the same Provider before register; it is not a general registry rule allowing duplicate overwrites.
The [YOLO adapter](../../../../../packages/provider-tracking-yolov8n/src/worker/worker-adapter.ts) combines descriptions, frame transfers, result waiting, and cancellation.
Method-level teardown disposes only its own session, avoiding destruction of the host still needed for service reinitialization; registry deletion is not active Worker termination.
[Pixel masks](../pixelmask/SPEC.md) currently use an independent message protocol and serial queue; not all inference uses this scheduler.

## Inspection and Verification Entry Points

- [worker-registry.test.ts](__tests__/worker-registry.test.ts): identity, duplicate/protocol/concurrency rejection, and unload isolation.
- [worker-host.test.ts](__tests__/worker-host.test.ts): explicit matching, rejection after release, method reconstruction, and set pruning.
- [worker-scheduler.test.ts](__tests__/worker-scheduler.test.ts): latest pending, ignoring stale completion, and closing untransferred frames.
- [worker-session.test.ts](__tests__/worker-session.test.ts): initialization failure, cancellation slots, late results, crashes, and idempotent release.

This draft checks only source and test assertions; no tests, builds, or real Worker/browser verification were run. It promises neither model quality nor target-platform compatibility.
