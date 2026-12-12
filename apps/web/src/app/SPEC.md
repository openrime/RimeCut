---
id: web-site-services
type: submodule-design
status: draft
title: Site Routing and Server Adaptation
parent: web-app
references: [web-ai-domain, web-genai-tasks, web-storage]
---

# Site Routing and Server Adaptation

## Ownership and Entry Points

This module owns Next.js pages, layouts, site metadata, and API adaptation, including accompanying site services such as db, feedback, and env.
[layout](layout.tsx) assembles theme, tooltips, notifications, and language bootstrap; initial bundles load using the server locale.
The [home page](page.tsx), [privacy page](privacy/page.tsx), and [terms page](terms/page.tsx) are site pages, not editing-core entry points.
[metadata](metadata.ts), [robots](robots.ts), and [sitemap](sitemap.ts) manage site presentation and indexing descriptions, not substitutes for project access/storage contracts.
app defaults to Server Components; pages needing interaction, hooks, or browser APIs explicitly use client boundaries.
The [projects page](projects/page.tsx) and [editor page](editor/[project_id]/page.tsx) are routing entry points for local-project workflows.
Shared controls and editing interactions belong to the [components spec](../components/SPEC.md); core managers/services still hold business state.
Tauri reuses shared UI without owning the Next.js server; see the [Tauri spec](../../../tauri/SPEC.md) for host adaptation.

## Local Project Routing and Lifecycle

[projects-data](projects/projects-data.ts) exports `useProjectsData` and `shouldLoadProjects`, connecting to browser storage service.
Initial list loading is allowed even when hidden; after initialization it does not reload while hidden, but may refresh when visible.
Loading first awaits the shared migration Promise, then reads project metadata; finally clears loading and migration-display flags.
Load failures record diagnostics and end loading state; isInitialized does not mean every project loaded successfully.
Project creation writes a default scene and current version; rename/duplicate use Headless project-document helpers to preserve document wiring.
Duplication also copies media and LUT assets; deletion calls project/media deletion interfaces. These steps are not cross-resource atomic transactions.
[projects/store](projects/store.ts) manages list presentation state, separate from authoritative business state in open projects.
The editor route passes parameters to [EditorProvider](../components/providers/editor-provider.tsx), which manages loading, session binding, and exit cleanup.
Desktop panels and mobile layouts consume the same editor; layout preferences are not another project-timeline copy.

## Server Database and Feedback

[db/index](../lib/db/index.ts) creates module-cached database access with postgres/Drizzle, obtaining the instance when the exported object is imported.
[db/schema](../lib/db/schema.ts) defines feedback id, message, createdAt; this database does not store local projects or browser media handles.
Server database and browser project storage persist independently; feedback submission is not project synchronization, backup, or a cross-database transaction.
[feedback/types](../lib/feedback/types.ts) defines SubmitFeedbackInput/FeedbackEntry and maximum message length.
submitFeedback in [feedback/queries](../lib/feedback/queries.ts) generates an ID, writes the database, and returns an entry with ISO time.
The [feedback route](api/feedback/route.ts) accepts POST, rate-limits requests and checks message schema, returning 201 and entry on success.
Defined input errors return 400 and rate limiting 429; undeclared failure paths are not generalized into a unified error protocol here.
[FeedbackPopover](../lib/feedback/components/feedback-popover.tsx) consumes it, preventing duplicate submission while sending and notifying users/ending pending on failure.
Success clears the draft and closes the form; browser-local history retains at most 20 entries and is not a server query interface.

## Environment and Health Entry Points

[env/web](../lib/env/web.ts) parses environment using Zod at module evaluation, including runtime mode, site URL, and server connection configuration.
Initialization fails if schema requirements are unmet; callers cannot assume every missing configuration has a runtime default.
Browser site display settings, server connections, and user model settings are separate boundaries and should not substitute for each other.
GET on the [health route](api/health/route.ts) returns only 200/OK, a lightweight liveness entry.
It does not check database, upstream models, WASM, GPU, or local-project readability and cannot establish full service readiness.

## AI/GenAI Server Adaptation

The [AI chat route](api/ai/chat/route.ts) accepts user-selected model configuration, messages, and tools and adapts upstream streaming chat responses.
Malformed requests, upstream failures, missing response bodies, and network failures have corresponding error responses; page components do not rebuild stream consumption.
BYOK, default outbound messages, domain tools, role overrides, and host transport contracts delegate to [web-ai-domain](../lib/ai/SPEC.md).
The [GenAI proxy](api/genai/proxy/route.ts) provides Web transport adaptation for generation requests, queries, cancellation, and result downloads.
It transforms request envelopes and forwards upstream status/responses, returning errors on network failure; it does not own local-project editing or task persistence.
Generation state, explicit outbound media, cancellation semantics, result import, and resource lifecycles delegate to [web-genai-tasks](../lib/genai/SPEC.md).
The proxies are not the same session protocol; default chat-message rules must not be generalized to all generation-task data boundaries.
Vendor field details are not duplicated here; route availability does not establish real-model, cross-platform, or complete privacy verification.

## Evidence and Verification Scope

- [projects-data.test](projects/projects-data.test.ts): initial hidden loading, skipping hidden initialized loads, and visible refresh conditions.
- [GenAI route.test](api/genai/proxy/__tests__/route.test.ts): task-path transformation with mocked upstreams and missing task ID errors.
- [llm-transport.test](../lib/ai/__tests__/llm-transport.test.ts): chat-consumer model selection and proxy wiring, with details owned by the AI spec.
This review statically checked the routes, interfaces, service implementations, consumers, and test entry points above; no tests, builds, database, or real upstream acceptance were executed.
This spec remains draft; site text, a single health response, and mocked tests do not constitute complete product/platform verification.
