---
id: web-template-assets
type: submodule-design
status: draft
title: Template Archives, Bindings, and Media Assets
parent: web-app
depends-on: [web-storage, web-media-ingest]
---

# Template Archives, Bindings, and Media Assets
## Responsibilities and Boundaries
This module owns template definitions, parameter bindings, asset source resolution, media ID remapping, usage-range packaging, and the `.rimt` ZIP byte format.
[types.ts](types.ts) defines template/clip/preset, parameter targets, assets, and instance templateMeta; template aspect ratios include 3:4. It is not an independent project schema or core scene evaluator. The shared canvas-size mapping keeps 3:4 template previews and instantiated project canvases at 1080×1440.
Project transactions, scene editing/time semantics remain with the shared core; application managers and UI only instantiate and wire resources. See the [architecture](../../../../../ARCHITECTURE.md).
[template-pack.ts](template-pack.ts) separates manifest from scene/thumbnail; fields such as minAppVersion are metadata and do not mean compatibility is checked during import.

## Definitions, Registration, and Bindings
[store.ts](store.ts) separates builtin/community/remote into three Maps; an item with the same source and ID is replaced, while get prioritizes builtin, community, then remote.
Tag filtering is case-insensitive and matches any tag; search covers name, description, and tags. This is not a remote template download service.
[builtin-loader.ts](builtin-loader.ts) fetches JSON-form `.rimt` from a registry, isolates individual failures, and returns an empty list on overall failure.
[definitions/index.ts](definitions/index.ts) provides source-code built-in templates; the two built-in sources are assembled in the application initialization chain.
[user-template-db.ts](user-template-db.ts) uses separate IndexedDB for template definitions and does not own source-project media files.
[Parameter resolution](param-resolver.ts) uses structuredClone and applies supplied values or defaults across element/effect/track/scene bindings.
Lookup covers main/overlay/audio in the current scene and does not recurse into nested scenes; missing targets are silently skipped during apply.
validateBindings returns per-binding identity diagnostics and only confirms entities/effects exist; it does not validate property paths, value types, or scene-prop validity.
Although transform is declared in the type, apply does not execute it; dotted paths can create intermediate objects and this is not a complete schema validator.

## Asset Sources and Import IDs
[extract-assets.ts](extract-assets.ts) recursively visits template-clip, collecting video/image and upload audio, deduplicated by mediaId; it does not collect library audio.
Readable assets no larger than 2MiB are embedded as data URIs by default; large assets retain URL and sourceProjectId, while missing media is recorded as a placeholder.
Non-File sources are read completely only when declared size permits embedding; read failures retain the source reference rather than unconditionally materializing large files into JS.
[asset-source.ts](asset-source.ts) resolves non-placeholder assets as Blob from embedded data, usable URL, or source-project reread; returns null when none work.
Embedded data takes precedence over size gating. URL sources check declared size and response headers and read in chunks, accepting at most 512 MiB. Source-project full reads require known size within the limit.
sourceProjectId is a persistent reread hint, not a guarantee the project remains present; blob URLs are session display resources, and localPath is currently not used by this resolution.
The [template panel](../../components/editor/panels/assets/views/templates.tsx) shares video sampling sources between cards and details. It prefers current-project media, then resolves sampleable video from template embedded data, source-project media, or bounded URL, preserving panorama and stabilization metadata. Resolution and cold sampling follow visibility demand and can be canceled on exit.
Static cards/details prefer explicit covers. Missing or placeholder covers can be progressively filled from arrived sampling cells. Hover can play short video or panorama sampling preview; on exit the static cover returns.
[Media remapping](remap-media-ids.ts) mutates mediaId on videos/images/upload audio across all tracks and nested scenes, retaining original values when no mapping exists.
It does not create scene/element IDs or rewrite arbitrary string fields such as mediaOverrides.
[TemplateManager](../../core/managers/template-manager.ts) binds parameters using old IDs first, then recursively generates scene/track/element/effect/mask IDs for scene instances.
The manager also repairs effect/mask animation paths, main-track transition references, and nested editable entries; freeform point animation paths remap their mask ID while retaining the path point ID and component suffix. mediaId is mapped separately after asset import.
insertTemplateClip currently clones internal scenes without this complete ID-regeneration path, so not all instance entry points can be claimed to follow identical rules.

