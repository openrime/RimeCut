---
id: web-interaction-state
type: submodule-design
status: draft
title: Shared Components, Interaction State, and Command Entry Points
parent: web-app
depends-on: [web-editor-core, web-i18n]
---

# Shared Components, Interaction State, and Command Entry Points

## Ownership and Dependency Direction

This module covers shared editor UI and base controls, along with associated hooks, UI stores, actions, shortcuts, selection, and preview interaction geometry.
[ui](ui/) provides primitives such as buttons, dialogs, sheets, font/color pickers, angle wheels, and number fields; [editor](editor/) composes asset, timeline, preview, property, and agent panels, status bar readouts, and dialogs, with mobile layouts reusing the same editing core and exposing the shared language switcher. Panel chrome, context menus, form controls, tooltips, status/error banners, and accessible labels resolve localized copy through `useT`/`getT` across all nine supported locales (`en`, `zh-CN`, `zh-TW`, `ja`, `es`, `de`, `fr`, `it`, `nl`), while built-in catalog data names (effect, transition, easing and text-animation preset names, shortcut action descriptions, and capability diagnostic prose) remain data-driven strings.
The route consumer is the [editor page](../app/editor/[project_id]/page.tsx); routing handles layout wiring and does not establish a second business model. Entering the editor does not show a first-run welcome walkthrough.
Components read `EditorCore` through [useEditor](../hooks/use-editor.ts); business modifications go through existing managers/services and Headless contracts.
Authoritative project, scene, media, timeline, and history state does not belong in component-local state or duplicated across multiple view Zustand stores.
Local state may hold dialog visibility, input drafts, drag-in-progress, and viewport state; these are not committed project documents.
Timeline gesture details belong to the [timeline spec](../lib/timeline/SPEC.md), and rendering resources to the [renderer spec](../services/renderer/SPEC.md).
AI sessions and generation tasks belong separately to the [AI spec](../lib/ai/SPEC.md) and [GenAI spec](../lib/genai/SPEC.md); panels are consumers.

## Timeline Thumbnail Loading

The timeline filmstrip draws rotating rings inside visible cells which have not received decoded atlas pixels. Arrival replaces each ring immediately; offscreen cells and finished sampling do not continue the animation. The existing viewport-sized canvas owns both pixels and rings without one DOM node per timeline cell. Reduced-motion preference uses a static indicator.

## Global Operations and Desktop Composition

`ThemeToggle` is shared by the landing header, mobile menu and editor in Web and Tauri. It toggles the resolved `next-themes` appearance so a system-dark preference switches to light on the first click. The root theme class selects the sun/Light action in dark mode and moon/Dark action in light mode; both icons and accessible labels have identical server/client markup to avoid hydration mismatches. Icons are decorative, and existing size overrides and the mobile `onToggle` callback remain supported.

Desktop updates check once at startup and manually from About, comparing distributor version, build time and supported platform. The status-bar chip opens the shared About UI. On Windows x86_64, Download update stages the ordinary NSIS installer and verifies its declared size and SHA-256; a separate Save, exit and install action flushes the current project before handing off to an acknowledged helper that waits for application exit, verifies the checksum again, then launches the installer in passive update mode and relaunches RimeCut. Failed downloads and handoffs remain retryable. macOS retains manual installation from the distributor-owned Releases page. Older metadata without installer checksums and distributors without a configured download base (HTTPS by default, or explicit build-owned `allowHttp` without HTTPS downgrade) retain manual installation. Build-owned configuration determines release and download URLs; renderer requests never supply URLs or local executable paths. Public GitHub and downstream channels remain independent; lower base versions and stale same-base builds are ignored. No updater plugin, signing key or in-place OTA archive is required.


