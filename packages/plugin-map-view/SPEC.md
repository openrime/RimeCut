---
id: package-plugin-map-view
type: module-design
status: draft
title: Map and Telemetry Overlay Feature
parent: rimecut-architecture
depends-on: [package-api, package-media-telemetry]
---

# Map and Telemetry Overlay Feature

## Responsibilities and Non-goals

- See `rimecut-architecture` for global plugin boundaries; this package owns the GPS media inspection view, not telemetry parsers.
- `src/index.tsx` exports the default module and `mapViewFeatureModule`, with module ID `map-view`.
- Contributions are limited to `media.probe`, `ui.assetBadges` and `ui.propertyTabs`; there is no capability provider or package-owned WASM.
- There is currently no timeline render/export map pass; the inspector map must not be described as implemented video overlay output.
- The map appears in the property rail on desktop when a video asset has `gps.hasGps`. The map body mounts only while its tab is active.

## Data and Time Contracts

- `src/detection.ts` probes only videos with a File, extracting through `media-telemetry` and calling metadata policy.
- Missing telemetry or valid GPS returns `undefined`; complete samples go to telemetry storage, while media carries only summaries and references.
- Storage failures warn without blocking import; a summary does not guarantee the track can later be read back.
- `src/track-projection.ts` filters nonfinite coordinates/times, sorts and deduplicates timestamps; empty or wholly corrupt input throws.
- `source-video` preserves video-relative offsets; other time bases subtract the first accepted sample time. Epoch time must not be treated as video time.
- Lost-fix samples retain time slots; map lines draw only fixed points, and position queries hold the preceding fix across lost-fix regions.
- Before the first fix, return an empty position and hide the marker, not a future or previous-playback position.
- DOP filtering changes only the displayed track; it must not affect playhead position sampling or the original time origin.
- `src/heading-track.ts` handles short-arc heading interpolation; insufficient GPS movement marks north offset as untrusted rather than claiming an absolute compass.

## UI Lifecycle and Failures

- `src/media-tab-section/index.tsx` lazily loads MapLibre; ordinary media without GPS does not load the map view. All inspector toolbar controls (stationary indicator, heading toggle, PDOP accuracy filter, basemap picker accessible name), offline `CanvasFallback` copy, and `MapLibreView` loading/error/heading-reference strings resolve nine-locale `plugin.map-view` translations (`src/i18n/*.json`) via `useMapViewT` with standalone English fallback when rendered outside `PluginHostProvider`, while basemap provider titles remain proper names.
- `src/media-tab-section/maplibre-view.tsx` loads tracks, subscribes to playback/orientation changes and manages maps and markers.
- Track failure displays an error state; map initialization/basemap failure may switch to CanvasFallback, without guaranteeing offline tiles.
- React effect cleanup removes markers, maps and event subscriptions; the module itself has no top-level dispose hook.
- `src/map-view-store.ts` persists only basemap, follow, heading and DOP preferences, not per-media map center/zoom.

## Dependencies and Verification Entry Points

- Depends on `@rimecut/api` inspector context, `media-telemetry` storage, React, Zustand and MapLibre.
- Host registration entry: `apps/web/src/lib/plugins/loader.ts`.
- `src/__tests__/detection.test.ts` covers GPS summaries and time-base propagation.
- `src/__tests__/track-projection.test.ts`, `use-current-position.test.ts` cover timing, lost fixes and position sampling.
- `src/__tests__/heading-track.test.ts`, `basemap-catalog.test.ts` cover heading and basemap configuration.
- `src/__tests__/media-inspector-tabs.test.tsx`, `media-tab-extensions.test.tsx` cover host UI seams.
- These tests are not execution verification of real map networks, mobile display or each WebView.
