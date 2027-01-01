---
id: web-export
type: submodule-design
status: draft
title: Browser Export Orchestration and Output
parent: web-app
depends-on: [web-headless-adapter, web-renderer]
---

# Browser Export Orchestration and Output

Worker export owns an isolated Public source-cache session for each job. The cache is injected into both `HostSceneResources` and frame evaluation, so exact frame requests cannot borrow or seek the live preview cache. Frame preparation begins the session's resource frame; `SceneExporter.afterFrame` retires unused source sessions only after composition, encoder ingestion and prepared-resource release. Cancellation/failure drains owner-scoped pending opens and reads through resource disposal before GPU namespaces disappear. Cleanup failures remain diagnostic without replacing the Rust controller's terminal result.

## Responsibilities and Non-Goals

This directory owns UI export options/results, encoder configuration and probing, save targets, and streaming file destinations.
Job orchestration is in `../headless/worker-exporter.ts`, and action execution in `../../services/renderer/scene-exporter.ts`.
Rust owns plans, revision/codec identity binding, the action state machine, and terminal state; JS does not rebuild time-scheduling algorithms.
Host differences are connected through aliases/shims; the public Web implementation does not call native commands directly.

## Data, Configuration, and Units

`index.ts` ExportOptions supports mp4/mp4-hevc, three quality levels, rational fps, audio, resolution, and saveTarget.
UI ExportResult success/cancelled/output is not the same as Headless ExportResult status/destination.
`defaults.ts` defaults to mp4, balanced, 1080p, with audio; the worker enables audio only when includeAudio === true.
Canvas dimensions are pixels and aligned to even numbers; `dimensions.ts` (`calculateExportDimensions`) delegates to Rust/WASM `resolveExportDimensionsJson` so `16:9` and narrower/portrait canvases retain height-fixed scaling while canvases wider than `16:9` anchor the standard `16:9` preset width (`resolutionHeight * 16 / 9`) divided by canvas aspect ratio (giving `2:1` panoramic canvases `3840×1920` at 4K and `7680×3840` at 8K), and `positionScale` is the ratio of export width to project width.
`encoder.ts` parses codec through WASM; `bitrate.ts` reads Rust bitrate policy through WASM, in bits/s.
Web selects AVC/HEVC level by dimensions/bitrate/fps and prefers hardware, without setting framerate in VideoEncoderConfig.
Offline sample times determine playback rate, avoiding browser treatment of nominal fps as a real-time hardware throughput threshold.
Rust frame actions carry timeline ticks and ptsUs/durationUs; mediabunny timestamp/duration are converted to seconds.
The header exports Main Scene even when the editor is viewing another scene. Non-main nodes in the Scenes panel expose an explicit export action, passing `ExportOptions.sceneId` through the same settings dialog and render/audio pipeline without changing the active scene. The target's ID and complete track span, including its audio tail, come from one captured Session snapshot. Empty or missing targets return structured errors before encoder/output acquisition; an empty Main Scene never silently exports another scene. Scene exports append the scene name to the output filename. Exporting does not rewrite project duration, active scene or revision. ProjectManager turns rejected preparation/IO operations into a visible failed result and clears its exporting state so dismissal and retry remain available.
audioWindow uses startSample/sampleCount/sampleRate, with PTS in microseconds; PCM rate mismatch fails explicitly.
progress is the completedMicroseconds/totalMicroseconds ratio, not encoder wall-clock time.
`rtf.ts` (`ExportRtfTracker`, `DEFAULT_EXPORT_RTF_WINDOW_MS = 5_000`, `formatExportRtf`) computes live export Real-Time Factor (`wall elapsed / exported output media duration`; `> 1` means slower than real-time playback) over a 5-second rolling wall-clock window with boundary interpolation directly from `ExportProgressUpdate.completedMicroseconds` and `totalMicroseconds`—which represent the final timeline output duration after clip trims and speed/retime edits. `RendererManager.exportProject` forwards `(completedMicroseconds, totalMicroseconds, status)` alongside `progress` to `ProjectManager.export`, which maintains `ExportState.rtf` (preserving the latest finite window value during duplicate polls, interleaved audio windows, and post-100% finalizing, and resetting on `clearExportState` or fallback restarts), and `ExportDialog` (`ExportProgressView` in `export-button.tsx`) renders the localized nine-locale `RTF` readout (`data-testid="export-rtf"`) in the dialog's bottom-left corner beside the cancel action.
`availability.ts` exports `resolveExportJobBackend` and `probeExportEncoder`, shared by `export-button.tsx` and `RendererManager`. By default, exports follow the active unified codec backend in `CodecBackendRouter`; when a non-Web backend cannot satisfy a job's encoding requirements (`encode.available === false` on decoder-only devices, `includeAudio && !encode.audioMux`, unsupported container/codec, or dimensions exceeding per-codec `capabilities.encode.maxDimensions` / `@rimecut/api` `SPEC_MAX_ENCODE_DIMENSIONS`: H.264 `4096×2304` and HEVC `8192×4320`), `resolveExportJobBackend` routes that single job to `encoderConfig.backend = "web"` with a structured `fallbackReason` (`encoder-unavailable`, `audio-mux-unsupported`, `codec-unsupported`, or `dimensions-exceeded`), `probeExportEncoder` probes `VideoEncoder` for that job (failing closed without silent fallback when the global backend is in a `terminalError` state), and `export-button.tsx` displays resolved dimensions, keys probes on the unified router `epoch`, prefers native-eligible codecs when auto-switching away from an unsupported configuration, and displays a localized WebCodecs fallback notice without changing the global codec setting. Explicit `ExportOptions.backend` overrides remain supported for diagnostic/headless callers.
Probe exceptions return probe-failed, unsupported returns unavailable; available does not guarantee successful real encoding.