All panorama canvas dragging (including Shift) consumes shared Rust/WASM anchored-angle intent solving with fixed roll. It captures this segment's starting pose/UV/camera/clip transform, then computes each target from the anchor and total displacement; 5°/15° yaw gain is fixed at the start and does not compensate across axes for grab residual. When nochange returns to the anchor, the existing preview is restored; explicit re-anchoring occurs only on out-of-output reentry or an AVM no-intersection case. It does not capture tilt pole limits or overwrite roll afterward; the complete pose flows through existing preview/atomic commit. The parameter panel retains single-axis semantics; mouse/single-finger share one path, and Shift is not a roll mode. See output camera contract 4.1 for input direction mapping, sampling consistency, and round-trip restoration.

The desktop editor page places `EditorHeader` in the fixed header of the tools/assets column, while AgentPanel remains a separate adjustable column; global operations are not moved into AssetsPanel. Shared layout is also used by Tauri, while mobile layout retains its own composition entry.
`EditorHeader` owns the project menu, project name, export, and theme entry points. The project menu uses Menu02Icon and a localized accessible name; export uses an icon-button consistent with adjacent controls, theme primary highlighting, and a localized name.
The project menu's Open Source acknowledgement dialog includes OpenCut with its upstream repository and MIT license, reflecting that the current RimeCut Web UI is forked from OpenCut.
It also credits `@mediabunny/prores` and TurboRes by Vanilagy under MPL-2.0; browser ProRes decoding uses TurboRes WASM.
The same dialog and README credit Chonky2 as the shared media file manager, with its upstream repository and MIT license.
The title input submits on blur only while editing. Once committed, a read-only focus/blur cycle does not replay the rename or append history, preserving the previous title as the next undo result.
The header export targets Main Scene. `ScenesView` gives each non-main scene a named export button outside selection mode; it opens the shared export dialog with that scene's explicit ID and does not activate or edit the scene. The dialog names a scene export and shares settings, progress, cancellation and errors with project export. Empty Main Scene and empty/missing explicit scenes keep the dialog open with localized errors. An active export blocks a second export.
`ScenesView` renders the non-main scene insertion button with Lucide `ListPlus` at the existing action-icon size and the localized `scenes.add_to_main_track` tooltip. It is visible only outside selection mode while Main Scene is active; clicking it invokes the existing scene-as-clip insertion into the main track.
These describe current components and page wiring, not a promise that every menu item in historical designs will never change; export dialog/disabled/task lifecycle still belongs to existing components and `web-export`, and rearranging layout does not create another export implementation. Historical layout designs/steps remain archived; pixel geometry needs real UI verification and cannot be proved by source class names.

## Subscriptions, Initialization, and Exit

[useEditor](../hooks/use-editor.ts) without a selector only obtains the singleton; with a selector it subscribes to managers through `useSyncExternalStore`.
Selector snapshots shallow-compare arrays; unmount releases subscriptions, and React rerendering is not a core commit.
[EditorProvider](providers/editor-provider.tsx) receives `projectId`, overlaps GPU initialization with empty-project preflight and registry initialization, loads the project, prepares media descriptors with bounded concurrency and path-deduplicated Worker locators, acquires a runtime lease and session, and schedules post-session cover refresh (`refreshProjectCoverIfNeeded`) alongside optional background plugin and font-atlas tasks. While `isLoading` is true it retains the `Loading project...` heading and renders a live `aria-live="polite"` status detail (`data-testid="project-loading-status"`) subscribed to [loading-progress](../lib/project/loading-progress.ts) that reports the active stage, plugin, or basename-only media asset without exposing directory paths.
Editing commands and shortcuts attach only after successful session binding and scene repair; loading, exit, and error states have separate displays.
During loading a cancellation flag prevents stale results from publishing; a missing project triggers an attempt to create a project and replace the route, while other failures display their cause.
On unmount it cancels GPU subscriptions, unbinds Headless, releases the session first, then releases the lease in finally; cleanup failures are diagnosed.
The page-exit prompt reads save manager dirty state and calls project-exit preparation; this does not promise every browser close completes saving.

## UI Stores and Command Entry Points

