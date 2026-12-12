---
id: package-rimeflow-nn-base
type: module-design
status: draft
title: Neutral Neural-Network Data Contracts
parent: rimecut-architecture
---

# Neutral Neural-Network Data Contracts

## Responsibilities and Boundaries

This package is a Rust data contract, not an inference engine or model registry.
Model/runtime/adapter ownership follows `rimecut-architecture` and is not redefined here.
It supplies a serializable common language for model identity, named tensor descriptions and runtime compatibility metadata.
It does not own weight downloads, shape inference, device selection, sessions, preprocessing, inference or UI.

## Data Invariants

- The capability constant is fixed at `runtime.nn.inference/v1`; these are not the v2 CPU executor type definitions.
- Data types serialize as snake_case; currently f32, i32, i64 and u8 are represented.
- Struct fields serialize as camelCase; model identity and version are separate.
- Tensor dimensions use `Vec<usize>`, not symbolic axes or dynamic-dimension strings.
- Inputs/outputs retain ordered descriptions and their respective names; no default tensors are automatically supplied.
- runtime, platform and inputContract are string metadata, not proof of a passed compatibility probe.
- Rust type expressiveness does not mean every executor supports the same dtype; in particular, v2 i64 support cannot be inferred.

## Validation, Errors and Resources

This package contains only value objects and constants, with no devices, files, caches or releasable handles.
Constructing structs does not validate empty names, zero dimensions, duplicate names or model-version validity.
There is no dedicated inference/result/error protocol or tensor-data length validation.
Deserialization is constrained by serde types; consuming boundaries own semantic validation and diagnosable errors.
Successful deserialization must not be treated as proof that a model is executable or a provider available.

## Actual Wiring

The confirmed production dependency is the WebONNX Rust crate; its `src/lib.rs` re-exports some contracts.
The current YOLO operator directly defines shape constants; this does not justify claiming it constructs ModelContract.
MobileSAM uses a TypeScript profile and is not a confirmed consumer of this Rust contract either.
Future consumer relationships in design documents must not be described as existing runtime chains.

## Evidence and Verification Entry Points

Paths below are relative to this file's directory:

- `src/lib.rs`: full data contracts, serde naming and serialization unit tests.
- `Cargo.toml`, `package.json`: Rust crate and publication boundaries; no TS executor exports.
- `LICENSE`: Apache-2.0 declaration for this package's code, not a license grant for external model weights.
- `../provider-rimeflow-webonnx-base/rust/rimeflow-webonnx-base/src/lib.rs`: actual re-exports.
- `../provider-rimeflow-webonnx-base/rust/rimeflow-webonnx-base/Cargo.toml`: local dependency.
- `../api/src/capability.ts`: TS v1/v2 contracts have a separate owner and must not be conflated with mirrors of Rust types.

From repository root, run `cargo test -p rimeflow-nn-base` to verify existing serialization assertions.
These assertions do not cover complete JSON roundtrips, every field's naming or runtime compatibility.
This specification reconstruction inspected source only; pure-data tests do not replace real inference verification.
