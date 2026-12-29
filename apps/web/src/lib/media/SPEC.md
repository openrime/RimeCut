---
id: web-media-ingest
type: submodule-design
status: draft
title: Media Admission, Probing and Source Adapters
parent: web-app
---

# Media Admission, Probing, and Source Adaptation

## Responsibilities and Non-Goals

The file-selection wrapper requests one completion mode. Source mode returns native locators without reading selected media into renderer memory; File mode materializes bytes only for consumers such as relink and LUT import. Native chooser cancellation and failure settle the wrapper and remove its temporary input.

Owns browser wiring for import, admission, range-read adaptation, metadata probing, thumbnails, and background-patch scheduling.
Does not own private-format parsing/repair algorithms, host permissions, project transactions, or platform-neutral media algorithms.
Boundaries follow the [application spec](../../../SPEC.md) and [architecture](../../../../../ARCHITECTURE.md).
[types.ts](types.ts) preserves asset identity through source; url is only a display URL, not a substitute for the source, and `MediaAsset` explicitly surfaces `type`, `videoCodec`, `fps`, and `hasAudio` above `MediaAssetData`'s index signature so structural consumers (including project decode codec-policy evaluation) match typed optional fields directly.

The shared [media panel](../../components/editor/panels/assets/views/assets.tsx) uses [Chonky2 integration](../../components/editor/panels/assets/views/media-file-browser.tsx) for a combined folder/media grid and hierarchical tree view, breadcrumbs, navigation history, search, selection, icon toolbar actions and native inline folder renaming through cards/rows, F2 or the context menu. Because Chonky2 7.0.0 has no native tree view mode, tree mode adapts Chonky2's virtualized single-column list with a `ListTree` view toggle, per-level indentation, accessible disclosure chevrons (`aria-expanded`) on non-empty directories, double-click/Enter and Left/Right arrow fold/unfold, and hierarchical per-directory sorting. There is no separate Rename toolbar button. Web and Tauri pin Chonky2 7.0.0 because it retains user-selected grid mode in narrow editor panels. The host supplies existing React media previews through its public icon renderer, preserving duration/plugin badge overlays and native timeline drag/add behavior. Image export continues through the existing host save-target service. The library receives file descriptors and host callbacks; no remote file-service URL or user-media upload is configured.

Users create folders under the current folder (or the selected folder context in tree view), browse folders and assets in grid or foldable tree order, rename or delete selected non-root folders, cut/paste media or folders into another folder, and import into the open/selected folder or the library's drop destination. Folder deletion reparents its direct child folders and assigned assets to the deleted folder's parent; the Media root cannot be renamed, moved or deleted. Descendant/self moves fail before any organizational record is changed. Folder records and asset-ID assignments live in the `rimecut.mediaFolders` project settings extension, preserving empty folders without changing media source identity, asset IDs, or timeline references. Assets without an assignment and assets in legacy projects appear in the Media root.

[file-browser.ts](file-browser.ts) maps folders and assets to separate transient browser identities while retaining each source ID and parent folder ID for project transactions, and when host network sources are enabled it also projects read-only virtual `network-folder` (`netdir:`) and `network-file` (`netfile:`) entries (`droppable: false`, `draggable: false`, `renamable: false`) without mutating `rimecut.mediaFolders`. Unloaded network folders report `hasChildren: true` so tree disclosure toggles can lazily fetch remote listings, synthesize ancestor breadcrumbs in Grid view, and expand remote ancestor chains when switching from Grid to Tree view. It builds the complete breadcrumb, counts direct children without parsing source paths, sorts siblings within each directory level, and flattens unfolded tree branches in pre-order traversal with cycle guards; active search queries include matching nested descendants and their ancestor chain even when collapsed. Native timeline dragging remains host-owned; the file manager moves folders by drag and assets/folders by its clipboard actions. Browser files and action definitions retain stable references across selection updates so double-click activation survives a re-render. Loading never replaces the library's drag/drop context. Mutations await the host project-settings transaction and reject overlapping submissions; imports retain the destination captured at selection/drop and merge their assignments with current project metadata. Switching from a nested grid folder to tree view resets the root to Media while unfolding that folder's ancestor chain, and reveal requests expand ancestor folders (or open the containing folder in grid mode) before calling the library's reveal API.