[editor-store](../stores/editor-store.ts) manages initialization flags and presets; [timeline-store](../stores/timeline-store.ts) manages snapping, ripple-edit toggle, and expanded state.
The shared project settings panel includes the 3:4 portrait canvas preset (1080×1440) alongside the existing canvas presets. In the Codecs tab (`CodecSettings`), attempting to switch `decode` against the ProRes project codec policy (`resolveProjectDecodeSelection`: `Native` on non-Apple platforms or `WebCodecs` on Apple platforms while project assets include `videoCodec === "prores"`) shows a deduplicated bottom-right localized warning toast (`PRORES_DECODE_OVERRIDE_TOAST_ID`) explaining the restriction, preserves saved profile codec preferences, skips redundant `selectCodecBackend` session lock updates when the enforced decode backend is already active and error-free, and continues allowing independent `encode` backend selection.
[preview-store](../stores/preview-store.ts) persists guides, grid, bookmark overlays, and scope visibility, and migrates old display settings; [assets-panel-store](../stores/assets-panel-store.tsx) persists media view and sort preferences and normalizes legacy `list` view selections to `tree`.
Persistence scope is determined by each store's partialize/migration; display preferences are not project schema or an entry for persisting resource handles.
[actions/types](../lib/actions/types.ts) defines command parameters and trigger source; [registry](../lib/actions/registry.ts) provides bind/unbind/invoke.
A single action may bind multiple handlers; invoke dispatches to all current handlers. The registry owns neither undo history nor success acknowledgments.
[useActionHandler](../hooks/actions/use-action-handler.ts) connects the latest handler through a stable callback, binds according to active state, and unbinds on unmount.
[useEditorActions](../hooks/actions/use-editor-actions.ts) sends playback/edit/selection intent to managers rather than rebuilding deterministic editing algorithms directly.
The [shortcut listener](../hooks/use-keybindings.ts) reads mappings from [keybindings-store](../stores/keybindings-store.ts) and marks keypress source.
No dispatch occurs during dialogs, project loading, or recording; text input behavior is preserved, and Escape can first release input focus. Embedded widgets declare `data-editor-keyboard-scope="local"` when they own editing, navigation and clipboard shortcuts. The capture listener yields to this scope and open menu roles before blurring inputs or dispatching editor actions. The shared media file manager uses this contract so Escape cancels its native rename and its folder/clipboard shortcuts do not affect the timeline.
Keyboard listeners are cleaned up with effects; shortcut changes should use the existing migration entry rather than creating parallel mappings.

## Selection and Preview Data Boundaries

The Masks properties tab treats an element's ordered masks[] as one mask group. It shows each member as a selectable numbered/type tab, edits only the selected member's parameters, and appends new built-in or generated pixel masks without replacing prior members. The active tab identity is transient UI state keyed by project, track, and element; the preview handle hook consumes that same identity so the selected mask supplies the visible/editable geometry handles. Selecting a tab clears point selection belonging to a different mask; point selection on a freeform mask takes precedence until the user changes tabs. Element masks and edits remain owned by the timeline manager. The plus control scrolls to the shape picker. For a freeform mask, the properties tab selects a stable point ID and exposes keyframeable anchor and Bézier handle components; the shared point overlay and property fields use the same mask/point/component path. Primitive mask handles remain defined by their animated numeric parameters, so rectangle and ellipse corners interpolate from width, height, center, scale and rotation. Source inspection and unit tests do not establish real Web/Tauri interaction or visual correctness.

