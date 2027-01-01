---
id: web-video-cache
type: submodule-design
status: draft
title: Video Occurrences and Decode Cache
parent: web-app
---

# Video Occurrences and Decode Caching

## Shared Policy and Isolated Offline Jobs

`CodecWorkQueue` serializes PairedProducer seeks and NativeProducer decode/readback, retaining one active operation and only the latest pending request. Native materialization checks publication authority again after binary pixel readback; cancellation or replacement closes the obsolete VideoFrame and emits no notification. Backend GOP/feed/reorder and native texture transport remain separate.

`source-admission.ts` scans authorized source packet metadata without probing decoder support or constructing a Web decoder. It counts every packet and keeps only the earliest 60 presentation-order entries for the API stereo validator. Native preview, cold thumbnail and provider export qualification use this same boundary; rejected sources close their newly opened aliases.

`VideoCache.createExportSession` owns a fresh `VideoCache("source")` per job, pins exact occurrence keys, preserves media SDR decoder metadata and implements `CodecExportVideoCacheSession`. Its `CodecResourceScope` retains sessions used by the current frame and retires unused ones only after the caller consumes the prepared frame. Owner release blocks new requests for that owner, invalidates pending publications, drains opens/reads and producer IO, then disposes inputs; prefix-sharing sibling owners remain independent. Disposal prevents resurrection and drains every owned session. PairedProducer exposes asynchronous `release` to drain seek/feed/iterator work before Input disposal.

Web and native adapters use `CodecBufferBudget` in separate accounting domains with their existing frame costs and minimum progress depths. Thumbnail byte admission uses `CodecByteBudget`; sharing accounting rules does not share decoder state or GPU devices.

Paired preview retains its existing owner, backpressure and output-pair lifecycle for ProRes while routing ProRes chunks through a per-stream TurboRes WASM decoder; MediaBunny keyframe sampling uses its matching registered TurboRes decoder. Decoded frames preserve timestamps, visible geometry, color metadata and a browser-supported profile format. Decoder reset/disposal drains queued work and releases frame memory. Mixed ProRes/HEVC projects choose one codec/GPU pair before opening the session: native on Apple and Public Web on other platforms.

## Responsibilities and Non-Goals

VideoCache in `service.ts` owns pipelines, Inputs, initialization coalescing, seek scheduling, and subscription notifications.
It serves current-scene occurrences, without prebuilding decoders for imported but unused media.
Rust inventory provides qualified occurrence IDs through `../renderer/scene-video-instances.ts`; the host does not reconstruct traversal from bare elementId.
This directory does not own timeline editing, thumbnail atlases, cover persistence, or Provider registration policy.

## Occurrence, Source, and Session Identity

The usual key is mediaId::instanceKey; omitting instanceKey gives bare mediaId, sharing the default pipeline.
Overlapping clips of the same asset get independent sessions after inventory synchronization, avoiding alternating source-time pulls on the same FIFO.
Compatibility path: if the exact key is unknown but a bare media key already belongs to a pipeline, that bare pipeline is reused; not all calls are occurrence-isolated.
attach() recomputes membership and source-object identity, clearing the corresponding pipeline when a source is removed/replaced.
An empty inventory with existing/initializing pipelines is treated as a loading transition and skips reconciliation; immediate empty-set release is not guaranteed.
sourceToken is allocated by MediaSource object reference; generation and token jointly block stale initialization/sampling/notifications.
Backend epoch changes clear pipelines; cancelPendingSeeks increments generation and seek token, discarding old scheduled results. The cache does not expose a producer identity descriptor; producer selection may vary within the cache.
Owner|occurrence-scoped sessions remain alive through their owning occurrence; releaseSourceOwner() clears only that owner.
The occurrence rear-frame cache is tagged with the current session generation and is invalidated when a pipeline is cleared or a source/session is replaced. `getDualFrameAtSync()` may use the cached rear only for that generation; after a seek cancellation or rebuild it must wait for a newly published front/rear pair instead of handing panorama preparation a stale or already-closed rear frame.
Web warmUp() uses reference-counted pins across membership propagation; its pin remains for 2000 ms on a timer that is cancelled idempotently on failure so a failed warm-up releases only its own pin and never double-decrements a sibling caller's pin. Native warmUp accepts target media seconds (default 0), reads through the owner-scoped frame path even for an already open session, and returns true only for a current cached frame valid at that target. Invalid targets or stale/missing frames return false; native open/transport errors propagate.

