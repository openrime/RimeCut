---
id: web-ai-domain
type: submodule-design
status: draft
title: AI Domain Tools and Model Host Adapters
parent: web-app
depends-on: [package-api, web-editor-core]
---

# AI Domain Tools and Model Host Adaptation

## Ownership and Entry Points

The independent public `openrime/rimeagent` repository owns the agent session loop, execution scheduling, durable runs, and LLM backend protocol; this app module does not duplicate those implementations. Web and Tauri pin the same full Git SHA in their manifests and bun.lock, retaining the existing root, Web store and Vercel backend public entry points. These exports resolve to installed TypeScript source without generated dist or local checkout aliases.
This module owns RimeCut tools, skills, roles, RAG, timeline context, and host wiring, not editing algorithms or independent project state.
[agent-runtime.ts](agent-runtime.ts) calls createAgentRuntime to assemble tools and hooks with an unbounded safe-integer iteration budget (`DEFAULT_AGENT_MAX_ITERATIONS = Number.MAX_SAFE_INTEGER`) so long-horizon tasks run until completion, approval, error, or user cancellation without artificial step truncation; [agent-store.ts](../../stores/agent-store.ts) owns UI projection (including transient live iteration/tool progress, per-turn `completed` / `max_iterations` / `interrupted` / `failed` outcomes, and specific interruption causes) and run/resume/approval/cancellation entry points.
undoable/commandCheckpoint in [host-message-types.ts](host-message-types.ts) are UI metadata, not authoritative evidence of successful or reversible engine execution.

## Sessions, Context, and Execution Receipts

Recovery and legacy-history restoration capture project/session identity, the exact pending seed record and a monotonic operation revision. Every seed/store/load await is followed by an ownership check before recovery state changes; loads use the captured session ID. A stale success, error or unfinished-run result cannot modify a newer project or restore attempt. Seeds retain their original expert role and messages until their current attempt succeeds, so another project's failed import remains blocked and retryable.

- getAgentStores lazily loads rimeagent Web IndexedDB stores, sharing concurrent Promises and clearing the cache after open failure for retry.
- Agent database, project documents, Headless command log, and OPFS media persist separately; stable sessionId per project does not constitute cross-database transactions.
- buildRuntimeConfig generates host authoritativeContext and externalStateBinding from the same Headless descriptor, binding projectId and revision.counter.
- [context-management.ts](context/context-management.ts) keeps prepared requests within the active model's input budget: it resolves conservative `llmConfig.contextLength` for unambiguous hosted model families (leaving `local` and unrecognized models at `rimeagent`'s 32,768-token default), replaces static injection of all skill prompt essays with a compact registered-skill catalog plus on-demand skill prompt selection in `buildRagContext`, bounds system-prompt timeline snapshots (leaving the `get_timeline` tool unbounded), wires deterministic `summarizeContext` compaction over confirmed history without fabricating host state or receipts, and wires attempt-3 `filterTools` narrowing across registered built-in and plugin tools without vendor allowlists.
- In [agent-store.ts](../../stores/agent-store.ts), user-initiated chat clearing (`clearChat` from `AgentHeader`) aborts active runs, resets UI/recovery cards, and advances `sessionEpoch` so cleared chats start a fresh durable session, while refusing to run when `recoveryError` is active so schema blocking is never bypassed; project-close cleanup retains UI-only `clearMessages` without changing `sessionEpoch`.
- [timeline-context.ts](context/timeline-context.ts) provides text such as tracks, element names/IDs, times, text summaries, and effects; it is not a raw-media serializer.
- [retrieval.ts](rag/retrieval.ts) locally searches bundled JSON, building length-bounded references from terms/synonyms/error patterns; it is not a remote vector service.
- asDurableTool captures actual Headless commits from non-readonly tools, attaching ExecutionReceipt only with an existing, unambiguous binding and continuous revisions.
- Without commits or clear attribution it returns only result, never fabricating operationId/state-change evidence from UI undoable or tool names.
- Receipts describe local project commits, without guaranteeing atomic, undoable, or exactly-once network side effects and local edits.

