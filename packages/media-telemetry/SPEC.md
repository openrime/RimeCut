---
id: package-media-telemetry
type: module-design
status: draft
title: Telemetry Extraction, Storage, and Timing Adapters
parent: rimecut-architecture
depends-on: [core-wasm]
---

# Telemetry Extraction, Storage and Timing Adapters

## Responsibilities and Dependencies

This draft owns public telemetry data, browser extraction/persistence, gauge channels and Rust media policy wiring; it does not implement file-format parsers, gyro algorithms, stitching or gauge UI. [rimecut-architecture](../../ARCHITECTURE.md) owns Rust/TS division and media privacy boundaries.

`src/index.ts` is the public entry; `src/types.ts` distinguishes raw IMU, quaternions, device currentOrientation/target, GPS, exposure and dual-lens models. Parsing and native policy call `rimecut-wasm` through lazy imports; browser resource adaptation remains in this package.

## Extraction and Resource Lifecycle

`src/wasm-bridge.ts` caches the same Promise for the same File object (including completed and null results); different File objects do not share it. This is not a content-hash cache and has no explicit retry/invalidation interface.

Files no larger than 256 MiB are read into a complete buffer on the main thread; larger files are handed to the synchronous chunk reader in `src/telemetry-worker.ts`, which drives the Rust streaming parser. The extended entry is preferred when present; otherwise the public parser is used.

The Worker correlates requests by request id and terminates after pending work clears to release its WASM heap; runtime errors resolve pending requests to null. Creation/send exceptions may fall back to a whole-file main-thread read, so bounded memory for large files is not guaranteed, nor is generic cancellation/timeout behavior.

Unsupported formats quietly return null; other extraction failures are logged and then return null. Loading/call errors from probeTelemetry may reject the Promise. An explicit debug switch can download telemetry JSON; this is not part of default extraction.

## Storage and Policy Boundaries

`src/transport.ts` implements the RMT1 versioned little-endian binary protocol: a fixed 40-byte header, low-frequency JSON metadata and exact f64/i64 tracks for IMU, quaternions, stabilization targets, current orientation and magnetometer. Parsing validates lengths, versions, duplicate tracks and safe integers; track views borrow the input buffer.

`src/storage.ts` stores metadata, GPS/exposure and high-frequency tracks in IndexedDB by assetId. Database version 9 adds the `track-chunks` store with compound key `[assetId, track, index]` (index increases continuously from zero) and an assetId index for deleting old chunks. Each original high-frequency track store now holds a `{version: 2, count, chunkCount}` manifest; chunks hold version 1 compact encoding with count and bytes. Each chunk's bytes are at most 1,048,576 bytes, rounded down to track stride: IMU 56 bytes (maximum 1,048,544), quaternion/target/current orientation 40 bytes (maximum 1,048,560), magnetometer 32 bytes (maximum 1,048,576). Object and native transport writes encode/copy within these boundaries without constructing a large contiguous single-track buffer for persistence.

Writes and deletes atomically replace data in one readwrite transaction covering meta, manifests, chunks and all other stores; old chunks are deleted before new ones are written. Empty tracks/replacements and delete all clear old chunks; partial track updates are not provided. Metadata and manifests are not published independently when chunk writes fail or are canceled. Optional AbortSignal cancels uncommitted transactions but cannot undo a commit. Read APIs still return full sample object arrays; manifests and chunks are read in one readonly snapshot, validating chunks and total sample counts while supporting legacy object-array and version 1 contiguous single-track ArrayBuffer records. Upgrades only add a store without clearing old data; the first replacement write converts old tracks to chunked format.

meta preserves all fields outside independent sample tracks (including lenses, dual-lens calibration and per-frame exposure), adding presence flags and optional host sourceFingerprint. The chunk limit constrains only high-frequency binary records: GPS/exposure/metadata remain original records, writes currently retain all chunks, upstream may already have allocated the complete transport, and load APIs construct full object arrays. Constant memory or end-to-end streaming is therefore not promised. DB errors continue to propagate, and connections close when operations finish.

`src/native-media-policy.ts` must await initializeNativeMediaPolicy before synchronously calling frame policy, track identity and gyro/GPS metadata entries; uninitialized calls throw rather than substituting TS guesses for Rust. The initialization Promise caches failures too and must not be described as automatic retry.

## Portable Video Frame Timing