## Frame and Time Policy

The Windows native cache consumes a matching queued pair when available. If the requested time reaches or passes the entire queue's exclusive coverage end, it advances to the latest queued pair and retires both eyes of earlier pairs. This frees capacity for the bounded sequential pump instead of decoding past an untouched full queue and leaving the playback clock pinned to an older tail. The shared Rust policy supplies coverage; future pairs and exact paused sampling retain their existing behavior. Regressions exercise repeated frontier requests at 30, 60, 100 and 120 fps and stereo retirement.

Requested time, WrappedVideoFrame timestamp/duration, and held source seconds are all seconds.
PairFIFO timestampUs/durationUs and VideoFrame.timestamp are microseconds; sampleIndex is presentation order.
The synchronous paused path tries held coverage, FIFO advance, then asynchronous scrubSeek; it may return the old held frame while waiting.
Playback usually pump/pulls sequential decoding, but needsReanchor still schedules seek on backward jumps or released streams that were not already re-anchored. Entering active playback (`setPlaybackActive(true)`) eagerly invokes `PairedProducer.resumeReleasedPlayback()` on released timeline pipelines so paused-timeout decoder teardown begins rebuilding from `heldPair` at `fifoTarget` depth before `getFrameAtSync` runs, suppressing implicit `scheduleSeek` calls in the active playback loop; `scrubSeek` likewise returns `heldPair` directly without resetting when `!buffersReleased` and `heldPair` already matches the requested sample index; sample 0 with a positive first presentation timestamp covers `[0, ts + dur)` in `frameCoversTime` and `needsReanchor` (preventing start-of-playback re-anchor storms), and `pullAtTime` holds the current frame across sub-tolerance (`<5 ms`) backward clock jitter instead of prematurely dequeuing frame `N+1`.
Thus the service comment “playback NEVER seek” remains subject to discontinuous backward jumps that break sequential stream continuity.
getFrameAt() uses exact sampleAt while paused and its private synchronous frame path during playback; explicitSeek forces exact even during playback.
Web sampleAt delivers only the target presentation index, returning null on a miss rather than presenting a wrong frame as exact success. An untouched stream immediately following `init(fromSecs)` whose keyframe anchor matches the target sample's GOP (`freshInitKeyframeIndex`) decodes directly from the open decoders and packet iterators without a redundant first-frame `fullResetSeek`. One-shot or discontinuous `sampleAt` calls bound look-ahead to `SCRUB_DEPTH = 1`, whereas sequential forward `sampleAt` stepping (`1..PLAYBACK_BATCH_SIZE` samples ahead of `heldPair`) promotes depth to `fifoTarget` and re-arms `pump(fifoTarget)` on buffered FIFO hits so sequential exports sustain continuous prefetch. Forward stream continuation in `seekToOnce` keys off paired output progress (`lastPairedIndex` / synchronized per-track progress rather than single-track `lastDecodedIndex` lead) so asymmetric dual-track hardware decode into `staging` never triggers `fullResetSeek`, and pre-target outputs (`idx < seekAwaitIndex`) from a lagging track close immediately instead of remaining as orphan `staging` half-pairs.
Seek is serialized per key and coalesces the latest target; producer internals also serially drain the seek queue.
getHeldFrameSourceSeconds() prefers the FIFO tail, not necessarily the displayed frame; consumers use it to constrain the playback clock.
Feed EOS and FIFO exhaustion differ; trailing frames may still be playable after source end. The source-completion report used by playback becomes true only after decoder flush and pending outputs complete, so the buffered tail is final before the clock can release its source-exhaustion clamp.

