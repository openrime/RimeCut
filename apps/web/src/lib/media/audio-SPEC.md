---
id: web-audio-mixing
type: submodule-design
status: draft
title: Audio Decoding, Mixing and Time-Mapping Adaptation
parent: web-media-ingest
depends-on: [rust-time, web-plugin-host]
---

# Audio Decoding, Mixing and Time-Mapping Adaptation
## Ownership and Scope
This is a file boundary centered on [audio.ts](audio.ts), so the spec sits alongside the file and does not imply an audio source directory exists.
It covers [audio-mastering.ts](audio-mastering.ts), [audio-stretch.ts](../retime/audio-stretch.ts) and [windowed-audio-mixer.ts](windowed-audio-mixer.ts).
This layer owns browser PCM preparation, Web Audio wiring, mixing and audio plugin adaptation; it does not own project editing or export time planning.
Source reading follows the [media admission spec](SPEC.md); retime mathematics belongs to the [time crate](../../../../../rust/crates/time/SPEC.md).
Domain algorithms such as spatial audio belong to `audio.source` providers; the public path does not recognize specific plugin formats.
## Inputs, Time and Channels

Project startTime/duration/trim use 120000 ticks per second; PCM indices are sample frames and sampleRate is in Hz.
Time fields in `CollectedAudioElement`, ordinary asset `AudioClipSource` and windowed elements are converted to seconds.
`createTimelineAudioBuffer.duration` still uses ticks; the default export sample rate `EXPORT_SAMPLE_RATE` is 44100 Hz.
`renderRetimedBuffer` trimStart/clipDuration/clipStart/sourceBufferStart are all seconds; do not confuse the source origin with the clip origin.
Curve points remain anchored to absolute source ticks; queries in seconds pass `timeScale: TICKS_PER_SECOND`, and the mapping returns a source offset to which trimStart is added.
Current `fetchLibraryAudioClip` directly retains project ticks, inconsistent with the seconds convention for ordinary asset clips; this is a current limitation, not a unified contract.
Collection order is overlay → main → audio; template recursion adds only parent start and is not complete inheritance of parent trim/retime/mute.
Ordinary decoding uses the primary audio track and at most the first two channels; mono mixing duplicates to left and right. Multichannel downmixing or loudness normalization is not promised.
Missing media and disabled/separated tracks are not collected; mute is handled at candidate, clip or mixer level, so collectors must not be treated as equivalent APIs.
## Decoding, Retime and Mixing

`collectAudioElements` can fully decode asset/library audio; assets use Mediabunny, while library audio uses fetch/decodeAudioData.
Asset PCM is concatenated and resampled with OfflineAudioContext; this path holds the entire source and output and is not constant-memory streaming.
`audio.source` uses the first non-empty replacement from the dispatcher; if `renderPrepared` fails after a replacement is claimed, it does not decode the default source afterward.
Full replacement requests prepared ranges in 10-second intervals but still allocates one complete AudioBuffer; the replacement owns retime and it is not applied again.
Constant-speed/curve source-time queries reuse the retime adapter; ordinary sampling is linearly interpolated, and animated volume computes gain in clip-local seconds.
Pitch-preserving constant speed resamples first and then uses SoundTouch; curves approximate with locally constant-speed segments, including 20ms overlap and 200ms warmup.
Curve segmentation is first capped at 250ms, then subdivided by a 2ms source-position midpoint error or minimum-block limit; this is not a lossless, exact pitch-preservation guarantee.
The [mastering chain](audio-mastering.ts) uses a -1dB threshold, 20:1 compressor and 0.98 output gain.
Offline peaks at or below 0.98 are returned unchanged; otherwise offline rendering clamps to ±0.98. Per-window processing does not guarantee continuous compressor state across windows.
## Windowed Export and Resources

