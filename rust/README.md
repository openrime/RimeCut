# rust/

Shared Rust crates that power RimeCut across platforms (web via WASM, desktop natively).

This is a contributor guide, not the cross-module boundary contract. Read the
[repository rules](../AGENTS.md), especially the Rust and crate-ownership rules,
and the [architecture spec](../ARCHITECTURE.md). Module contracts live in adjacent
`SPEC.md` files, including the [bridge spec](crates/bridge/SPEC.md) and
[WASM boundary spec](wasm/SPEC.md); these reconstructed specs remain drafts pending review.

<a id="adding-a-new-crate"></a>

## Extending the core

Extend the existing crate that owns the invariant. Creating a new crate requires
an explicit architecture decision; placing it under `rust/crates/` is not sufficient.
Desktop consumers use the crates directly as Cargo dependencies. The public Web
entry point is [`wasm/src/wasm.rs`](wasm/src/wasm.rs).

## How `#[export]` works

The [`bridge` proc macro](crates/bridge/src/bridge.rs) supports functions and
constants. Functions may have zero or one typed parameter; multiple positional
parameters are rejected even without the `wasm` feature. Existing exports use a
single options struct, for example [`round_to_frame`](crates/time/src/media_time.rs).
The macro counts parameters but does not validate their ABI or generate options types.

For functions, the original definition is retained. Enabling the consuming crate's
`wasm` feature adds a `wasm_bindgen` attribute with a camelCase JavaScript name.
The consuming crate owns its feature, `wasm-bindgen` dependency and compatible
argument/return types. Constants retain their Rust definition and gain a
WASM-only getter returning the value as `f64`; this is not a JavaScript constant
declaration. See the [bridge spec](crates/bridge/SPEC.md) for the export contract.

## Testing

From the repository root, select the affected crate:

```bash
cargo test -p <crate>
```

This is a verification entry point, not a result recorded by this guide. Native
crate tests do not validate generated WASM bindings or browser/GPU behavior.