The Public [rust-time](../../rust/crates/time/SPEC.md) crate owns lossless source-video PTS encoding, decoding and validation. `src/frame-times.ts` is only a typed-array WASM adapter: `VideoFrameTimes` accepts legacy number arrays and a versioned `{encoding,count,data}` record. Timestamps never cross JSON numeric arrays at this binding boundary; only encoded records use JSON. Legacy arrays also enter Rust via typed arrays.

Hosts await `initializeVideoFrameTimes()` at asynchronous import, restoration, project projection and gyro acquisition boundaries before synchronous metadata/codec calls. Initialization is lazy per realm, and its Promise caches failures too; there is no automatic retry, TS algorithm fallback or nominal-FPS substitution on failure.

The TS layer is a browser persistence/IPC adapter, not an algorithm owner or a new clock. Existing IndexedDB APIs atomically replace complete telemetry and have no independent frame-time resource API. A self-contained record avoids a second resource lifecycle and remains portable through JSON/project copies. For 21,335 ordinary VFR PTS, two serialized metadata copies occupy approximately 171 KB instead of 420 KB, below the unchanged 262,144-byte IPC limit. Arbitrarily large tracks or f64 fallback are not guaranteed to fit a fixed response budget.

## Timing and Channel Invariants

OSV Stabilization Timestamp Alignment Fix (historical design archived separately) is the sole detailed authority for cross-package timing. This package preserves original sample clocks; Public sessions own orientation-query shifts, and importer/Rust media policy owns default sync metadata. Query compensation must not be baked into telemetry timestamps. The sole normative output-camera entry is Unified Output Camera Contract (historical design archived separately); this package owns only input data shapes, not output presets as input calibration.

- Raw IMU's video-relative flag means it is already in the source-video clock, including signed preroll/delay; do not zero it again because the first point is nonzero. Source PTS serves IMU/exposure/RS, clip-local time serves camera movement; trim/speed/seek do not change this distinction.
- The existing OSV importer supplies `syncVideoTrack === 1` for session recognition; new imports default to sync 0. Original quaternion timestamps, old project sync values and keyframes remain unchanged. Readout shifts affect orientation queries only, not exposure-record queries, and add no time enums or persistence fields.
- Dual-lens `secondaryToPrimaryQ` is a residual excluding nominal rear-lens 180° mounting; only optional `primaryWorldToCameraQ`/`secondaryWorldToCameraQ` are complete absolute extrinsics. `targetBasis` is a separate stabilization target basis. Shared calibration packing restores INSV MEI rear-lens mounting; normalized RIMV complete extrinsics must not receive it again.
- RIMV MEI Stabilization Basis Change Analysis (historical design archived separately) is the sole derivation entry for this basis change. The new path applies only to RIMV MEI with complete front/rear absolute extrinsics, not INSV, DJI or RIMV with incomplete extrinsics. Target-basis selection and correction conjugation belong to `plugin-panorama/src/scene.ts` and `plugin-gyro-stabilizer/src/runtime.ts` respectively, not parser/storage rewriting of orientation samples.

- Time samples use microseconds; GaugeChannel.times uses seconds. GPS source-video preserves source offsets; unix/unmarked data retains first-point-origin compatibility semantics.
- `src/channels.ts` stably sorts finite GPS timestamps, retaining duplicates; NaN means a gap, and legitimate stationary zero speed must not be treated as missing.
- Before the first source-video sample, scalar is NaN and discrete is 0; other out-of-bounds values hold endpoints. Scalar interpolation does not cross NaN; discrete uses the preceding value.
- Quaternion heading uses the GoPro positional wire-order convention, not a generic compass conversion for arbitrary orientation sources; without orientation, GPS bearing is used only with sufficient movement speed.
- temperature/datetime channels currently retain empty gap values; channel presence does not mean sensor data is implemented.
- Extension registration in `src/lens-profiles.ts` and `src/stitch-profiles.ts` is module-level append and takes priority over built-ins; there is no unload or duplicate-conflict validation, and preset scaling does not prove calibration accuracy.

## Verification Entry Points and Scope

`src/__tests__/channels.test.ts` covers sampling, offsets, disorder, duplicates and gaps; `src/__tests__/wasm-bridge-dedupe.test.ts` covers File identity deduplication, not real camera parsing.

Run `bun test packages/media-telemetry/src/__tests__`. `storage.test.ts` covers object/native multi-chunk roundtrips, chunk limits/alignment, empty replacement deleting old chunks, cancellation rollback during chunk writes, and upgrades from v7 object-array/v8 contiguous compact records; `transport.test.ts` shares fixtures with Rust to verify the cross-language protocol. Real large-file streaming, host policy and each target platform still require independent verification; this draft is not a product/platform verification conclusion.
