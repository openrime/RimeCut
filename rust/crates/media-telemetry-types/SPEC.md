---
id: rust-media-telemetry-types
type: module-design
status: draft
title: Telemetry Output Data Model
parent: rimecut-architecture
---

## Responsibilities and Non-goals

This crate defines telemetry output data between parsers and hosts; it does not own file recognition, byte parsing or device lifecycles.
It neither computes stabilization nor filters map tracks, and does not promise arbitrary sensor data is sorted, calibrated or physically valid.

## Public Boundary

The sole public entry is [`src/lib.rs`](src/lib.rs). Models implement `Serialize`/`Deserialize` so native parser-extension results can return to the public dispatcher. The `transport` submodule provides RMT1 versioned little-endian transport encoding/decoding, combining JSON metadata with exact f64/i64 high-frequency tracks; this is not a project archive format and does not replace parser version/data validation. Missing top-level fields use existing empty-vector/Option defaults.
`MediaTelemetry` collects camera information, IMU, orientation, exposure, magnetometer, GPS, lenses and dual-lens calibration.
Empty vectors or `Option` represent missing data; defaults do not mean the device supplied valid measurements.

- Top-level fields mostly use camelCase, with explicit `imu`, `gps`, `lens`, `magnetometer` and `exposure`.
- Sample fields retain their own serde rules, such as `timestamp_us`; names must not be mechanically converted uniformly.
- Sample timestamps are signed microseconds; optional `gpsTimeBase` separately describes the GPS time base.
- `source-video` means video timeline and `unix` means UTC epoch; unmarked data retains the existing default interpretation.
- Missing `gpsTimeBase` is not serialized; not all other `Option` fields are omitted, and some output null.
- `gpsSamplingRateHz` is an optional effective sample rate, not a substitute for explicit sample timestamps.
- GPS points without a fix may still occupy timeline positions; `isAcquired` lets downstream consumers decide display/filtering.
- Missing `dop`, speed and exposure fields must not be treated as numeric zero.

## Orientation and Calibration Invariants

- Ordinary quaternions, in-camera smoothed targets and high-frequency current orientation are distinct data streams and must not be conflated.
- Quaternion order is w/x/y/z; IMU orientation strings describe mappings to reference axes.
- `LensProfile` intrinsics, distortion and calibration dimensions must be consumed together.
- Dual-lens projection types distinguish equidistant, MEI and Double Sphere; the concrete model determines parameter applicability.
- `secondary_to_primary_q` represents mounting deviation only, excluding the dual lenses' 180° flip.
- Optional absolute world-to-camera orientations and target basis must not be guessed from relative quaternions.
- Types themselves do not validate unit quaternions, coordinate ranges or time continuity; producers/consumers own these checks.

## Lifecycle, Dependencies and Errors

Data owns strings and vectors through Rust ownership, without file handles, background tasks or explicit dispose.
Dependencies are limited to serde/serde_json, with no parser, host or GPU dependency.
This layer has no parse-error enum; successful data construction does not prove source-file support, and serialization does not replace business validation.

## Actual Inspection Entries

- Producer: [`../media-telemetry-parser/src/convert.rs`](../media-telemetry-parser/src/convert.rs).
- Metadata consumer: [`../media-telemetry-parser/src/metadata.rs`](../media-telemetry-parser/src/metadata.rs).
- WASM output: [`../../wasm/src/telemetry.rs`](../../wasm/src/telemetry.rs).
- `test_media_telemetry_gps_time_base_serde` in `convert.rs` checks GPS flags and missing-value behavior.
- Run `cargo test -p media-telemetry-types -p media-telemetry-parser`; this file claims neither execution nor real camera/platform compatibility.