## Durable Schema Upgrade and Host Adoption Contract

These are mandatory host adoption boundaries, not database migration acceptance results; based on the frozen contract in the domain-neutral plan (historical design archived separately) and CLI design §8.4 (historical design archived separately). Earlier CLI projectRevision/commandId ledger descriptions are old contracts; current wiring uses externalStateBinding/ExecutionReceipt, so old stage-completion markers do not establish acceptance of this upgrade.

- **Engine ownership:** the external rimeagent package owns schema/IndexedDB version 2, legacy record conversion, original backups, reference/digest checks, transaction rollback, and recovery-chain validation. The host continues using `rimecut-agent-v1` and existing sessionId, creating runtime only after stores open successfully; during upgrade it must not run/resolveApproval, rename/clear databases, or bypass failed conversion to restore operation.
- **Original history:** upgrade must preserve original database backups and semantics/digests of historical tool_result JSON/immutable artifacts. Old results may retain historical fields such as undoable to preserve digest; this does not permit UI metadata in new durable results. Old committed-ledger metadata can convert to receipts only after scope, run, call, args, artifact, and digest are all verified; same-named result.data fields cannot supply execution evidence.
- **Ambiguous recovery:** legacy active cursor/approval/intent with unprovable attribution/completion must block; bindings must not be lost, reset to new state, or automatically reexecuted. Missing snapshot hooks for bound runs, scope changes, or discontinuous before/after chains must also fail closed; only matching committed execution advances checkpoint binding. A non-idempotent intent-only crash window does not become automatically retryable merely through receipts.
- **Receipt visibility and provenance:** receipts are separate execution/ledger evidence, never model messages, session tool_result, or result artifacts. The host maps real Headless commit commandId to single-command operationId only; multiple commands provide stateChange only when complete, continuous, and unambiguously attributed, without synthesizing operationId. UI undoable/commandCheckpoint, tool names, or before/after describe differences do not replace committed provenance; receipts grant neither cross-database transactions nor exactly-once remote side effects.
- **Wired and still required:** [agent-runtime.ts](agent-runtime.ts) delegates database opening to the external adapter, clears cached Promises on failure, creates runtime after awaiting stores, and wraps tools once; [tool-context.ts](tools/tool-context.ts) fixes command origin and Session identity through a facade. Startup/approval/resume failures in [agent-store.ts](../../stores/agent-store.ts) show errors and retain retry entries. Legacy project-history seeding catches IndexedDB/migration failures into recoveryError, retains messages with their captured project-session ID, blocks new Agent side effects, and retries seeding from the visible Retry recovery action. A late completion cannot clear another project's recovery failure. Discarding to a new session epoch must not bypass schema blocking.

The rimeagent `0.9.0` baseline is preserved by the standalone extraction; original upstream provenance, local integration changes and the MIT license are recorded in the external repository's UPSTREAM.md and LICENSE. Public DurableAgentTool/HostSnapshot/ExecutionReceipt entry points, schema/backup declarations and migration/recovery source remain engine-owned in its `src/store/schema-migration.ts`, `src/adapters/indexeddb-database.ts` and `src/runtime/recovery.ts`. Extraction changes dependency resolution, not schema versions or migration behavior, and does not establish successful real user database upgrades. The host delegates migrators and the agent loop to the external package rather than maintaining separate implementations. `scripts/rimeagent-dependency.test.ts` verifies matching immutable pins, installed source resolution and browser bundles for both hosts; engine behavioral tests run in the standalone repository.

## Domain Tools and Plugin Skills

GenAI task tools inspect the same panel task ledger, request provider-backed video cancellation, and retry saved prompts/provider/model/dimensions/duration/references plus the original timeline insertion choice and optional start time. The panel and Agent use one project-scoped reference-slot store; Agent can list, add, replace, change role, remove and clear slots without exporting media bytes. Host Undo metadata accepts operation-aware checks for mixed read/edit tools and is removed before durable engine execution.

