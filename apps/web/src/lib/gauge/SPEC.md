---
id: web-gauge-runtime
type: submodule-design
status: draft
title: Telemetry Gauges and Time-Driven Updates
parent: web-app
depends-on: [package-media-telemetry, web-renderer]
---

# Telemetry Gauges and Time-Driven Updates

## Responsibilities and Boundaries

This module owns the gauge catalog, channel-loading wiring, input sampling, part driving, and declarative sprite drawing.
It follows the [application boundaries](../../../SPEC.md) and [architecture](../../../../../ARCHITECTURE.md), without owning telemetry parsing, attitude fusion, or deterministic timeline evaluation.
The media-telemetry package owns [GaugeChannel](../../../../../packages/media-telemetry/src/channels.ts) data shapes, baseline derivation, and sampleChannel.
The [catalog](gauge-catalog.ts) defines dimensions, input slots, default bindings, drivers, and sprites; it currently contains four scalar gauges and two motion gauges.
[Sticker adaptation](../stickers/providers/gauges.ts) exposes only catalog metadata; the [data tab](../../components/editor/panels/properties/gauge-data-tab.tsx) commits bindings and unit systems through timeline.editElement.

## Channels, Time, and Missing Samples

[data-service.ts](data-service.ts) reads meta/GPS/quaternions in parallel, caching source-A snapshots by assetId and coalescing concurrent loads.
Without GPS or quaternions it returns an empty set; empty results and read failures are negatively cached for 2 seconds to avoid repeated per-frame reading.
Read exceptions can still reject the Promise; rendering callers catch and degrade, so “missing data is empty” does not mean all loads are nonthrowing.
[capability.ts](capability.ts) defines optional media.telemetry.channels/v1; explicitly supplied supplemental channels override baseline channels with the same ID, while provider exceptions preserve the baseline.
Supplemental calls run only after baseline telemetry exists; current ensureGaugeChannels and property-tab calls do not pass a provider, so interface existence does not mean production wiring is automatic.
[anchor-resolution.ts](anchor-resolution.ts) searches only nonhidden videos; coverage uses left-closed/right-open intervals, with later starts prioritized on overlap.
[Scene resource wiring](../../services/renderer/scene-frame-host.ts) seeks the explicit scalar source or falls back to video covering the gauge start. The property tab does not fall back when an explicit source is missing.
Source A maps absolute timeline ticks to source seconds through anchor startTime, trimStart, and retime, using 120000 ticks/second.
[GaugeNode sampling](../../services/renderer/nodes/gauge-node.ts) does not subtract the gauge's own start again from source-A time.
[channels-movement.ts](channels-movement.ts) builds four view-* source-B closures from movement/animation/params without accessing the telemetry cache.
Source B does not pass through media trim/retime; sampleGaugeInputs actually receives gauge localTicks, so the parameter name timelineTicks alone does not establish absolute time.
Channel times are seconds and raw telemetry timestamp_us is microseconds; source-video GPS preserves the first-point offset, while unix/unmarked data uses the first point as origin.
Package-level sampling linearly interpolates nonuniform scalars and holds previous discrete values; uniform sampling rounds the index; missing arrays or NaN gaps do not manufacture values.
Before the first source-video point, scalars are NaN and discrete values 0; after the last point the last value holds, and other data holds its first value before the first point.

## Drivers and Rendering Resources

[driver-engine.ts](driver-engine.ts) implements text/rotate/visible/fill, unit conversions, and imperial/metric targets, with dates fixed to UTC format.
On missing samples text is `--` and visible false; rotate/fill retain old values only when previous is provided; range mapping clamps to bounds.
Multiple drivers on one part merge fields in catalog order; [catalog validation](gauge-catalog.ts) rejects missing parts/slots, unknown conversions, and unsupported vertical fill.
[sprite-model.ts](sprite-model.ts) contains serializable layers, parts, and anchor data; [sprite-renderer.ts](sprite-renderer.ts) consumes Canvas 2D context without parsing SVG at runtime.
SVG is for panel thumbnails, not per-frame drawing input; the sprite renderer owns neither GPU textures nor compositor lifecycle.
[gauge-font.ts](gauge-font.ts) idempotently registers Geist Mono in the current main-thread/Worker font set and uses fallback on failure, without promising cross-environment pixel identity.
The [bitmap cache](../../services/renderer/nodes/gauge-node.ts) retains canvases by instance and gaugeId, reusing unchanged state keys; font completion updates epoch and clears caches.
[HostSceneResources](../../services/renderer/scene-frame-host.ts) stores previous states per occurrence; removal/dispose releases namespace canvases and zeroes their dimensions.
The [preview](../../components/editor/panels/preview/index.tsx) registers/removes snapshot invalidators so asynchronous loading can redraw even while paused. Exact frame preparation waits for scalar channels before sampling them.

## Motion and Retired Globe

[motion-attitude.ts](motion-attitude.ts) normalizes viewing angles, zoom, and appearance, and provides FRD relative-correction conversion; availability flags do not prove successful sampling.
[Motion rendering wiring](../../services/renderer/motion-gauge.ts) consumes the registered source-pose sampler. Rust metadata identifies the active bound video occurrence within the same scene. The host uses its decoded source PTS or the Rust-evaluated source time and passes a data-only descriptor to the compositor for procedural rendering.
Both gauges share the resolved source and sample independently of GPS. Relative stabilization also requires the bound clip to have stabilization enabled and a valid correction in its source basis. Preview reports the presented frame's gauge status. Exact export rejects an unsupported source basis or missing required correction.
When the Tauri native export driver encounters a motion gauge that needs host pose sampling, it uses the existing Public Web/WASM export fallback.
[globe-availability.ts](globe-availability.ts) retains explicit-source, time-range, and panorama/ERP checks; the [renderer equivalent](../../services/renderer/globe-availability.ts) is separately implemented, not completely unified.
The old panorama-globe is absent from the catalog; replaceLegacyGlobe only performs explicit replacement, preserving time and 2D composition parameters rather than silently migrating.
[retired-gauge.ts](retired-gauge.ts) provides a recursive guard rejecting visible old globe gauges; function existence does not mean every export entry calls it.

## Inspection and Verification Scope

Data/cache evidence: [data-service.test.ts](__tests__/data-service.test.ts), [cache-lifecycle.test.ts](__tests__/cache-lifecycle.test.ts).
Time/input evidence: [channels-movement.test.ts](__tests__/channels-movement.test.ts), [gauge-node.test.ts](../../services/renderer/nodes/__tests__/gauge-node.test.ts).
Driver/catalog evidence: [driver-engine.test.ts](__tests__/driver-engine.test.ts), [gauge-catalog.test.ts](__tests__/gauge-catalog.test.ts), [widget-snapshot.test.ts](__tests__/widget-snapshot.test.ts).
Attitude/compatibility evidence: [motion-attitude.test.ts](__tests__/motion-attitude.test.ts), [globe-availability.test.ts](__tests__/globe-availability.test.ts).
Drawing/font evidence: [sprite-renderer.test.ts](__tests__/sprite-renderer.test.ts), [gauge-font.test.ts](__tests__/gauge-font.test.ts); the former records drawing commands, not real pixel output.
The [gauge UI scenario](../../../../../tests/ui_automation/windows-specs/gauges-preview.test.ts) runs on Web and Windows Tauri in the existing default GitLab suites. It imports generated GPMF and plain MP4 fixtures, activates timeline gauges, and checks real preview pixels. The Web suite also inspects decoded export frames.