## Pipelines, Resources, and Errors

Web uniformly uses `paired-demuxer-backend.ts`/`paired-producer.ts`, staging dual tracks by sampleIndex before paired commit.
`init-pipeline.ts` checks the paired invariant for decodable dual tracks; degraded throws without falling back to two independent producers.
WebCodecs and Tauri native preview use the shared generic `PlaybackScheduler` for playback-active/scrubbing intent, seek and operation revisions, exact-versus-sequential decode demand, bounded output admission, and target-based queue consumption. Each queue item is one complete logical output, so a stereo pair remains atomic. Web's producer owns a scheduler per occurrence; the Tauri cache uses the same state contract for native demand and one scheduler queue per owner. On Web FIFO capacity shrink, admission evicts enough oldest outputs to restore the new bound; the producer closes every evicted `VideoFrame` pair. Native admission rejects a new output when its existing owner bound is full, and its adapter retires the returned native texture leases. `discardUntil` drops only outputs before the first accepted target; native keeps the queue unchanged on a miss. Each backend supplies cost/minimum parameters to shared budget accounting, uses shared latest-work serialization where applicable, and retains its resource release callbacks, so the shared contract does not convert native leases into `VideoFrame` objects or impose Web's NV12 budget on native textures.

Format providers can supply `decodeStrategy.webSdrColorSpace` in media metadata. Both preview and Worker use this metadata to configure each SDR WebCodecs track before decode. Explicit PQ or HLG transfer descriptions are preserved. Native decoders neither consume this WebCodecs setting nor depend on the asset's format provider for YUV range conversion.
FIFOs fairly share GPU budgets, with separate caps on pending decode; discard/reset/dispose close or retire held outputs through the owning backend.
The cache returns borrowed producer views, without transferring VideoFrame ownership; consumers retaining pixels across frames must create their own snapshots.
When paused and not scrubbing/seeking, the cache releases look-ahead and the decoder and keeps the displayed frame. After a successful dual-track timeline preview seek, one decoder pair and its bounded look-ahead can remain warm for up to 400 ms. Playback within that window continues from the current pair. An idle timeout releases the decoder and look-ahead.
Configuration probing tries prefer-hardware, no-preference, prefer-software, reporting unsupported only if all fail.
Decoder reconstruction and feed progress are asynchronous across capability adapters. Lifecycle tests wait for observable decoder creation, submitted packets or feed EOS before emitting fake output, without depending on a fixed number of microtasks.
Seek times out after 8000 ms, diagnosing and unblocking awaiters without guaranteeing a target frame at timeout.
Initialization failure records a failed key and returns missing frames; only clearing the pipeline/replacing the source permits another initialization attempt.
Fatal decoder errors clear only the current-generation pipeline, preventing old decoders from killing new sessions.
For native-path, an available bridge and no explicit web selection can create `native-producer.ts`, passing texture IDs and real decode times.
Native `cancelPendingSeeks()` advances the shared seek revision and clears staged decode publications; session generations and pending-promise identity prevent stale completion from publishing. `releaseAll()` drains outstanding work before closing native sessions. Web and native use the same playback intent and invalidation contract while their adapters serialize seeks and retire backend-owned resources.

## Decoder Reconstruction and Error Recovery

Per-track needs-keyframe in [paired-producer.ts](paired-producer.ts) starts true and resets before seek reconstruction/decoder configure. Feed waits for a key chunk before decoding and clearing that track's gate; if either track still requiring a key encounters a delta, the entire chunk pair is skipped, not submitting the other track alone. This is the first-key constraint after reconfiguration, not a promise of recovery for arbitrary corrupt/out-of-sync dual tracks. `new decoder skips leading delta chunks until a key frame` in the [producer tests](__tests__/paired-producer.test.ts) covers the single-track gate.