[selection](../lib/selection/index.ts) exports SelectableSurface/SelectableItem/useSelection/useSelectionScope for consumers such as asset lists.
Generic list selection maintains IDs, ranges, and marquee selection; editor elements, keyframes, and mask points use [editor-selection](../lib/selection/editor-selection.ts) with the selection manager.
[scope](../lib/selection/scope.ts) clears the old scope when switching active scope; unregister clears only if still current, avoiding clearing a successor view.
[usePreviewInteraction](../hooks/use-preview-interaction.ts) injects scene reads, selection, playback, and timeline preview/commit/discard interfaces into the controller.
Drag preview is not commit; cancellation should discard preview, async commit failures are diagnosed, and unmount destroys the controller and removes interaction resources.
When Headless preview encounters a WASM compositor trap, playback pauses and the original diagnostic is retained rather than treating the invalidated instance as a temporary missing frame; see [renderer](../services/renderer/SPEC.md) for Worker shutdown/recovery boundaries.
[preview-viewport](editor/panels/preview/preview-viewport.tsx) provides zoom, pan, and coordinate conversion shared by pointer controls and handles.
[PanoramaSphereProvider](editor/panels/preview/panorama-sphere-context.tsx) shares Panorama Sphere clip eligibility, open state, and camera controls across the editor layout through [EditorProvider](providers/editor-provider.tsx). [TimelineToolbar](editor/panels/timeline/timeline-toolbar.tsx) renders the Panorama Sphere toggle icon button at its rightmost end only while [resolvePanoramaSphereSelection](editor/panels/preview/panorama-sphere-selection.ts) identifies a single selected video clip with recognized fisheye or verified equirectangular MP4 projection metadata, omitting the button whenever the selection is ineligible; toggling it opens or closes the fixed [PanoramaSpherePanel](editor/panels/timeline/panorama-sphere-panel.tsx) docked immediately to the right of [AudioMeterPanel](editor/panels/timeline/audio-meter-panel.tsx) inside [Timeline](editor/panels/timeline/index.tsx), where its square sphere stage follows main-window and timeline container resizing without manual move or resize buttons. [PreviewPanel](editor/panels/preview/index.tsx) binds `surfaceSession` subscriptions, offscreen Worker surface attachment, and `ScopeService` / `subscribePanoramaSphereFrames` wiring only while `surfaceSession === editor.getHeadlessSession()` (catching synchronous `session-disposed` races if parent teardown disposes the session before child effects clean up), subscribes to asynchronous Worker `panorama-sphere-frame` broadcasts for offscreen Worker sessions, and avoids awaiting non-native WASM sphere bitmap readback inside the preview render lease, while retaining serial sphere completion when `nativeGpu` is active so native decoder slots remain protected. [PanoramaHandles](editor/panels/preview/panorama-handles.tsx) and [TrackingHandles](editor/panels/preview/tracking-handles.tsx) read static panorama fallbacks with `allowOutOfDomainSphere: true` (and clamp evaluated tracking projection parameters via `clampPanoramaProjection`), and [MovementSettings](editor/panels/timeline/movement-settings.tsx) clamps spherical `(H, e)` endpoint queries through `clampSphereCamera` before `sphereCameraMetrics` so out-of-domain animated frames cannot throw during React render.
[preview-coords](../lib/preview/preview-coords.ts) distinguishes screen client, canvas, overlay, and center-relative coordinates.
Hit thresholds convert screen pixels to logical units by dividing by viewport scale; CSS display dimensions and project canvas dimensions must not be mixed.
These functions serve UI hit testing/display and do not replace Rust timeline evaluation or compositor geometry contracts.

<a id="速度属性交互"></a>

## Speed Property Interaction

[SpeedTab](editor/panels/properties/tabs/speed-tab.tsx) reads live preview elements through `useElementPreview`; Slider and NumberField share `usePropertyDraft` preview/commit entry points. [speed-slider.ts](editor/panels/properties/tabs/speed-slider.ts) allocates 0.01x–1x to the first 70% of the track and 1x–5x to the remaining 30%; arrow keys step by 0.01x, Page keys by 0.1x, and Home/End select boundaries. `maintainPitch` is a clip-level toggle, not a keyframe channel; label and accessible name share `properties.speed.maintain_pitch`.