[tools/index.ts](tools/index.ts) clears and registers built-in tools; [skills/index.ts](skills/index.ts) rebuilds built-in skills then adapts ai.skills plugin contributions.
[tool-context.ts](tools/tool-context.ts) encapsulates EditorCore managers, ID resolution, seconds/ticks conversion, and overlap queries; tools do not directly manipulate React state.
Edits enter Headless through stable manager operations; for example [trim-element.ts](tools/element/trim-element.ts) calls timeline.updateElementTrim rather than assembling wire edits itself.
The tool facade marks command origin and checks the current Session remains the captured binding; raw UI-manager calls do not automatically inherit agent origin.
Plugin tools receive limited domain operations through PluginToolHost; new skills must not copy session loops or bypass public editing contracts.
[panel-edit-tools.ts](tools/panel-edit-tools.ts), [panel-asset-tools.ts](tools/panel-asset-tools.ts), and [panel-project-tools.ts](tools/panel-project-tools.ts) expose the panel audit canonical manager operations through validated, serial tools. Static parameter edits use the element/effect/mask registries; media imports, project files, snapshots, exports, custom LUTs, network sources, and scene deletion require explicit approval annotations. Domain tools carry a host-only undo capability only when their operation authors undoable project history; reads, playback and file-only operations default to false, and the capability is stripped before durable engine execution. Long-running export and local transcription work is represented by project-scoped host task records with progress, cancellation and terminal status; transcription cues are inserted only by a separate commit step. Tracking exposes capability discovery, target lifecycle, bake and clear through the plugin host and same host tracking history/keyframe managers. The chooser wrapper settles and removes its temporary input after source selection, File-only selection, cancellation or error; LUT import and media relinking use File-only mode so a native path callback cannot settle them prematurely. Preview overlay controls remain view-local and do not author project state.
[annotations.ts](tools/annotations.ts) distinguishes parallel readonly, serial edit/history/playback, and approval-required destructive/billable operations.
[tool-annotation-contract.ts](tools/tool-annotation-contract.ts) checks explicit policy; annotations are scheduled by the engine runtime, not network isolation or a permission sandbox.

## BYOK and Host Model Construction

[ai-settings-store.ts](../../stores/ai-settings-store.ts) provides user-selected provider/baseUrl/apiKey/model, optional `contextLength` (`Auto` model detection by default, `8K`–`2M` presets including `1M`, or custom token counts), and enabled role overrides (including per-role `contextLength` overrides).
Role switches fetch the corresponding configuration again; an application-wide model must not replace user selection. Persisted settings do not imply OS keychain or encryption guarantees.
[llm-backend.ts](llm-backend.ts) registers the host backend only on module load, not for every message; streaming execution remains delegated to rimeagent VercelAIBackend.
Web [llm-host.ts](llm-host.ts) returns null; OpenAI uses shouldUseDirect for direct or same-origin proxy routing, while other providers retain the engine's default backend.
The proxy [chat route](../../app/api/ai/chat/route.ts) receives selected configuration, messages, and tools and forwards chat/completions; BYOK is not always direct from the browser.
Tauri [Vite alias](../../../../tauri/vite.config.ts) replaces llm-host with native HTTP from the [host adapter](../../../../tauri/src/shims/llm-host.ts), without depending on Next services.
[native-llm-backend.ts](../../../../tauri/src/shims/native-llm-backend.ts) only constructs models: official Anthropic addresses use the native protocol, others use OpenAI-compatible routing.
[llm-sse-sanitizer.ts](llm-sse-sanitizer.ts) repairs specific malformed tool-call deltas and wraps per-choice `reasoning_content`/`reasoning` delta runs into a single closed `<think>...</think>` block before visible content, tool calls, `finish_reason`, `[DONE]`, or stream EOF, without acting as a generic response validator or a new agent loop.

## Privacy and External Side Effects

