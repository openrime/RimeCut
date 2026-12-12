---
id: package-gyro-contract
type: module-design
status: draft
title: Gyro Algorithms and Stabilization Session Contracts
parent: rimecut-architecture
depends-on: [package-api]
---

# Gyro Algorithm and Stabilization Session Contracts

## Responsibilities and Boundaries

This draft owns public semantics for fusion and filtering capabilities and method selection; it does not implement IMU integration, smoothing, telemetry storage, shaders or UI. [rimecut-architecture](../../ARCHITECTURE.md) owns cross-module selection and resource compatibility rules.

`src/index.ts` extends the `@rimecut/api` CapabilityMap with `compute.gyro.fusion/v1` and `compute.gyro.filter/v1`; frameworks and providers both depend on this package, without introducing a concrete engine through a reverse dependency.

## Method and Session Invariants

- The provider catalog defines method strings, numeric WASM IDs, parameter packing and labels. Algorithm lists in old comments are not support commitments for every implementation.
- Default selection first restricts mode, then the smoothing flat/panorama scope; it tries the request, mode default and first available method in order. An empty catalog may still return a default ID, so resolution is not executability validation.
- A catalog may take over selection and conversion; default conversion updates only one field and returns a new selection without writing saved project values.
- `GyroFusionInput` carries only assetId and opaque sourceInfo; the provider retrieves samples from its bound storage. Do not assume sourceInfo has a unified versioned schema.
- The caller owns the `integrate → use → release` lifecycle; only the creating provider interprets the payload, which must not be read or reused after release.
- A filter must consume a fusion session from the same compatible ProviderSet; matching assetId or session.id alone does not prove cross-implementation compatibility.
- Correction quaternion order is WXYZ; source orientation and stabilization correction are different quantities. An unknown sourceFrame must not be labeled as a known coordinate system.
- Timestamp inputs use microseconds; readout/exposure/sync parameters use milliseconds. Flat packed transforms are not used for panorama.

## Resources and Failures

This package creates no WASM, Worker or GPU resources and does not unify provider exception types. Missing current orientation/transforms are represented by `undefined`; implementations should diagnose unsupported methods, missing samples and released sessions rather than fabricate identity orientations.

`prepareFrame`, sync estimation and time-origin reads are optional capabilities whose absence consumers must handle; type declarations do not prove online-mode or shared-instance concurrency safety.

## Inspection and Verification Entry Points

- `src/index.test.ts`: catalog fallback, mode filtering, provider hooks and default selection conversion; the session portion is only a structural example and does not prove resource isolation.
- `../provider-gyro/src/index.ts`: actual catalog, independent session payloads, method rejection, release and lease wiring.
- `../gyro-engine-wasm/src/engine/stabilizer-session.ts`: sample loading, correction reads and concrete release.

Run `bun test packages/gyro-contract/src/index.test.ts` for contract regression. These entry points do not make this draft a conclusion about product effectiveness, real media or platform verification.