[useKeyframedRetimeProperty](editor/panels/properties/hooks/use-keyframed-retime-property.ts) edits whole-clip speed in constant mode; curve mode shows instantaneous speed at the playhead and inserts/updates a speed point there. KeyframeToggle is disabled outside the clip; the first point uses current source position/rate, while existing points send a deletion intent; the single-point retention rule belongs to [animation adaptation](../lib/animation/SPEC.md#retime-与-fps-适配). Gesture freezes original element, source anchor, and stable point ID; curve preview seeks the same source event under the new mapping and selects that ID.

The hook registers a cancellation handler and unregisters it on cleanup; cancellation within the same adapter/scene discards preview and restores the original playhead and keyframe selection. Preview-call failure enters cancellation; commit failure restores playhead/selection and records an error only while interaction still belongs to this operation, so identical cleanup for all failures is not promised. Final edits go through `commitPreview`/`editAnimationIntents`; there is no separate UI history stack. These are source wiring facts, not verification of real UI, one edit/one history entry, undo/redo, or cross-host consistency.

<a id="字体选择"></a>

## Font Selection

Text `fontFamily: string` defaults to `Arial` and cannot be keyframed; projects store only the family name, adding no font ID, provider, version, URL, or license fields. `ElementParamsTab` uses the `font` branch of [PropertyParamField](editor/panels/properties/components/property-param-field.tsx) and the [Mask panel](editor/panels/properties/tabs/masks-tab.tsx) shares [FontPicker](ui/font-picker.tsx); the callback previews then commits the family name. Text's nonanimated parameter connects through `useKeyframedParamProperty` to `previewElements`/`commitPreview`; one selection/one Session history entry is the goal, but source wiring does not prove runtime commit count, undo/redo, or save/reopen acceptance.

[useFontAtlas](../hooks/use-font-atlas.ts) combines system fonts, atlas, and featured `Inter`/`Noto Sans`/`Roboto`, deduplicating/sorting by family and supporting search; on atlas errors it shows Retry while still displaying system/featured choices, and shows the name when there is no sprite. During loading it currently hides the list, so selection while the request is pending is not guaranteed. The trigger preserves the original name outside the catalog; load failure must not silently rewrite the user's family. For non-system items, it awaits `loadFullFont` before callback and closing the popover, and after caught failure still passes the original name; stylesheet loading and FontFaceSet readiness each have a 3-second deadline. Failed or timed-out loads still commit the requested family, without marking it fully loaded; failed stylesheet nodes and listeners are removed. Selection is not immediate, but unavailable remote resources cannot keep the picker pending indefinitely.

Font bytes, host fallback, and limits on canonical family not implying identical bytes belong to [renderer](../services/renderer/SPEC.md#字体参数与宿主字节). This scope adds no font-resource schema, CDN, assets, or alternate rendering path. Acceptance items in the historical design (historical design archived separately) remain a historical plan; loading/wait timing differences and real Web/Tauri, history, failure, and persistence verification remain open rather than passing by documentation handoff.

## Evidence and Verification Scope

- [preview-coords.test](../lib/preview/__tests__/preview-coords.test.ts): coordinate conversion and viewport scaling local contract.
- [preview-pointer-interactions.test](editor/panels/preview/__tests__/preview-pointer-interactions.test.ts): pointer-controller interaction entry point.
- [preview-toolbar.test](editor/panels/preview/__tests__/preview-toolbar.test.tsx): Panorama Sphere timeline-toolbar toggle placement/auto-hide, docked panel beside AudioMeterPanel, responsive layout sizing, and clip-eligibility contract.
- [preview-surface-lifecycle.test](editor/panels/preview/preview-surface-lifecycle.test.ts): stale attach, cleanup, and fallback isolation; unrelated errors still propagate.
- [Selection manager tests](../core/managers/__tests__/timeline-manager-selection.test.ts): selection state coordinated by the manager after editing.
This review statically checked interfaces, implementation, route consumers, and existing test entry points only; no tests, builds, or Web/Tauri interaction acceptance were run. This spec remains draft.