The extension is host-owned project metadata, not a media source descriptor or Rust timeline field. `ProjectManager.updateSettingsExtension` changes it through the existing project settings transaction, and the project's settings persistence carries it through save/load and project-document export. Folder UI actions use the shared Web implementation consumed by Tauri; this module does not provide a second host-specific panel or duplicate media storage.

## Public Entry Points and Sources

The Media Assets tree view uses one full-width Name column with native name sorting, per-depth indentation, disclosure controls on non-empty folders, and the existing thumbnail/badge renderer. Scoped host styles hide Type, Size and Date modified headers and row cells in both Web and Tauri. The toolbar's media import button maps Chonky2's upload action icon to Lucide `Import` (an inward arrow entering a container) while keeping `Download` distinct for image clip saving, and Chonky2's Actions and Options menu buttons are rendered icon-only while retaining their localized button names and native menus.

MediaBunny registers `@mediabunny/prores` before codec capability probes; imported ProRes files can therefore be identified without decoding their frames.

Sources belong to [API pipelines](../../../../../packages/api/src/pipelines.ts): file, native-path, app-container-path, content-uri.
[input-source.ts](input-source.ts) provides create, readBlob, createDisplayUrl, getSize, readRange, and optional readRanges.
Web supports only file; other sources throw explicitly and are not coerced into Blob or path strings.
[source-reader.ts](source-reader.ts) converts File/MediaSource to SourceReader; read uses half-open interval [start,end).
The [public reader contract](../../../../../packages/api/src/injection-points.ts) batch-reads at most 256 ranges and 16 MiB total, concatenated tightly in request order.
Optional batch reads are exposed only for native/app-container paths that are not http://asset.localhost/; others retain single-range reads.
Native source readers may provide prepareTelemetry(requiredBrand); admission revalidates host source and parser identity each time. Web File does not provide this capability.
The [Tauri alias](../../../../tauri/vite.config.ts) replaces processing/input-source without maintaining a second UI.
[file-upload-source.ts](file-upload-source.ts) owns the picker/source adaptation seam consumed by the shared upload hook. Web opens the hidden input and preserves File sources; Tauri replaces only this adapter for native dialogs, Android grants and authorized native paths. Input normalization may be asynchronous and must finish before source callbacks receive the resulting MediaSource array. The host resolves E2E fixture placeholders through its gated fixture command before media probing; placeholders must not become empty File-backed assets.
The [native reader](../../../../tauri/src/shims/native-media-input-source.ts) handles path commands, asset URLs, and Android URI transport.
[network-source.ts](network-source.ts) defines the host seam for static network media sources (`FTP`, `HTTP/HTTPS`, `WebDAV`): Web returns `isNetworkSourceSupported() === false` and exposes no network toolbar or dialog controls, whereas Tauri aliases `@/lib/media/network-source` to its native IPC shim. In Tauri, the shared media browser uses Lucide `Server` for the add-network-source toolbar action, mounted network-source roots, and remote file preview badges so network sources remain visually distinct from the Panorama Sphere `Globe` icon. [network-source-utils.ts](network-source-utils.ts) owns URL parsing, default port resolution, parent-traversal rejection, streaming protocol/manifest rejection (`rtsp://`, `rtmp://`, `.m3u8`, `.mpd`), and remote media-extension filtering consumed by [network-source-dialog.tsx](../../components/editor/panels/assets/views/network-source-dialog.tsx) and the asset panel.
URI permissions and native range validation belong to the host; TypeScript types do not prove persistent authorization.

## Admission and Private Extension Boundaries

[media-admission.ts](media-admission.ts) dispatches media.sourceAdmission and takes the first claimed result in dispatcher order.
[dispatcher](../plugins/dispatcher.ts) sorts by priority and isolates handler errors; admission exceptions become claimed rejections.
Unclaimed media defaults to admitted without caching; only claimed-and-admitted source objects enter the WeakSet.
Caching uses object identity, not filename/path; dispatcher notifications on registration, unload, and clear empty the validation cache.
Rejections are completed with ID, filename, path, status, version, and reason, then shown by the admission store without continuing ordinary processing.
Private extensions supply policy and metadata only through public admission/typeDetect/probe/decodeOpen injection points.
The public layer does not import private parsers or hard-code private-version policies; ordinary media must work with zero plugins.
repair.run is an in-memory callback from a trusted Provider, not persistent project data; this layer does not copy transformation algorithms.
executeMediaRepair coalesces in-flight execution by notice ID, re-admits, and checks original project identity before processing and before save.
Failure retains actionable rejection/diagnostics; success saves through MediaManager and only then removes the repair item.

