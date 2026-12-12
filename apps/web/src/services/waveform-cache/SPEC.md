---
id: web-waveform-cache
type: submodule-design
status: draft
title: Audio Waveform Sampling and Caching
parent: web-app
depends-on: [web-media-ingest]
---

# Audio Waveform Sampling and Caching

## Ownership and Entry Points

`service.ts` exports WaveformCache and the application singleton waveformCache, owning in-memory reuse of source-level summary Promises.
It handles browser media reading, decoding lifecycles, and cache eviction on failure, not playback, mixing, project persistence, or drawing.
getSourceSummary takes sourceKey and one of three inputs: AudioBuffer, public MediaSource, or audioUrl.
sourceKey is the caller's identity contract, not computed automatically by the service from content, modification time, or URL.
`lib/media/waveform-summary.ts::buildWaveformSourceKey` specifies media:id/library:id to avoid mixing IDs from different sources.
Application paths in this document are relative to `apps/web/src/`; public source types belong to @rimecut/api.

## Asynchronous Reading and Summary Contract

The Map stores Promise<SourceWaveformSummary>; in-progress and completed requests with the same key return the same Promise.
Changing input under the same key does not automatically rebuild it; callers must first clearSource or choose a new key. This cache is not a content-version detector.
The AudioBuffer branch builds the summary directly without creating an AudioContext or taking ownership of destroying the external buffer.
The MediaSource branch gets data through mediaInputSourceAdapter.readBlob; host source resolution belongs to the adapter.
The audioUrl branch fetches directly; unsuccessful HTTP status throws an error containing the status code, without automatic retry or an empty-summary fallback.
After reading the complete ArrayBuffer, it creates an AudioContext and calls decodeAudioData with an arrayBuffer.slice(0) copy.
The summary synchronously scans decoded data on the main thread; this service has no Worker, streaming decoding, or background incremental peak task.
Summary fields are sourceKey, sampleRate, totalSamples, bucketSize, and Float32Array amplitudes.
The default is 128 samples per bucket, taking the maximum absolute value across channels; this is neither RMS nor final playback loudness after gain.
The last bucket can have fewer than 128 samples; at least one bucket is retained, with zero peak for an empty buffer.
sampleRate is in Hz; totalSamples/bucketSize are counts of per-channel sample indices, not bytes, milliseconds, or project ticks.

## Time Mapping and Callers

`components/editor/panels/timeline/audio-waveform.tsx` obtains summaries, samples the visible range, and draws a canvas.
Clip pixels/pixelsPerSecond yield clip seconds; sourceStartSec and retime mapping yield source seconds, multiplied by sampleRate to obtain sample ranges.
buildWaveformSampleBuckets uses floor/ceil and source-length clamping; retime connects through TICKS_PER_SECOND.
sampleSourceWaveformSummary takes the peak across covered summary buckets; edge buckets can include samples outside the range, so sample-level precision is not promised.
computeRmsBuckets is a separate helper; its 20-millisecond window semantics do not apply to the current cached summary.
The component owns redraws for trim, zoom, scroll, retime, and gain; display parameters do not cause duplication of source summaries.

## Errors, Cancellation, and Release

Build errors propagate as Promise rejections and delete sourceKey, allowing the next call to retry.
The component catch clears the canvas and silently omits the waveform; this does not mean the service converts corrupt input into success.
The created AudioContext calls close in the decode/summary-build finally, but with void, without waiting for closure.
The cache retains only summary Promises, with no separate decoded AudioBuffer/AudioContext fields; external results are not forcibly reclaimed.
clearSource/clearAll only remove Map references; there is no AbortSignal and they do not cancel fetch, decode, or returned Promises.
Component cleanup's isCancelled only prevents drawing from old requests, without aborting shared builds, so one view does not affect another.
Old failure callbacks delete by key: rebuilding immediately with the same key after clear can let an old rejection evict the new Promise; there is no generation guard.
There is no LRU, capacity budget, disk persistence, or timed expiration; the calling layer owns project-level cleanup.
`core/managers/media-manager.ts` clears source caches when assets are removed; project media cleanup/replacement calls clearAll.
Source adapters own reading handles; this service does not revoke caller URLs or promise independent decoding outside browsers.

## Inspection and Verification Boundaries

The complete cache entry point, summary/sampling implementation, AudioWaveform completion/failure/cleanup branches, and media-manager cleanup calls have been checked.
`lib/media/__tests__/waveform-retime.test.ts` covers mapping trimmed speed ramps to absolute source-sample buckets.
It does not cover Promise deduplication, fetch failure, AudioContext close, or overlapping clears; no dedicated tests were found in this directory.
Future real-media verification should observe corrupt-input retries, summary sharing across occurrences, project switches, and absence of old drawing after unmount.
This was documentation inspection only; no tests/builds or browser decoding were run. Adapter existence does not establish availability on every host.
