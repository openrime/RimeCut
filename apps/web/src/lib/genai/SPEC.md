---
id: web-genai-tasks
type: submodule-design
status: draft
title: Generative Media Tasks and Import
parent: web-app
depends-on: [web-media-ingest, web-editor-core]
---

# Generative Media Tasks and Import

## Responsibilities and Boundaries

This module owns explicit remote image/video generation clients, video task orchestration, and wiring results into project media.
It follows the [application boundaries](../../../SPEC.md) and [architecture](../../../../../ARCHITECTURE.md), without owning the agent session loop, model runtimes, or underlying media persistence.
The [GenAI panel](../../components/editor/panels/assets/views/genai/index.tsx) and [agent tool](../ai/tools/genai/genai-generate-video.ts) share the video runner; image entry points orchestrate their own batches.
[video/types.ts](video/types.ts) specifies requests, credentials, reference roles, task snapshots, and create/get/cancel interfaces.
[provider-registry.ts](video/provider-registry.ts) directly binds two concrete adapters, Seedance and MiniMax H3, and errors on unknown IDs.
This is an in-application vendor adapter table, not the public capability ProviderSet, and does not establish interchangeability of arbitrary platform/vendor implementations.

## Clients and Network Intent

[openai-image-client.ts](openai-image-client.ts) sends prompt/model/count/dimensions to the proxy and consumes PNG base64; URL-based image results are unsupported.
[seedance-client.ts](seedance-client.ts) and [minimax-h3-client.ts](minimax-h3-client.ts) wrap creation, querying, cancellation, and vendor errors.
Clients send request envelopes through `/api/genai/proxy`; the [Web route](../../app/api/genai/proxy/route.ts) handles upstream requests and video downloads.
The [Tauri development proxy](../../../../../apps/tauri/src/plugins/vite-plugin-ai-proxy.ts) is another host wiring entry; identical paths do not establish tested production-host parity.
BYOK credentials and model selection belong to [genai-settings-store.ts](../../stores/genai-settings-store.ts), configured/persisted per vendor, including legacy-setting migration.
[prompt-enhance.ts](prompt-enhance.ts) instead reuses the Agent director's LLM settings, sending only text such as intent/existing prompts and aggregating streamed output, without calling video models.
Default agent messages may go to the user-selected model, but this is not default permission to send project media; outbound reference media requires explicit user generation intent and consent.
The [image tool](../ai/tools/genai/genai-generate-image.ts)/[video tool](../ai/tools/genai/genai-generate-video.ts) are marked requiresApproval.
The [prompt-writing tool](../ai/tools/genai/genai-write-prompt.ts) is marked serial remote write without requiring the same approval; this must not be generalized to all remote tools requiring approval.
The panel starts generation on user click; the runner itself shows no consent dialog and is not an independent authorization layer.
[run-video-generation.ts](video/run-video-generation.ts) reads the complete Blob by mediaAssetId and converts it to a data URL; this sends media bytes externally, not merely local IDs/paths.

## Video Adaptation and Task State

The [Seedance adapter](video/seedance-adapter.ts) maps first/last image frames and generic image/video references; it currently does not send audio references.
The [MiniMax H3 adapter](video/minimax-h3-adapter.ts) maps image/video/audio roles and validates prompt, integer duration of 4–15 seconds, resolution, aspect ratio, and reference limits before requests.
H3 first/last-frame mode cannot mix generic references, and last frame requires first frame; frame mode sends adaptive aspect and limits request-body size.
Normalized states are queued/running/succeeded/failed/cancelled, with the last three terminal; outputUrl and error details are optional.
[polling.ts](video/polling.ts) polls using adapter delay schedules until terminal state; AbortSignal can interrupt queries/waits. Percent progress is an application estimate, not measured model progress.
Seedance uses capped backoff, H3 a 10-second interval; cancellation distinguishes cancelled/deleted/not-cancellable, and rejection must not display as successful cancellation.
The runner creates a local task, then a remote task, records the remote ID, polls, and checks success state and output URL.
The shared runner owns an internal controller and registers each in-flight video client task for Agent cancellation. Cancellation first asks the provider; a not-cancellable response leaves polling and task state running, while a confirmed provider cancellation aborts polling and records cancelled. Panel and Agent tasks use this same runner.
[genai-tasks-store.ts](../../stores/genai-tasks-store.ts) is an in-memory task ledger, not restart recovery; deleting entries does not cancel remote tasks.
The panel's three-video concurrency limit is a UI gate, not a global runner/agent-tool scheduling guarantee.
insertToTimeline defaults to true; when false it only records generation success, without downloading or creating MediaAsset, and its return value lacks the output URL.
Import or other non-AbortError failures mark failed; remote success and local disk-write success are distinct stages.