By default only agent messages go to the user-selected model; they may include system rules, tool results, and timeline text context, so this must not be simplified to “only user input” or “project text never leaves the device”.
New tools/Providers must not implicitly upload media; ordinary chat transport does not automatically attach raw media bytes.
Explicit remote tools have separate boundaries: [genai_generate_image](tools/genai/genai-generate-image.ts)/[genai_generate_video](tools/genai/genai-generate-video.ts) require approval and use separate GenAI BYOK settings.
Video tools can accept project-media references; outbound transfer/generation/disk writes delegate to [run-video-generation.ts](../genai/video/run-video-generation.ts), so not all AI features are offline.
[genai-write-prompt.ts](tools/genai/genai-write-prompt.ts) is a remote text call without local edits, marked serial remote write; it does not mean all remote tools require the same approval policy.
New fields in context, plugin outputs, or tool results require review of outbound scope; this spec is not a full privacy audit of external dependencies, servers, or third-party Providers.

## Evidence and Verification Scope

- [agent-runtime-host-boundary.test.ts](__tests__/agent-runtime-host-boundary.test.ts): descriptor binding and UI metadata isolation.
- [context-management.test.ts](__tests__/context-management.test.ts): model context-window resolution, compact skill catalog and on-demand skill selection, bounded dynamic timeline snapshots, deterministic `summarizeContext` compaction, attempt-3 `filterTools` narrowing, and end-to-end 32k-budget overflow recovery and session healing.
- [tool-command-origin.test.ts](__tests__/tool-command-origin.test.ts): actual manager-commit receipts, UI interleaving, and project-navigation isolation.
- [tool-protocol-path.test.ts](tools/__tests__/tool-protocol-path.test.ts), [tool-annotation-contract.test.ts](tools/__tests__/tool-annotation-contract.test.ts): tool wiring/policy constraints.
- [llm-transport.test.ts](__tests__/llm-transport.test.ts): Web role overrides through the proxy, not availability of every provider or real upstream.
- [llm-sse-sanitizer.test.ts](__tests__/llm-sse-sanitizer.test.ts), [retrieval.test.ts](rag/__tests__/retrieval.test.ts): stream repair and local retrieval.
The prior host-boundary review statically checked source and installed dependency contracts/migration source only, without builds/tests, real IndexedDB upgrade/rollback/reopen/approval/replay matrices, real model HTTP/SSE, or Web/Tauri device acceptance. Joint integration evidence is still required, with rimeagent default transport/platform behavior confirmed per version/target. See the next section for the focused test of thinking-output parsing in this change.

## Thinking Output and Run Lifecycle Presentation in Chat Messages

One or more consecutive `<think>...</think>` blocks at the beginning of an Assistant message (including optional leading or inter-block whitespace) are merged into a collapsed-by-default, expandable thinking block; text after the last leading closing tag displays as the Markdown answer. Even if streaming splits `<think>` or `</think>` across increments (including a partial opening tag for a subsequent leading `<think>` block), thinking content must not enter the answer body; incomplete opening-tag prefixes are withheld. Thinking content still unclosed at response completion remains in the collapsed block rather than appearing as answer text. While thinking is actively streaming without answer body text, the collapsed header displays an active thinking indicator and single-line preview; once answer text starts or streaming settles, the collapsed header switches to a settled thought-process label. Parsing applies only to leading blocks on assistant messages; user messages and mid-answer tag blocks are outside supported scope.

Consecutive tool-only assistant steps within a turn aggregate into a collapsible action summary that pairs summaries by `toolCallId` (falling back to exact tool-name matching only for legacy ID-less records without cross-consuming out-of-order parallel or `switch_expert_role` results), counts only confirmed results as executed while marking unapproved or cancelled queued calls as `awaiting_approval` or `interrupted`/`pending`, and displays undoable-edit counts, while settled turns render explicit theme-aware outcome footers (`completed`, `max_iterations`, `interrupted`/`cancelled`, or `failed`) and inline chat continuation/recovery cards for step-limit pauses and interrupted runs.

Parsing and chat UX behavior are covered by [agent-thinking-content.test.ts](../../components/editor/panels/agent/__tests__/agent-thinking-content.test.ts) and [agent-chat-ux.test.tsx](../../components/editor/panels/agent/__tests__/agent-chat-ux.test.tsx).