## Revision, Provider Capture, and Cancellation

createWorkerExportJob() synchronously constructs the WASM controller before host IO; a request revision mismatch makes the factory fail directly.
The execution document changes providers only to the resolved providerSet; it does not write fallback identity back to authored pins.
The factory copies the media array and captures a frame-runtime reference; it does not deep-copy or permanently freeze all browser objects.
job.result starts lazily and reuses the same Promise; progress subscribers immediately receive the latest status.
cancel triggers AbortController and awaits start; the request signal is also wired to cancellation and removed when done.
Cancellation is controller requestCancel plus an exporter flag, drained through the action protocol; it does not kill in-progress encode/IO awaits.
The Web worker accepts only pool destinations, whose locator must include directory/key; non-pool destinations fail explicitly during host setup. `RendererManager` normalizes the pool destination key extension for `mp4-hevc` to `.mp4` (matching the output filename and Windows Media Foundation container extension expectations) across locator submission, OPFS readback, and cleanup.

## Output Commit and Resource Release

`streaming-output.ts` uses WritableStream for absolute byte-position writes, supporting MP4 header backfill.
byteLength records the maximum write end rather than the sum of chunk lengths; scene exporter streams to the destination in 16 MiB chunks.
Without saveTarget it writes a temporary OPFS exports file; toBlob returns a Blob supported by the file, without assembling a full JS byte array.
With a FileSystemFileHandle it writes the destination directly; Web returns a host-support error for string paths.
`save-target.ts` returns null when the picker is unavailable or user AbortError occurs, and throws other errors; the caller decides the subsequent default flow.
close commits the writable; discard deletes temporary OPFS files, or aborts uncommitted swap writes for a picked file.
These cleanup methods do not guarantee cross-file transactions under disk failure or undo a user target after close.
The scene exporter first closes the sample source, then finalizes the muxer, awaits finalizeOutput, and only then acknowledges, while `ExportDialog` surfaces a localized nine-locale `export.finalizing` status once frame/audio progress reaches 100% during muxer finalization and file commit.
`RendererManager.exportProject` prepares job destinations through `prepareRendererExportTarget` identically for WebCodecs and Native, and `worker-exporter.ts` resolves `createExportJobDestination` to stream Mediabunny `FileChunkSink` chunks directly into the target `OPFS/<directory>/<key>` pool file (or directly into a forwarded `FileSystemFileHandle` via `picked-export-handles.ts` when `showSaveFilePicker` was used) in a single pass—closing the sink in `finalizeOutput` without an intermediate `OPFS/exports` scratch file or secondary `OPFSAdapter.set` full-file copy, pruning stale `export-*` OPFS scratch files on subsequent exports, and deleting the OPFS entry immediately if fallback `writeExportBlob` runs.
Failure/cancellation cleans uncommitted output (`ownedOutput.discard()` when `!committed`), while successful terminal state retains the committed destination.
cleanupHost is idempotent and best-effort, releasing rasterizer, disposing/awaiting scene resources, and releasing audio without overwriting Rust terminal state.
Prepared frames, VideoSample/AudioSample, and owned export leases are released in finally.
Windows Tauri scene exporter uses an exclusive export surface and fails if the capability is missing, calling endExport at completion; other platforms use the compositor canvas.

