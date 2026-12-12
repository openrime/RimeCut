---
id: web-storage
type: submodule-design
status: draft
title: Browser Persistence and Migration
parent: web-app
---

# Browser Persistence and Migration

## Responsibilities and Boundaries

This module owns browser storage of projects, resource metadata/bytes, and legacy project migration; not editing algorithms, Session revisions, or runtime resources.
The entry point is [service.ts](service.ts), with data interfaces in [types.ts](types.ts); see [project-document.ts](../../../../../packages/api/src/headless/project-document.ts) for the public checkpoint contract.
On save, the [project manager](../../core/managers/project-manager.ts) obtains a Session snapshot matching the project; storage does not construct another authoritative document.
The [project list](../../app/projects/projects-data.ts) calls load, rename, duplicate, and delete; rename/fork delegate to [bundle operations](../../lib/headless/project-document-bundle.ts).

## IndexedDB and OPFS

- [indexeddb-adapter.ts](indexeddb-adapter.ts) stores projects, favorite sounds, and media/pixelmask/LUT metadata in per-project databases.
- [opfs-adapter.ts](opfs-adapter.ts) stores corresponding resource bytes, with separate directories for project media, pixelmask, and LUT.
- Files from file sources are written to OPFS; non-file sources retain identity descriptions only, read through host adaptation in [input-source](../../lib/media/input-source.ts).
- Media saving strips runtime url; restoration rebuilds display URLs, awaiting authorization preparation for native paths first, while forWorker skips main-thread-only calls.
- Missing metadata or required files returns null; telemetry enrichment failure does not prevent media opening, and cached values do not override existing explicit false.
- createWritable callers own close or abort; set performs write → close, not a commit of all project resources.
- Capacity estimation in [quota.ts](quota.ts) reserves 50 MiB; unavailable estimation permits continuation without guaranteeing later write success.

Media metadata optionally stores `dimensionSpace` (`display` or `coded`). Absence retains the legacy Web display-axis convention; verified Windows native probes explicitly store `coded`. The field travels with width/height/rotation through portable Session/document metadata. Restore does not infer it from source kind or rewrite dimensions.

## Project Bundles and Unknown Data

[provider-migration.ts](../../lib/project/provider-migration.ts) validates bundleVersion=1, project identity, and basic Provider structure, normalizing existing identity mappings; it is not a complete document validator.
bundle.document is the canonical checkpoint, preserving unknown envelope, scene payload, and opaque Provider config allowed by the public contract; existing bundles are not rebuilt from UI projections.
When a bundle exists, Provider locks project from document, and the legacy providerConfig mirror cannot override canonical config; unused mirror conflicts do not cause project reconstruction on load.
Saving still normalizes mirror keys: differing data for the same canonical ID rejects writing rather than silently choosing one.
Without a bundle, legacy Provider structures migrate; records declaring projectSchemaVersion=2 must pass strict structural validation, and corrupt records cannot masquerade as old format to be repaired.
Unknown Provider IDs remain for runtime diagnostics; authored locks are not invented from current platform or scene content.
Legacy UI serialization of projects/scenes explicitly selects fields; bundle unknown-field preservation must not be generalized to every old record or arbitrary migration.
Dates are written as ISO strings and restored as Date; audio-track AudioBuffers are not persisted. Session undo stacks and GPU/DOM handles do not belong in bundles.

## Migration and Corruption Handling

- [migrations/index.ts](migrations/index.ts) registers 0→32; project version, Provider projectSchemaVersion, and bundleVersion are separate version axes.
- [base.ts](migrations/base.ts)/[types.ts](migrations/transformers/types.ts) define permissive ProjectRecord input and results containing project, skipped, reason.
- [runner.ts](migrations/runner.ts) sorts by from and writes back step by step for each project; skipped stops later steps for that project, while exceptions propagate.
- Without explicit version, nonempty scenes means v1, otherwise v0. The structural migration runner handles versioned IndexedDB records independently of camera conversion.
- The Rust project file boundary migrates the last correction-based panorama camera before import writes a new project. On local load, the canonical scene payloads take precedence over the editor mirror. Legacy mirror-only scenes use the same timeline migration through WASM. An import creates a new project while the source file stays intact. A loaded checkpoint is written back through the normal save path.
- Panorama migration preserves horizontal coverage and fits distortion to the previous projection. The supported inputs, animation sampling, and error behavior are specified in the output camera contract (historical design archived separately).
- Projects missing metadata are skipped; this is not complete corruption tolerance or an automatic-repair promise for all damaged scenes/dates.
- The service coalesces its own migration Promise and does not clear a failed Promise; the project list has separate caching, not global mutual exclusion or automatic retry.
- [v31→v32](migrations/transformers/v31-to-v32.ts) changes only specified old stitchMode values; field preservation in other historical reconstruction steps requires per-version review.

## Write and Cleanup Boundaries

IndexedDB adapter resolves on request success without waiting for transaction complete; this does not establish durability confirmation or cross-database atomic transactions.
Resource saving writes OPFS before metadata; on failure it attempts byte removal while preserving the original error. Compensation is not rollback of old values or atomic replacement.
Resource/project-media deletion uses multiple independent operations; deleteProject deletes only project records, and clearAllData only clears the project table; callers compose cleanup.
Migration writes back every step with no whole-batch rollback; there is currently no unified transaction guarantee across IndexedDB, OPFS, and Session.

## Evidence and Verification Scope

- [project-document-bundle.test.ts](__tests__/project-document-bundle.test.ts): canonical checkpoint and unknown envelope preservation.
- [provider-migration.test.ts](__tests__/provider-migration.test.ts): corrupt current structures, canonical priority, conflict rejection on write.
- [service-media-restore.test.ts](__tests__/service-media-restore.test.ts): source restoration, authorization order, telemetry degradation.
- [opfs-adapter-writable.test.ts](__tests__/opfs-adapter-writable.test.ts): mocked streaming write/close/abort entry points.
- [camera-guard.test.ts](migrations/__tests__/camera-guard.test.ts), [v31-to-v32.test.ts](migrations/__tests__/v31-to-v32.test.ts): camera rejection and specified-value migration.
This was static documentation inspection only, without tests or real browser/Tauri persistence; crash recovery, quota races, and unknown-field preservation through every historical migration still require dedicated evidence.