## Format Registration, Selection Filtering, and Decode Boundaries

[format-registry.ts](../plugins/format-registry.ts) build() clears derived tables, registers built-in formats, then collects media.formatRegister; extensions normalize to lowercase dotted form, and later same-name registrations overwrite earlier ones.
The [public registration contract](../../../../../packages/api/src/pipelines.ts) MediaFormatRegistration provides extensions/mimeTypes/mediaType/container/presets; current registry indexes types and presets by extension, without using mimeTypes/container to determine decode capability. Supported extensions follow current build output; no camera-model suffix list is maintained.
processMediaAssets in [processing.ts](processing.ts) first uses the first nonempty media.typeDetect result, then calls getMediaTypeFromFile in [media-utils.ts](media-utils.ts): image/video/audio MIME prefixes take priority, filename registry lookup occurs only if unrecognized, and still-unknown files are skipped; presets are initial metadata and later video probing can override them.

The [asset panel](../../components/editor/panels/assets/views/assets.tsx) fileAccept combines current extensions from getAcceptString() with image/*,video/*,audio/*; when the registry is empty it uses only these three MIME wildcards. useMemo([]) reads it only on mount, not as a live subscription.
[use-file-upload.ts](../../hooks/use-file-upload.ts) uses accept to filter the file picker; dragged files go directly to processing without checking accept. The [paste entry](../../hooks/use-paste-media.ts) instead filters by clipboard MIME prefix, so extension registration does not imply all import entries accept it.
Extension recognition only chooses candidate media type; [input-source.ts](input-source.ts) provides bytes, and readVideoFile in [mediabunny.ts](mediabunny.ts) parses with ALL_FORMATS and checks runtime capability via videoTrack.canDecode(). Successful registration, selectable filters, or returned assets do not guarantee container parsing, codec availability, or preview success.

Derived-table construction belongs to loadPluginsOnce() at the end of [plugin loader](../plugins/loader.ts); invalidation/rebuild after plugin removal belongs to plugin-host lifecycle ([registry.ts](../plugins/registry.ts) unregister/clear), not reader/import consumers.
Current unregister/clear removes dispatcher handlers and other resources but does not rebuild the format table; although [dispatcher.ts](../plugins/dispatcher.ts) emits change notifications, format registry does not subscribe. Extensions/presets may remain after removal until explicit build(), and a mounted asset panel's accept also needs refresh; automatic hot-unload invalidation is not promised.

## Processing, Invariants, and Release

[processing.ts](processing.ts) performs admission, type detection, capacity checks, URL creation, and probing in order; a returned asset is not necessarily persisted.
Video-probe metadata and decodeOpen policies merge through injection points; media must not be implicitly uploaded.
Web rejects non-file sources; unsupported types/insufficient capacity are skipped, and progress is not guaranteed to reach 100% after skips.
Video probe failure or inability to decode gives a warning but may still return an asset with missing metadata; the whole batch is not an atomic failure.
The container-only `probeVideoRotation` in [mediabunny.ts](mediabunny.ts) reads video-track ordinal 0 clockwise rotation (`getVideoTracks()[0]`, matching native default selection, not primary-track ranking) and disposes Input without requiring a Web decoder. Only Windows native import uses it for orientation, preserving native coded dimensions and marking the stored asset `dimensionSpace: coded`; the Web full probe retains display dimensions. The shared scene-frame host converts display axes to coded axes only in scene requests, leaving stored dimensions for thumbnails/UI unchanged.
readVideoFile in [mediabunny.ts](mediabunny.ts) disposes Input in finally, and closes poster frames after drawing.
The 3-second poster wait limit protects only decorative thumbnails, not cancellation of underlying decoding; release of late results still needs dedicated verification.
[Image thumbnails](image-thumbnail.ts) manage temporary URLs/canvas; outer processing failure revokes display URLs, while success transfers them to asset lifecycle.
Thumbnail consumers use the generated cover when available. Only an image asset can use its original display URL as the cover. A video without a cover uses the surface's placeholder or sampled timeline cells.
[background-processing.ts](background-processing.ts) transfers tasks through WeakMap, runs stages concurrently, and serially commits patches in completion order.
Stages may declare requiresHeadlessSession; MediaManager makes only those stages wait for Session binding (EditorCore has already bound the thumbnail Worker), while ordinary metadata/telemetry stages run immediately, even in the same task as a poster. Waiting stages remain managed by the same controller; cancellation, removal, replacement, and project release wake them and prevent execution.
Patches strip id/source/url; token and AbortSignal prevent late submission from removed/replaced tasks.
Native video prepares a telemetry summary only after real dimensions are probed, returning pending metadata; background work reads chunks by token and commits compact storage before producing a ready patch. Unknown/zero dimensions do not generate gyro metadata. On project restoration, source and parser tokens are compared; on mismatch, old tracks/gauge snapshots are removed before replacement is scheduled; failure clears old gyro/GPS.
Native video PTS probing attaches the lossless compact `VideoFrameTimes` record, retained by pending-to-ready metadata patches and restoration when the parser/source fingerprint matches. Restored legacy arrays are compacted without reprobing. `portableMediaMetadata` also compacts legacy arrays on its cloned gyro object before document/resource duplication, leaving the source asset unchanged; project JSON persistence retains the self-contained record. This does not change source clocks, omit times or increase the Session IPC cap.
MediaManager waits for current Headless Session metadata update before publishing a patch to observable assets; after both persistence and Session-sync awaits it rechecks task signal, project generation, and asset identity, reverting stale commits to current metadata. Current storage APIs receive a complete buffer; 4 MiB host reads do not guarantee bounded JS heap.
Callers still need reconcile/cancelAll; Promise rejections returned by cancellation callbacks are swallowed, but synchronous throws still propagate and can interrupt batch cancellation or task replacement. Cancellation does not mean host work has drained.

## Verification and Open Questions

[Browser adapter tests](file-browser.test.ts) cover combined entries, distinct identities, breadcrumbs, ephemeral filtering, empty folders, rename/root guards, delete reparenting, cycle-safe moves, multi-depth tree folding/unfolding, hierarchical per-directory sorting, search across collapsed directories, ancestor collection, `list`-to-`tree` view preference migration, and read-only `FTP`/`HTTP`/`WebDAV` virtual folder/file projection across grid and tree views; [network source tests](__tests__/network-source.test.ts) cover Web disablement, URL parsing, traversal/streaming rejection, and remote media filtering; [browser icon tests](../../components/editor/panels/assets/views/media-file-browser.test.tsx) verify the inward `Import` toolbar glyph, distinct `Download` image-save glyph, and `Server` network-source glyph across the toolbar button, mounted network-source roots, and remote file badges (distinct from the Panorama Sphere `Globe` icon). Focused real Web verification exercised native new-folder editing, F2/Escape, search, Back/Forward/Up, narrow-panel grid/tree switching, three-level nested directory/file fold and unfold (`0px`/`16px`/`32px` indentation and `64×36` asset previews), search matching inside folded directories, real media import, timeline insertion and native dragging, cross-folder cut/paste/deletion, and save/reopen with retained media, timeline references and view/sorting preferences. The Tauri frontend production bundle also builds; this does not establish packaged Tauri or other-OS interaction. The ordinary UI suite remains subject to its existing disabled CI policy.

Call evidence: [asset panel](../../components/editor/panels/assets/views/assets.tsx), [paste import](../../hooks/use-paste-media.ts), [MediaManager](../../core/managers/media-manager.ts).
[Admission tests](__tests__/media-admission.test.ts) cover default admission, rejection, and plugin-lifecycle invalidation.
[Repair tests](__tests__/media-repair.test.ts) cover deduplication, cross-batch notifications, error retry, and project switch.
[Source tests](__tests__/input-source.test.ts), [background tests](__tests__/background-processing.test.ts) cover Web restrictions, cancellation, and identity guards.
This review checked source/test entry points only and did not run build/tests; native permissions, real media, and private Provider behavior have no execution evidence here.