## Archives and Range Packaging
The [export service](../../services/template/template-export.ts) orchestrates manifest.json, scene.json, optional thumbnail.webp, and assets entries, then commits; on failure it discards and throws.
[rimt-archive.ts](rimt-archive.ts) writes STORE entries in order, UTF-8 names, incremental CRC32, data descriptors, and central directory, using ZIP64 for overflowing fields.
Callers must serialize writeFile calls and finally close; the writer's current marker is not actually set, so do not rely on it to detect concurrent writes or repeated close.
[pack-ranges.ts](pack-ranges.ts) reuses retime mapping, recursively gathers source ranges by mediaId, and by default merges ranges separated by no more than one second.
Remapping clones the scene and changes only source trim/sourceDuration/curve sourceTime, not timeline startTime/duration; image bytes are not cropped.
[encode-ranges.ts](encode-ranges.ts) requires sorted, nonoverlapping ranges, decodes ranges through the media adapter, re-encodes MP4, and streams output into ZIP with backpressure.
Video configuration lowers bitrate first, then tries reducing the long edge; probe failure, no decodable track, or empty range explicitly errors, and lossless preservation of original encoding is not guaranteed.
Range transcoding is enabled only when export finds source-project media; small embedded assets may be written unchanged, so not every asset is necessarily range-trimmed.
Current source resolution takes the first sourceProjectId for all ranged media, presenting a resolution risk for multi-source project templates.
The [import service](../../services/template/template-import.ts) recognizes ZIP magic or old JSON; ZIP must contain manifest/scene, and assets are read back as Blob then converted to data URI.
Exported encoded audio is written as assets/id.mp4, but import looks for id.mp3 for audio type, creating a round-trip loss risk; export comments do not conceal the implementation difference.
Import has no complete schema/version/expanded-size validation; ZIP64 writer support does not mean large archive imports have bounded memory.

## Display Resources and Error Scope
[asset-resolver.ts](asset-resolver.ts) is a display cache, not a durable source resolver; clearCache revokes its object URLs, and font loading is best-effort.
[preview-source.ts](preview-source.ts) prefers explicit previewVideo, otherwise derives from the first available main-track video; the window is at most five seconds and aligned to trimStart.
Preview cache retains four entries per template ID, revoking blob URLs on eviction/deletion; posters are sampled through the media adapter, and panorama sources require a dedicated sampler.
The [file sink](../../services/template/template-file-saver.ts) streams through a picker when available, otherwise collects a Blob, retaining large-archive memory risk in the latter case.
The [template panel](../../components/editor/panels/assets/views/templates.tsx) performs media admission, project import, and old/new ID mapping, diagnosing missing assets; placeholders are currently skipped.
IndexedDB failure in the manager leaves in-memory templates usable, which does not establish persistence across sessions; imported thumbnail URLs are also not durable content.

## Inspection and Verification Entry Points
[Binding tests](__tests__/validate-bindings.test.ts), [extraction tests](__tests__/extract-assets.test.ts), and [source tests](__tests__/asset-source.test.ts) cover binding existence and source gating.
[Media ID tests](__tests__/remap-media-ids.test.ts), [range tests](__tests__/pack-ranges.test.ts), and [encoding tests](__tests__/encode-ranges.test.ts) cover recursion, time mapping, and mock configuration probing.
[ZIP tests](__tests__/rimt-archive.test.ts) cover CRC, ZIP64 fields, and JSZip round-trip for small archives; [preview tests](__tests__/preview-source.test.ts) cover asset selection.
[Manager ID tests](../../core/managers/__tests__/template-manager-id-remap.test.ts) check animation-reference regeneration, not complete template-archive round-trip.
This draft checks only source and test entry points; no tests, builds, or browser/host large-media verification were run. The risks above remain, and no platform or ZIP64 production-load verification is claimed.

## Template Instance Parameter Reapplication

Template-created scenes retain their template parameter definitions after instance IDs are regenerated. Every element/effect/track binding is remapped through the same ID map used for the instantiated scene; reapplication validates values and bound identities before it computes a new scene payload. The editor commits that payload through `scene.replace-content`, which preserves the scene ID, main-scene identity, and project order and records one project transaction for undo/redo. Legacy scenes may infer bindings only when the complete track/element/effect topology matches the immutable template unambiguously; otherwise reapplication fails without mutation.
