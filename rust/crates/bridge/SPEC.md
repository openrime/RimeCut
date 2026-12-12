---
id: rust-bridge
type: module-design
status: draft
title: Compile-Time WASM Export Macro
parent: rimecut-architecture
---

# Compile-Time WASM Export Macro

## Purpose and Boundaries

This crate is a `proc-macro` providing `#[bridge::export]`, not runtime IPC, message routing or a resource bridge.
It standardizes optional WASM export forms for ordinary Rust functions/constants; business semantics remain with the crate using the macro.
See [rimecut-architecture](../../../ARCHITECTURE.md) for cross-layer bindings, generated artifacts and host rules; they are not repeated here.

## Export Contract

- The attribute accepts only `fn` and `const`; other items produce compile errors.
- Functions may have zero or one typed parameter; more than one errors, requiring callers to wrap arguments in an options struct.
- The macro only counts parameters; it does not verify the sole parameter is actually a struct or validate its serialization/ABI capabilities.
- The original function definition is retained; when the consumer's `wasm` feature is enabled, a `wasm_bindgen` attribute is added.
- The JavaScript name converts underscores in the Rust function name to camelCase; only ASCII uppercasing is applied to the character after an underscore.
- Attribute arguments currently do not participate in expansion and do not form a configurable export policy.
- The original constant is retained; the WASM branch additionally generates a public getter named `__const_<lowercase name>`.
- The getter's JS name remains the original constant name and returns `constant as f64`; it is not a JS constant declaration.
- Rust compilation checks numeric convertibility; the macro does not guarantee every integer remains exact when represented as f64.
- Getter name conflicts and invalid wasm-bindgen signatures are still diagnosed by downstream compilation; the macro does not create an independent runtime error mechanism.

## Dependencies and Ownership

Compile dependencies are only `syn` and `quote`; there is no GPU, application or host-runtime dependency.
`wasm_bindgen` is referenced by an absolute path in expansion, with dependency and feature declared by the consumer.
The macro generates no options types, Tsify derives or TypeScript files, and manages no WASM instance lifecycle.
Consumers must keep export names stable and inspect actual generated bindings; this module promises no automatic cross-version ABI compatibility.

## Inspection and Evidence

- [Cargo.toml](Cargo.toml) specifies `proc-macro = true` and a non-default library entry.
- [bridge.rs](src/bridge.rs) contains the full expansion contract and `snake_to_camel` unit test.
- [time/media_time.rs](../time/src/media_time.rs) shows actual use of a constant getter and single-options-parameter function.
- [time/movement.rs](../time/src/movement.rs) shows return values, options and business types remain caller-owned.
- [Public WASM entry](../../wasm/src/wasm.rs) exports time capabilities via `pub use time::*`; the macro does not provide runtime functionality.

The name-conversion unit test proves only the listed string behavior, not macro compile-failure cases or browser ABI verification.
This work only reconstructed documentation; `cargo test -p bridge`, WASM builds and generated-binding checks were not run.