`runFeed` suppresses exceptions only when disposed, explicitly aborted, or superseded by a work generation. A current-generation `AbortError` or `InvalidStateError` is a failure, following the stale/intentional-close distinction in the historical design (historical design archived separately)/plan (historical design archived separately).
Current feed errors, seek decoder reconstruction failures, and decoder error callbacks share one fatal path: release both tracks, FIFO/staging/held frames and budget registration, invalidate late output, resolve first-frame and seek waiters, then notify the owner once. A decoder whose configure call throws is closed before propagating the failure; a newly created decoder superseded during an asynchronous seek setup is also closed.
VideoCache removes the failed current-session pipeline and notifies subscribers; the next frame request initializes a fresh pipeline. A dual-track rebuild cannot remain usable with only its first decoder. Non-DOM failures are reported as OperationError with their original message; DOMException names are retained. Seek callers continue to settle without rejection, and exact sampling returns null on a failure rather than a stale frame.
The producer and cache behavior tests cover single/dual-track rebuild failures, current feed errors, cancellation suppression, waiter settlement and successful sampling after cache reinitialization. Historical design and plan documents remain incomplete; this section governs the implemented recovery policy.

## Difference from Thumbnail Cache and Verification

`../thumbnail-cache/service.ts` builds strips/atlases per media; its default sampler is `../thumbnail-cache/default-video-sampler.ts`.
That sampler opens its own Input/VideoSampleSink, samples sequentially, and paints/closes without consuming this cache's playback FIFO.
This cache's programmatic seeks can prepare capture, but it does not own strips, thumbnail results, or cover files.
Main consumers: `../../core/index.ts` connects attach, and `../renderer/video-cache-resolver.ts` can select other compatible caches.
`__tests__/service-instance-keying.test.ts` and `__tests__/service-export-frame.test.ts` check keys and exact routing.
`__tests__/service-overlap-replay.test.ts` and `__tests__/service-held-seconds-eos.test.ts` check replay backward jumps and EOS clocks.
`__tests__/paired-producer.test.ts` and `native-producer.test.ts` are inspection entry points for budgets, release, pairing, and native metadata.
Internal cache cleanup removes the unused producer-identity descriptor and keeps the synchronous playback frame path private; `getFrameAt()` still calls it while playback is active. Native rear-frame access is owned by `getDualFrameAtSync()` and remains scoped to the front-frame decoder session.

Focused implementation and consumer tests passed during Issue #58 work. Performance equivalence remains assigned to the remote Runner CI; no local performance result or real-media/GPU/native hardware claim is made.

## Explicit Native Worker Frame Materialization

NativeProducer uses an instance UUID in its host media alias, captures its bridge executor and resolved `pluginId` (propagated from `decode-backend.ts` / `syncVideoCacheDecodeProvider` through `initNativePipeline`, alongside Worker cold thumbnail decoding in `sampler-context.ts`, rebuilding `VideoCache` pipelines when switching between distinct native codec plugin IDs while preserving live producers when re-projecting the same plugin), forwards `exact: true` on `open(initialTime)`/`sampleAt`/`scrubSeek` and `sequential: true` on adjacent prefetch advances, retries bounded `native-frame-pending:` packet-ring segments under a five-second deadline with request-generation preemption (aborting superseded GOP walks immediately on a newer seek, `cancelPendingDecode`, or `release`), records any fulfilled eye's `textureId` via `Promise.allSettled` before propagating dual-track partial decode failures so `release()` never leaks published native GPU textures, accepts local path and Android `content-uri` locators, and serializes decode plus zero-copy `Transferable` binary pixel materialization. It publishes real VideoFrame objects rather than duck-typed native texture carriers. Disposal invalidates publication, awaits in-flight work, closes held frames, then closes only that producer's alias on its bound `pluginId`. Runtime leases suspend/drain producers before switching the full codec/GPU set; late opens cannot close a replacement generation. Native selection rejects unsupported source/adapter combinations explicitly.

This is an on-demand Worker adaptation, not the realtime native preview route. The shared preview routing policy keeps native source textures on the existing host cache/compositor path and uses its composed-output presenter. Web playback remains on this cache's Worker decoder. RendererManager's actual surface owner selects the playback clock and prewarm target.
