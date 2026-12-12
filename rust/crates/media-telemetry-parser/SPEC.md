---
id: rust-media-telemetry-parser
type: module-design
status: draft
title: Public Telemetry Parsing and Metadata Conversion
parent: rimecut-architecture
depends-on: [rust-media-telemetry-types]
---

## Responsibilities and Non-goals

This crate converts upstream `telemetry-parser` container/tag results into public telemetry models and generates gyro/GPS metadata.
It does not own file selection, persistence, network transport, stabilization solving or map display, and does not bind the public core to a particular plugin format implementation.

## Public Boundary and Dependencies

- [`src/lib.rs`](src/lib.rs) provides slice, seekable-reader, raw GPMF, probe and conversion entry points, re-exporting the upstream parser.
- Output depends on [`../media-telemetry-types/src/lib.rs`](../media-telemetry-types/src/lib.rs), whose model constrains field semantics.
- Extensions in [`src/extension.rs`](src/extension.rs) are `Send + Sync`; readers must implement `Read + Seek`, not forward-only network streams.
- Callers supply extensions in order; this layer has no global plugin registry or automatic loading lifecycle.
- Native-only `NativeTelemetryExtension` adapts the independently versioned C telemetry extension to the same trait. Hosts lend readers; the adapter returns original error categories. Result buffers are reclaimed exactly once through plugin release functions, and adapter lifetimes borrow the dynamic-library owner. WASM adds no native plugin API dependency.
- [`Cargo.toml`](Cargo.toml) consumes the unmodified official `AdrianEddy/telemetry-parser` Git dependency pinned to `0c14d5e45c7514f08167375989d0814d0e7a2bd2`; `Cargo.lock` records the same source. The parser is neither bundled nor patched locally. This pin includes the four upstream commits after the former fork's baseline: additional Insta360 metadata/offset-v8 rigs, legacy GoPro recognition, viewer changes and protobuf-first detection. Dependency fetching or the existing CI Cargo vendor artifact supplies its source. The upstream reader's u64 size argument is converted only at the call boundary; Public source sizes and fallback limits are unchanged. [`UPSTREAM.md`](UPSTREAM.md) records provenance, transferred features and licensing.

## Recognition Order and Error Invariants

- Slice entries try extensions in order, then the public parser; extension success ends processing.
- Reader entries try streaming extensions first for every file size, seeking to zero before each call.
- Extension `UnsupportedFormat` means unclaimed and permits continuation; `MalformedData` or `Io` terminates immediately.
- Corruption reported after an extension claims input must not silently downgrade to another parser's “success”.
- If no streaming extension claims a file no larger than 2 GiB, whole-file reading and legacy slice extensions are allowed.
- This slice compatibility fallback is not constant-memory; large files only skip this step and may still use the public reader path.
- Failed whole-file reads during compatibility fallback still try the public streaming path; not all underlying I/O errors can be claimed to surface unchanged.
- Upstream recognition failure currently maps to `UnsupportedFormat`; `probe` returns only bool and does not promise the whole file is parseable.
- If upstream detects only generic GPMF/GoPro markers or unknown private tags without converting any supported fields, return `UnsupportedFormat`. Valid camera metadata need not also contain IMU/GPS samples; extension priority and post-claim error propagation remain unchanged.

## Conversion and Metadata

[`src/convert.rs`](src/convert.rs) owns sensor scaling, axes, orientation, GPS, exposure and lens-tag conversion.
It preserves distinctions among ordinary quaternions, current orientation and stabilization targets, as well as GPS time base and fix state. Upstream `GpsData.speed` in km/h is divided by 3.6 at this boundary; public `GpsPoint.speed` remains m/s. Shared GPMF helpers also pass through this boundary; Premium or UI must not compensate again.

[`src/gopro_gps.rs`](src/gopro_gps.rs) converts upstream GPS5/GPS9 raw integer and heterogeneous tags directly to `GpsPoint`, shared by whole-file and per-STRM extraction. It preserves scale defaults, GPS5 packet UTC, GPS9 days since 2000 plus fractional seconds, valid zero speed, optional positive finite DOP and unlocked rows. Only fix codes 2/3 indicate acquisition; GPS9 retains the former fork's row-fix OR frame-fix compatibility policy. Whole-file packets carrying both GPS5 and GPS9 use GPS9 once and can inherit GPSF from the upstream GPS5 group. The per-STRM helper preserves separate streams. Other upstream canonical GPS has no DOP source and remains supported. The upstream `Input`, tag maps and `GpsData` are re-exported unchanged; no modified upstream struct or second parser API is introduced.

DJI dual-lens extraction reads `Custom(StreamMetadata)/Data` JSON directly and falls back to the existing clip-metadata input when that projection is absent. It does not inject panorama fields into upstream metadata, change schema detection or replace upstream CameraRig generation. Missing or null stream panorama data does not invent calibration. Native and WASM hosts use these same conversion functions.

Upstream provides a CameraRig descriptor, but current public output continues using `lens` (gyro lens input) and `dualLensCalibration` (dual-lens panorama input); no separate `cameraRig` persistence/transport contract is added. Standard parsing populates only what the corresponding existing interfaces can express; ordinary video without geometric calibration retains existing behavior.
[`src/metadata.rs`](src/metadata.rs) consumes a JSON boundary, preserving missing-property versus explicit-null distinctions.
Its gyro sample count prefers IMU, then ordinary quaternions, then current orientation; targets participate only in availability checks.
GPS sample rate prefers an explicit value, otherwise derives from first/last time difference; no map metadata is generated without GPS.
OSV defaults to sync track 1, others 0; readout direction is decoded from the packed readout value.

## Lifecycle and Callers

Each call borrows input and returns owned data; reader position may change, and callers close files/streams.
The parsing diagnostic sink is currently silent; console logs must not serve as a success/error protocol.
WASM calls are in [`../../wasm/src/telemetry.rs`](../../wasm/src/telemetry.rs).
Native calls are in [`../../../apps/tauri/src-tauri/src/rendering/commands.rs`](../../../apps/tauri/src-tauri/src/rendering/commands.rs).

## Verification Entry Points and Limits

Place the optional DJI Action 4 lens extraction fixture under `.stage/gyro-fixtures/action4/` at the repository root.

- `src/lib.rs` unit tests cover large-file streaming extensions and post-claim error propagation.
- `src/native_extension.rs` unit tests use host reader callbacks to verify success, unclaimed input, corruption, IO errors and exactly-once result release; these are not real dynamic-library/product acceptance.
- `src/convert.rs` unit tests cover extension chains, GPMF scaling/orientation, GPS and calibration conversion; some real-media tests depend on external fixtures.
- `src/gopro_gps_tests.rs` exercises both full upstream raw-GPMF input and per-STRM extraction with GPS5, GPS9 integer/heterogeneous rows, UTC/scales, zero speed, optional DOP, acquisition and mixed GPS5/GPS9 precedence. Real camera files and protobuf-bearing files remain separate integration evidence; synthetic wire tests do not prove every camera's compatibility.
- `src/metadata.rs` unit tests cover sample priority, readout, OSV, GPS bbox/sample rate and time base.
- Run `cargo test -p media-telemetry-parser`; these are existing evidence locations, not claims of execution here or verification of every format/platform.
