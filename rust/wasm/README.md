# rimecut-wasm

Shared video editor logic compiled to WebAssembly for RimeCut's Web consumers.

This guide covers source layout and local setup. The adjacent [WASM boundary
spec](SPEC.md) describes ownership, conversion and lifecycle contracts; the
[architecture spec](../../ARCHITECTURE.md) and [repository rules](../../AGENTS.md)
define cross-module constraints. Reconstructed specs remain drafts pending review.

<a id="source"></a>
<a id="usage"></a>

## Source and API

This directory contains the source crate, not just compiled output.
[`Cargo.toml`](Cargo.toml) selects [`src/wasm.rs`](src/wasm.rs) as the public
wasm-bindgen entry point. Core functions are implemented under
[`rust/crates/`](../crates/).

Use the TypeScript definitions generated at `pkg/rimecut_wasm.d.ts` by a local
build to check the actual binding signatures. That file and the rest of `pkg/`
are generated output; do not edit them directly. For time helpers, consult the
source options types in [`media_time.rs`](../crates/time/src/media_time.rs) and
[`timecode.rs`](../crates/time/src/timecode.rs), rather than assuming positional
arguments or a `{ ticks }` input shape.

<a id="install"></a>

## Local development

The [root manifest](../../package.json), [Web manifest](../../apps/web/package.json)
and [Tauri manifest](../../apps/tauri/package.json) already depend on the local
`rust/wasm/pkg` directory through `file:` dependencies. No `bun link` override is
needed. Follow the [root setup guide](../../README.md) for prerequisites, then run
from the repository root:

```bash
bun run build:wasm
```

The [build script](../../scripts/build-wasm.mjs) generates the bundler-target
package and refreshes the installed local package when `node_modules` exists,
using the pinned Bun installer with `--frozen-lockfile`.

To rebuild on source changes (requires `cargo watch`):

```bash
bun run dev:wasm
```

These are setup commands, not validation results. A successful build alone does
not verify browser bindings, real media rendering or GPU resource disposal.
