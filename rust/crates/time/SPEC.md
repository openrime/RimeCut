---
id: rust-time
type: module-design
status: draft
title: Integer Time and Motion Evaluation
parent: rimecut-architecture
depends-on: [rust-bridge]
---

# Integer Time and Motion Evaluation

## Purpose and Boundaries

This crate owns shared mathematical semantics for media ticks, exact rational frame rates, timecode, movement tracks and retime mappings.
It also owns native frame-cache validity and explicit track-identity policies; it does not decode media, schedule playback or retain GPU resources.
Host/binding layering follows [rimecut-architecture](../../../ARCHITECTURE.md).

## Time and Error Invariants

Native decoded-picture coverage uses the actual positive PTS duration when supplied: the interval includes its start and excludes its end. The returned coverage end is the native cache's bounded playback clock frontier, scoped to the same source owner; it permits the next sequential demand without accumulating wall-clock catch-up debt. Requests preserve f64 source-time precision rather than forcing a round trip through f32. Without a decoded duration, the existing nominal half-frame validity rule still applies. A microsecond tolerance handles the f32 host frame boundary without letting one picture cover the next picture's end.

- `MediaTime` is signed i64 ticks, **120000 ticks per second**, not milliseconds or microseconds.
- Seconds-to-ticks multiplies by the scale then rounds; nonfinite values or values not representable as i64 return `None`.
- `FrameRate` numerator/denominator must be positive; frame operations require `120000 × denominator / numerator` to be integral.
- Valid FPS does not imply exact representation on the tick grid; non-divisible frame conversions return `None`.
- Negative-time floor uses Euclidean division; nearest rounds half-frames toward the larger frame number.
- The last frame floors `duration - 1 tick` to the grid; nonpositive duration returns zero.
- Seek first uses nearest then clamps to `[0,duration]`; it may return duration, which is not the last frame.
- Ordinary arithmetic is not a checked API; callers own arithmetic ranges, nonzero divisors and clamp-bound ordering.
- Default timecode is `HH:MM:SS:CS`; FF format requires a frame rate. Four-part formats are guessed as FF, without implicit drop-frame implementation.
- `from_media_fps` normalizes common frame rates with 0.01 tolerance, otherwise reduces a millionth-resolution rational; it rejects nonfinite/nonpositive input.

## Portable Source Frame Timing

This crate alone owns the portable `{encoding,count,data}` source PTS codec. Values remain microseconds, not MediaTime ticks; order, duplicates, signed origins and sync offsets are not normalized. Safe integers except negative zero use exact signed delta/zigzag varints (`delta-varint-us-v1`); all other values use little-endian f64 (`f64-le-us-v1`), preserving negative zero, fractions and nonfinite values without promising NaN payload identity.

Decode validates encoding, base64, count/length, truncated or overlong varints, safe-integer accumulation and trailing bytes. Count is bounded by the payload before output allocation and allocation errors propagate. HTML atob whitespace, unpadded base64, unused trailing bits and existing nonminimal varints remain accepted. No fixed IPC quota or arbitrary-size guarantee follows from compact encoding. Native callers use this API directly; the unified WASM entry passes numeric arrays as typed arrays, including legacy project arrays, never JSON numbers.

## Movement and Retime

Movement wire timing remains integral; native `FloatMovementRange` serves only Rust fractional-time queries, without adding wire ABI.
Compiled movement tracks preserve input order; callers ensure valid, ordered ranges and keys. Compilation does not replace validation.
Continuous channels interpolate along visible curve windows; gaps use the preceding range's transition easing, and the end holds the final value. Discrete parameters are held, not numerically blended.
FOV endpoint editing accepts spherical H 1..359 degrees or explicit AVM 1..180 degrees, preserving non-boundary keys; held windows require matching endpoints. The old `tan(FOV/4)` coupled API is removed. H/e geometric validity and autozoom belong to compositor; this layer retains only generic movement interpolation and endpoint editing.
Split preprocessing explicitly expands leading holds and gaps so trimming still reproduces the original timing.

Retime defines clip time as `∫ ds/rate(s)` over source, inverted to obtain source offset, supporting step/linear/Bezier.
Rates are limited to 0.01..5; invalid constant rates normalize to 1, while nonfinite curve values/duplicate IDs error.
Curves are stably sorted by source time; the last document point wins at equal times, with endpoint rates extended outside the interval.
Bezier compilation uses a bounded integration index and errors on deterministic-budget exhaustion or nonconvergence, without silently switching approximation paths.
Native code directly owns compiled values; exported handle registries require explicit release. Retime allows at most 256 handles and restricts them to JS's exact-integer range.
Invalid retime handles return `None`; invalid numeric queries on valid handles may return NaN, and must not all be called exceptions.
The movement-handle registry lacks equivalent capacity/exact-integer guards; callers must still pair acquisition and release.

## Native Media Policies

Cache validity requires request/cache time difference strictly below half a frame; nonfinite input is not a hit.
Presentation policy computes sample index after f32 quantization of nonnegative requests; original requests still determine validity.
Track selection validates nonempty identity and index range, retaining opaque codec IDs; second-track `:rear` is only a decoder-session-key convention.

## Dependencies, Callers and Evidence

Depends on `bridge`, serde, num-traits and base64; only the `wasm` feature introduces wasm-bindgen/Tsify.
See [time.rs](src/time.rs) for full public exports and [wasm.rs](../../wasm/src/wasm.rs) for host exports.
Inline tests in [media_time.rs](src/media_time.rs), [frame_rate.rs](src/frame_rate.rs) and [timecode.rs](src/timecode.rs) cover conversions, frame grids and parsing boundaries.
Inline tests in [movement.rs](src/movement.rs) and [retime.rs](src/retime.rs) cover evaluation/curve behavior; [native_media_policy.rs](src/native_media_policy.rs) covers half-frame and track identity.
Issue #52 ran `cargo test -p time --offline` and rebuilt WASM; these are local math/binding evidence, not proof of the full real playback/export matrix or cross-platform timing.
