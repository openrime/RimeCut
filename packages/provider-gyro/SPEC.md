---
id: package-provider-gyro
type: module-design
status: draft
title: Public Gyro Fusion and Filtering Implementation
parent: rimecut-architecture
depends-on: [package-gyro-contract, package-gyro-engine-wasm]
---

# Public Gyro Fusion and Filtering Implementation

## Responsibilities and Identity

- See `rimecut-architecture` for global capability-selection boundaries; this package wraps the public gyro engine as capability implementations.
- `src/index.ts` exports the default module, `gyroProviderModule`, fusion/filter implementations, method catalog and runtime factories.
- Current canonical identity is `org.rimecut.gyro`, publishing both `compute.gyro.fusion/v1` and `compute.gyro.filter/v1`.
- The module has no UI handlers; stabilization parameters, coordinate bases and render orchestration belong to `plugin-gyro-stabilizer`.
- Algorithms and WASM payloads belong to `gyro-engine-wasm`; this package does not duplicate filtering/fusion mathematics.

## Method and Call Contracts

- Both capabilities share the same `PUBLIC_GYRO_METHOD_CATALOG` so frameworks can identify paired implementations.
- The public catalog declares only offline: gyro fusion and IIR Smoothing (default) and Fixed smoothing for flat and panoramic media.
- The catalog maps method strings, numeric engine methods and scopes; undeclared numeric methods are rejected before WASM.
- integrate accepts opaque sourceInfo, but this implementation requires GyroMetadata containing IMU/quaternions/current orientation.
- Missing orientation data errors; success returns GyroPoseSession with assetId, source-coordinate identity and opaque payload.
- reintegrate, parameter updates, smoothing, correction, rolling shutter, source orientation and sync estimation delegate to the engine through sessions.
- Query times are microseconds; results may be empty without available orientation, so correction on every query must not be assumed.

## Sessions and Release

- `createGyroProviderFactories` creates one fallback descriptor each for fusion/filter.
- An acquired fusion lease prefixes assets with sessionId and tracks its created pose sessions, without sharing a process-wide engine-state table.
- The matching filter lease rejects sessions created in another sessionId scope to prevent cross-scope use.
- Explicit release removes handles from the lease tracking set and frees engine payloads.
- Release nulls the payload; reuse explicitly errors, and repeated release does not free again.
- Fusion lease dispose frees all outstanding handles; filter leases do not own their destruction.
- activate, drain and deactivate currently do no additional work; the module itself does not automatically track sessions created by directly exported implementations.

## Dependencies and Evidence

- Depends on `@rimecut/api`, `gyro-contract` and public session interfaces in `gyro-engine-wasm`.
- UI consumers: `packages/plugin-gyro-stabilizer/src/runtime-services.ts`, `pose-sessions.ts`.
- See `apps/web/src/lib/headless/worker-host-engine.ts` for Worker factory consumption and `worker-adapter.ts` for paired injection.
- `src/index.test.ts` covers identity, dual capabilities, factories and public-method rejection.
- `src/__tests__/session-lifecycle.test.ts` loads the engine through asset services and covers repeated creation/release and invalid handles.
- The descriptor's six-platform list is a declaration, not evidence that these tests ran on all six platforms.
- Real media, asynchronous switching and host-specific WASM behavior require additional execution verification; this specification does not expand existing evidence scope.