## Result Materialization and Editing Entry Points

GenAI panel reference slots are stored by project in a shared Zustand boundary. The Agent can inspect slots and add, replace, change role, remove or clear references using existing image/video MediaAssets; draft slot edits do not upload bytes or add timeline history. Video task records preserve insertToTimeline and startTimeSeconds with the provider request so a manual retry reproduces the requested local edit exactly.

[insert-image.ts](insert-image.ts) decodes base64 into a File, saves through editor.media.addMediaAsset, and writes genaiImage provenance.
Image IDs are batchId＋variantIndex; existing assets can be reused, but this function does not automatically insert them into the timeline.
[insert-video.ts](insert-video.ts) builds stable media IDs from provider＋remote taskId, preventing cross-vendor collisions on identical task numbers.
Absent assets are downloaded through the proxy, pass media admission, mediabunny metadata probing, and plugin media.probe, and receive genaiVideo provenance.
Admission rejection aborts; probe failure may warn and continue, so metadata-field presence does not establish successful parsing of every video.
After saving, refreshAsset obtains storage-backed media sources; this module creates no separate persistence system.
Timeline insertion uses buildElementFromMedia and editor.timeline.insertElement, defaulting to current position or explicit seconds, without directly modifying React state.
Asset reuse is idempotent, but repeated insertion still creates new clips; the whole import/edit operation is not idempotent.
After insertion it resolves the committed selected video occurrence and warms through PlaybackManager using source time mapped from the current playhead and the Rust-qualified occurrence key. Playback routes to the actual attached Worker owner; while that owner is attaching it returns unavailable without warming an unused main cache, and it uses the main cache when Preview has selected main-thread rendering. A retired Worker owner is not reported as warm success. Warmup failure only warns, and the download tracker finishes in finally.
Image UI catches materialization failures per variant, while the agent image tool catches the whole operation; ledger succeeded alone does not prove every variant saved.

## Remaining Goals (Retained by Issue #47 Decision)

The following user-visible gaps remain goals, not replaced by the current two-vendor adapter table:

- The task ledger is in-memory and cannot resume a provider task after application restart. Retry preserves provider, model, prompt, dimensions, duration and reference asset IDs in the current session; removed reference media makes retry fail visibly.
- Control completeness: panel duration/resolution selection and reference-mode validation do not yet fully match the design.
- Download and end-to-end acceptance: an output-host allowlist does not establish measurements in target environments.
- Vendor-neutral extension: the current registry directly binds concrete adapters and errors on unknown IDs; a public extension mechanism remains a goal outside this documentation task.

Retry and supported cancellation now operate on video tasks started by either the panel or Agent. Image cancellation, task recovery across restart, provider polling after a remote task has outlived the current process, and real-provider acceptance remain unverified or outside the local in-memory ledger contract.

## Inspection and Verification Scope

Interface/selection evidence: [video-types.test.ts](__tests__/video-types.test.ts), [video-provider-registry.test.ts](__tests__/video-provider-registry.test.ts), [video-provider-options.test.ts](__tests__/video-provider-options.test.ts).
Vendor envelopes/state evidence: [seedance-adapter.test.ts](__tests__/seedance-adapter.test.ts), [minimax-h3-adapter.test.ts](__tests__/minimax-h3-adapter.test.ts), using mocked fetch.
Polling/identity evidence: [video-polling.test.ts](__tests__/video-polling.test.ts), [insert-video-id.test.ts](__tests__/insert-video-id.test.ts).
Proxy route evidence: [route.test.ts](../../app/api/genai/proxy/__tests__/route.test.ts), checking MiniMax paths and missing taskId, not real successful server requests.
This review checked complete relevant contracts, main implementations, calls, and test entry points only; no tests/builds, real models, network generation, media import/playback, or cross-host behavior were verified.
