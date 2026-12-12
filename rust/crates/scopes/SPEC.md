---
id: rust-scopes
type: module-design
status: draft
title: CPU Scope Analysis
parent: rimecut-architecture
---

## Responsibilities and Non-goals

This crate wraps CPU scope analysis in RimeCut-owned types, accepting sampled images and producing directly drawable RGBA images. It remains the legacy/fallback analyzer, not the shared GPU scope kernel now owned by `compositor::scope_gpu`.
It does not own GPU sampling, preview scheduling, Worker communication, canvas UI or color-management policy. In the Web preview path its caller runs only in the existing Render Worker: Main performs no scope analysis. This does not claim the native legacy branch has migrated.

## Public Boundary

- Entry is [`src/scopes.rs`](src/scopes.rs), exporting `ScopeAnalyzer`, configuration, results, errors and `OximediaAnalyzer`.
- Three types are currently supported: `WaveformRgbParade`, `Vectorscope`, `WaveformRgbOverlay`.
- `ScopeAnalyzer: Send + Sync` accepts single frames through `&self`; backend types do not leak upward.
- `ScopeConfig` dimensions describe output images, not source images; default output is 320×320.
- Source input is tightly packed row-major RGBA8; the interface has no stride argument.
- Only the first `width * height * 4` bytes are consumed; trailing bytes are allowed, but this does not support per-row padding.
- GPU readback row alignment and BGRA-to-RGBA conversion must occur before calling this interface.
- `ScopeFrame` owns its byte buffer and carries actual output dimensions/type; output is row-major RGBA8.

## Implementation Invariants

- [`src/backend.rs`](src/backend.rs) drops source alpha in one traversal, converting to the third party's required RGB24.
- Enum mapping exhaustively handles all three types; adding types requires backend mapping and host adaptation updates.
- Analysis postprocessing promotes semitransparent traces to opaque; fully transparent and originally opaque pixels retain their semantics.
- Vectorscope additionally draws target rings and a skin-tone reference line, positioned using third-party drawing geometry.
- Upgrading `oximedia-scopes` requires checking these postprocessing steps, not just type compilation.

## Lifecycle and Dependencies

The analyzer holds only configuration and can be reused per Worker; each analysis creates a third-party analysis object and result buffer.
This crate retains no GPU devices, mapped buffers or cross-frame exposure state; Rust ownership releases results.
Runtime dependencies are `oximedia-scopes` and `thiserror`, not compositor or browsers.
Binding [`../../wasm/src/scopes.rs`](../../wasm/src/scopes.rs) owns legacy tap installation, readback row unpadding/BGRA conversion and release. The Web Render Worker serializes fallback readback/analysis at 160×160 input and at most 5 Hz, rendering subscribed kinds into 320×320 atlas tiles. Analysis/drawing exceeding 12 ms suspends subsequent CPU fallback for that WorkerCompositor instance; this host budget is not a crate-level timing guarantee. The GPU public path bypasses this analyzer and explicit readback entirely.

## Errors and Inspection Entries

- Dimension multiplication overflow returns `Backend`; insufficient source buffer returns `FrameTooSmall` with expected/got/dimensions.
- Third-party analysis failure becomes `Backend(String)`, not fabricated empty-image success.
- [`tests/smoke.rs`](tests/smoke.rs) covers parade, vectorscope, output dimensions, insufficient input and trailing bytes.
- Existing smoke is not full coverage of overlay, per-row padding or real GPU taps.
- Run `cargo test -p scopes` from repository root; this is only a verification entry, not a claim of execution or cross-platform success.
