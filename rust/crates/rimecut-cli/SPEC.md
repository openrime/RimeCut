---
id: rust-rimecut-cli
type: module-design
status: draft
title: Command-Line and NDJSON Host
parent: rimecut-architecture
depends-on: [rust-rimecut-headless, rust-rimecut-timeline, rust-compositor, rust-gpu]
---

## Responsibilities and Non-goals

This crate is the public Rust core's command-line host, providing one-shot commands and long-running NDJSON serve modes.
It does not create separate timeline algorithms, project-revision authority or AI-agent loops; editing and commits delegate to timeline and headless respectively.
The public process entry is [`src/main.rs`](src/main.rs), which delegates parsing and dispatch to [`src/lib.rs`](src/lib.rs). Downstream hosts can flatten the public `Command` with clap and call `run(Command)`; they do not copy the command handlers. Public contains no dependency on proprietary extensions. Method discovery exports the public table and its version so downstream discovery can append separately versioned, owned commands.

## Two Protocol Boundaries

- One-shot commands include methods, probe, inspect, render and export; each exits after its work without retaining sessions across calls.
- Serve retains sessions, document mirrors, history, command journals and reusable renderers in one process; the entire CLI cannot be called stateless.
- One-shot successes output JSON; serve stdin/stdout use NDJSON, one JSON object per line.
- Serve echoes request id and separates error responses from diagnostics; malformed requests receive responses and processing continues rather than exiting for one bad request.
- Stdout carries only machine results/protocol; diagnostics go to stderr. PNG/video go to target files, not JSON byte arrays.
- `session.open`/`session.close` manage sessions; the method table is not a complete enumeration of lifecycle entries.
- The method table and serve protocol are versioned separately; observable method/envelope changes must update actual discovery interfaces too.

## Session and Editing Invariants

[`src/serve.rs`](src/serve.rs) opens public headless sessions through `create_timeline_engine`.
`project.apply`, `edit.execute`, history and fine-grained convenience methods ultimately use core commands, not direct mirror mutations posing as commits.
Revision preconditions, idempotency and revision hashes are engine-owned; CLI only builds envelopes, synchronizes mirrors and records audit information.
Idempotent acknowledgments may refer to old revisions; mirrors must resynchronize from live snapshots, not overwrite current state with cached acknowledgments.
`.rimp` bundles and existing bare-document input share the headless file parser; future schemas return structured engine-error JSON before decoding. Inspect reports media resolved/missing, and structural reading does not require media online. Media sources prefer versioned source; old metadata.locator is only compatibility for existing bare-document reads. Native single-frame rendering explicitly errors without a video-decoding provider, no longer fabricating success with placeholder textures. Render/export media-source errors include mediaId and locator (marked absent when unsaved); failures output no success JSON or placeholder output.

Saved data is the project document, not active devices/textures; project I/O is in [`src/scene_io.rs`](src/scene_io.rs).

## Media, Render and Export Lifecycle

- [`src/probe.rs`](src/probe.rs) provides media information; recognition does not imply current render paths can decode every recognized format.
- [`src/render.rs`](src/render.rs) normalizes portable `ProjectDocument.media` entries into coded-axis `SceneFrameMedia` via `SceneFrameMedia::from_portable_metadata` (swapping quarter-turn `90°`/`270°` display dimensions when `dimensionSpace != Some("coded")` and normalizing `rotation` modulo `360°`), calls public `build_scene_frame`, uploads textures, executes compositor and writes PNG output.
- Serve creates a renderer on first render and reuses devices/pipelines thereafter; it must not reinitialize the GPU stack per frame.
- Media registration and reference validation belong to session boundaries; readable paths do not prove provider/decoding capabilities.
- [`src/export_host.rs`](src/export_host.rs) executes video export through a browser-engine worker in an offscreen WebView.
- [`src/export_server.rs`](src/export_server.rs) owns the export-host service boundary. Build-time `RIMECUT_CLI_EXPORT_BUNDLE` optionally embeds the selected export directory as exact bundle-relative byte assets; missing required index/JS/WASM fails compilation, and symlinks are rejected. Embedded builds serve assets directly on loopback with no extraction or cwd dependency. `--bundle` remains an explicit filesystem override; builds without embedded assets retain `dist/cli-export`. Traversal is rejected in either path. WebView2 and encoding availability remain OS/environment prerequisites, not redistributed sidecars or a guarantee that every machine can encode.
- Serve export.start/export.cancel are long-running task paths, not one-shot-only export support.
- Currently session.close clears CLI session holders and EOF exits the read loop; this does not prove explicit engine disposal or draining of all exports.
- The host separately manages files, renderers, WebViews and export cancellation; the core does not automatically perform these cleanups for CLI.

## Dependencies and Errors

Directly depends on headless, timeline, compositor, gpu, time, clap, image and WebView-host libraries; see [`Cargo.toml`](Cargo.toml).
[`src/error.rs`](src/error.rs) fixes one-shot exit codes: 0 success, 2–7 distinguish project I/O, document, timeline, GPU, render and output.
Unclassified engine errors use 60, internal errors 70; not every engine code has an individual exit-code mapping.
Serve uses structured error responses; one-shot exit codes are not the per-request result protocol.

## Actual Verification Entries

- `src/methods.rs` unit tests check discovery-table serialization/name uniqueness; `src/error.rs` checks exit codes and render mappings.
- `src/serve.rs` unit tests check commands, mirrors and history; [`tests/serve_process.rs`](tests/serve_process.rs) launches real subprocesses to check interactions/resource boundaries.
- From the root, run `cargo test -p rimecut-cli`, or `cargo run -p rimecut-cli -- methods` to inspect the actual entry.
- `tests/serve_process.rs` uses headless-serialized `.rimp` and actual PNGs to verify real-process pixels, inspect and render/export errors after source deletion, and native video failure without placeholders; this does not prove WebView encoding or other-platform compatibility.