`WindowedAudioMixer.windows()` defaults to 10 seconds, adds 1 second on either side of the source range, and organizes pitch-preserving cache in 30-second segments.
Each element retains only its latest decoded range and pitch-preserved segment; memory still grows with active element count, sample rate and source span, so this is not an absolute fixed upper bound.
The windowed collector currently does not support library audio; `create()` returns null when there are no non-silent elements, which does not mean every legacy collector has identical behavior.
`renderSamples(startSample,sampleCount)` accepts non-negative safe integers and emits exactly the requested number of frames without recalculating the Rust schedule.
Zero `sampleCount` is not rejected, but browser createBuffer may not accept zero length, so success for every non-negative request is not guaranteed.
[export-audio.ts](../headless/export-audio.ts) holds the context/mixer on the page and generates stereo silence on request when there is no mixer.
[worker-export-audio.ts](../headless/worker-export-audio.ts) manages open/render/close by jobId and returns errors or planar PCM by request ID.
The page copies planar Float32Array only at the explicit IPC boundary and transfers the buffer; encoding and time planning remain in Worker/Rust.
The bridge has no independent timeout or guarantee to drain pending work after Worker loss; host dispose uses allSettled for registered sources.
Decoded Input is disposed in finally; mixer.dispose clears only the PCM cache and does not close the caller's context or release plugin resources.
The page export source's dispose combines close promises; a mixer-creation failure also closes the context.
`decodeAudioToFloat32` and the full-mix helper with a self-created context do not close it themselves and must not be described as automatically fully released.
## Playback Callers and Error Limits

[AudioManager](../../core/managers/audio-manager.ts) owns playback subscriptions, seek, 500ms scheduling and 2-second lookahead.
Curves, pitch preservation, animated gain or plugins use 10-second prepared segments, cached up to 8 entries; sessionId prevents old playback results from continuing to schedule.
stop stops nodes, disconnects and requests iterator.return; dispose unsubscribes, releases sinks, dispatches audio.dispose, then asynchronously closes the context.
These cleanup paths do not uniformly await draining; playback preparation failure is recorded and silences that playback segment, while not all other asynchronous errors are swallowed.
Full-decode/library-fetch failures return null; windowed decode failure or no track leaves silence, while plugin failure silences only the current interval.
Web Audio/SoundTouch/WASM evaluation errors may still propagate; export cannot be promised to succeed by silencing every error.
## Live Master Output Meter

AudioManager exposes a demand-owned stereo sample-peak observer tapped after the mastering output gain, not source waveforms or per-track estimates. The existing audible route is unchanged; the observer's AudioWorklet output is silent and connects to the same context destination only to keep processing active. No second playback context is created. Explicit stereo speaker interpretation duplicates mono input into L/R.

The worklet scans every render quantum and accumulates independent channel maxima across 16 quanta before reporting; the consumer accumulates reports until the next canvas frame. This is sample peak, not True Peak or LUFS. Its peak scan is minimally adapted from the MIT-licensed web-audio-peak-meter; provenance and license stay with the worklet source. The DOM UI and automatic audible routing from that library are not used.

The shared Web/Tauri timeline places an 88px fixed meter outside the track coordinate/scroll region. Canvas drawing runs on the UI thread without per-frame React updates. Display spans -60 to 0 dBFS, green below -12, yellow below -3 and red above; peak hold lasts one second then falls 20 dB/second. Low-height layouts reduce scale labels.

Pause, stop, seek and project replacement reset readings and peak holds. Hidden documents cancel drawing and release the observer; visibility restoration reacquires it with fresh readings. The last consumer removes only the observation connections and closes its message port, never the shared context. Epoch and initialization generations reject stale reports and late async initialization. Worklet loading/processing failure marks metering unavailable and leaves playback connected; the panel shows dashes rather than invented readings. AudioWorklet availability and real Web/Tauri device behavior require executable-surface evidence, not unit tests alone.

## Reading Evidence

[Windowed tests](__tests__/windowed-audio-mixer.test.ts) cover continuing after a plugin's first-window failure, tail-window length and exact sample interval.
[Stretch tests](../retime/__tests__/audio-stretch.test.ts) cover trim transients, pitch preservation and window source offsets.
This review inspected implementation, callers and test source only; tests/builds were not run, and this does not prove real-device playback, long-form export or cross-platform consistency.