## Confirmed Native Export Gates (Issue #47)

The following remain future acceptance gates and are not closed without measurement; an executable current path does not satisfy them by itself: GPU-backed input and a real gpuInput report; no silent downgrade after native failure; bounded parallelism/FIFO/deduplication and frame leases; real 4K throughput and memory measurement; measured H.264/HEVC (including audio); frozen same-material parity and independent GO per stream. The current implementation still differs, including audio through a public-web fallback diagnostic and serial materialization of texture requests; these are incomplete items.

## Host Differences, Evidence, and Limitations

Aliases are in `../../../../tauri/vite.config.ts`, with corresponding `../../../../tauri/src/shims/native-streaming-output.ts` and `../../../../tauri/src/shims/native-save-target.ts`.
Those shims share one unified Tauri disk-writing and delivery pipeline across both WebCodecs and Native exports: `prepareRendererExportTarget` maps pre-picked `saveTarget` handles directly to `native-path` / `content-uri` and default (`saveTarget === null`) exports to `app-container-path` delivery stages (`headless_prepare_export_stage_path`), while `PathChunkSink` and `writeExportBlob` stream bounded 4 MiB raw-binary `Uint8Array` slices through `export_write_file_buffer` (directly on Main or over the Worker `host-export-sink` binary bridge, eliminating `plugin:fs|write` JSON `Array.from` serialization) into the same Rust `AtomicFileOutput` sibling-`.tmp.<ext>`-plus-`rename` transaction used by `NativeExportDriver`, stream Android `content://` targets through bounded/positioned `android_write_export_buffer` calls (`ContentUriChunkSink` and chunked `writeExportBlob`), commit iOS video outputs to Photos via `export_save_to_photos`, deliver staged default exports directly in Rust via `headless_deliver_staged_export` (`O(1)` same-volume `std::fs::rename` or kernel cross-volume copy to `Downloads`, picked paths, SAF URIs, or iOS Photos) when WebDriver download capture is inactive, discard uncommitted stages via `headless_discard_staged_export`, and read bounded `media_read_range` chunks only when `toBlob` is explicitly requested.
`encoder.test.ts`/`bitrate.test.ts`/`availability.test.ts`/`rtf.test.ts` check policy, probe routing, and 5-second rolling RTF estimation.
`streaming-output.test.ts`/`save-target.test.ts` and `../../../../tauri/src/shims/native-save-target.test.ts` check absolute positions, bounded >128 MiB streaming writes, partial-write draining, abort, picker behavior, and rejection of host paths.
`../headless/worker-exporter.test.ts` checks revision, valid Provider projection, setup-failure cleanup, and cancellation priority.
This was static source/test/reference inspection only, without tests, encoding, disk-failure, or Tauri device verification; end-to-end export is not claimed.
