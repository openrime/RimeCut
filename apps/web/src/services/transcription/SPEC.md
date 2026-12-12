---
id: web-transcription
type: submodule-design
status: draft
title: Local Speech Transcription and Caption Integration
parent: web-app
depends-on: [web-media-ingest, web-editor-core]
---

# Local Speech Transcription and Caption Integration

## Ownership and Dependencies

`service.ts` owns browser module Worker creation, model reuse, message listeners, and termination; it exports the singleton transcriptionService.
`worker.ts` owns Transformers ASR pipeline initialization and invocation, not a generic capability registry or independent native runtime.
Model IDs, Hugging Face identifiers, and the default small come from `lib/transcription/models.ts`; tiny, medium, and large-v3-turbo are also available.
This directly uses @huggingface/transformers with dtype=q4 and device=auto; it does not mean ProviderSet has selected native inference.
That dependency downloads the models; “local transcription” means audio inference runs in the Worker, not that initial loading is offline or weights ship with the application.
Application paths here are relative to `apps/web/src/`; this service does not own model-asset provenance, media mixing, or caption project transactions.

## Audio and Caption Boundaries

The caller `components/editor/panels/assets/views/captions.tsx` first extracts current timeline audio, then decodes it to Float32Array.
`lib/media/mediabunny.ts::extractTimelineAudio` consumes tracks, assets, and duration in ticks; mixing and silence fallback belong to the media layer.
`lib/media/audio.ts::decodeAudioToFloat32` decodes and averages channels to mono; the caller requests 16000 Hz.
The service receives samples only, not sample rate; it neither checks actual sampleRate nor owns extraction/resampling/mixing resources.
Messages have no transfer list; samples are sent by structured clone, not zero-copy audio transport.
The Worker requests timestamps with 30-second chunks and 5-second stride; these are seconds, not frame indices, sample counts, or project ticks.
segment.start/end are seconds; a missing start defaults to 0, a missing end to the start, and result.text is returned unchanged.
The returned language is the requested value; auto does not become a detected language, and no language-identification result field is promised.
`lib/transcription/caption.ts` defaults to 3 words per caption, a minimum 0.8 seconds, and shifts overlaps forward; this is not Worker model logic.
`lib/subtitles/insert.ts` inserts a new text track; `build-subtitle-text-element.ts` converts caption seconds to media ticks.
SRT/ASS import uses `lib/subtitles/parse.ts`, unrelated to ASR; transactions, undo, and scene isolation belong to timeline/Headless.

## Messages, Errors, and Concurrency

Requests are init/transcribe/cancel; responses include initialization progress/completion/error, transcription progress/completion/error, and cancelled.
Download progress aggregates loaded/total bytes across discovered files and rounds to a percentage; adding files means neither monotonicity nor exact total download progress is guaranteed.
The protocol defines transcribe-progress, but the current Worker does not send it; continuous inference percentages are not promised.
An initialized Worker is reused for the same model; changing models or reinitializing first terminates the old Worker.
waitForInit polls every 100 milliseconds; after initialization failure, waiters only stop waiting and do not inherit the original initialization exception.
Unknown models throw directly; the Worker converts caught pipeline errors to strings, and the service rejects Promises on init-error/transcribe-error.
The current protocol has no request ID, queue, or concurrency isolation; multiple calls may share completion messages, so this must not be used as a concurrent transcription service.
currentModelId is not yet set while isInitializing, so that branch is not reliable coalescing for concurrent initial loads either.
There are no Worker error/messageerror listeners or timeouts; crashes and overlapping initialization do not guarantee settlement of all in-flight Promises.

## Cancellation and Resources

cancel only sends a message; the Worker sets a flag and immediately responds cancelled, and the service rejects transcription with “Transcription cancelled”.
It does not terminate the awaited pipeline; the flag only suppresses old results/errors and does not mean compute has drained or model downloads were canceled.
terminate stops the Worker and resets flags, without actively rejecting all in-flight calls or an explicit pipeline dispose protocol.
The Captions panel does not wire cancel or terminate on unmount; the singleton can retain models for reuse, with no guarantee that closing the panel releases them.
The audio helper currently does not explicitly close its decoding AudioContext; this is a media-layer resource limitation, not release performed by the Worker.
The panel's insertCaptions returns Promise<boolean>, but generation/import branches test it without await; UI success cannot establish insertion completion.
These statements record current behavior only; documentation does not claim cancellation, transactions, or resource reclamation have been fixed.

## Inspection and Verification Boundaries

The complete service/worker message contracts and implementations, model/audio constants, Captions caller, and subtitle insertion implementation have been read.
`lib/subtitles/insert.test.ts` covers Rust/WASM batch insertion, seconds conversion, atomic rejection, undo/redo, and old-scene/session isolation.
It does not cover ASR model downloads, Worker lifecycles, or the panel's unawaited branches; no dedicated tests were found in this directory.
This was documentation inspection only, without tests, model loading, or real audio; initial download, repeated calls, model switching, and cancellation need future verification.
Web Worker/Transformers wiring itself does not prove independent support in Tauri WebView or any native/mobile runtime.
