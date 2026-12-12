---
id: package-provider-panorama-direct
type: module-design
status: draft
title: Direct Panorama Stitching Implementation
parent: rimecut-architecture
depends-on: [package-panorama-contract, package-media-telemetry]
---

# Direct Panorama Stitching Implementation

## Responsibilities and Entries

- See `rimecut-architecture` for global compatibility and GPU ownership rules; this package owns Direct projection shaders and parameter packing.
- `src/index.ts` exports the default module, provider/factory, calibration packing, pose chain, thumbnails and DirectStitcher utilities.
- Current provider ID is `org.rimecut.panorama-direct`, capability `compute.panorama.stitch/v1`.
- `src/adapter.ts` declares only direct mode, supporting stateless main/worker pass orchestration without initRuntime.
- It does not own panorama UI, media sessions or adaptive/intelligent seam solving; these cannot be inferred from the Direct name.

## Projection Contract

- `createCalibration` prefers embedded dual-lens data, then device presets; prestitched media without a device uses equirectangular.
- Supports equirectangular, equidistant, mei and double-sphere, converting calibration into packed data with kind.
- `registerShaders` declares main shader, auxiliary textures and storage requirements; hosts own actual texture upload and execution.
- `buildStitchPasses` errors for unknown calibration kind; `src/panorama-direct-shader.ts` owns parameter/calibration layouts.
- `buildRenderFrame` returns empty passes when stitching is needed but no rear-lens frame exists, without borrowing old rear frames to fabricate pairs.
- Output includes a separate ERP capture-only tap and final viewport pass; ERP display must also refresh the intermediate tap.
- Rolling-shutter corrections are appended after the calibration array, with corresponding axis and offset; copying only the main quaternion and omitting the array is invalid.
- `src/tracking-chain.ts` provides raw/tracking UV and pose-chain transforms, which must match Direct shader sampling order.
- Output contract is `unified-sphere-hfov-erp-avm-bowl`; spherical requests consume H/e. Packing computes horizontal plane scale through Public Rust/WASM; WGSL consumes that scale and e. AVM and ERP retain their mappings; input calibration is unchanged.
- Module main/worker initialization and factory acquire first await `initializePanoramaCameraGeometry`; Worker entry evaluation does not eagerly load WASM. Failure clears the initialization Promise for retry; uninitialized spherical packing explicitly errors.

The intermediate ERP output tap is requested by the active preview scopes. For ERP presentation the main transform publishes the tap directly. For other projections a separate neutral ERP branch runs only while scopes request it.

## Lifecycle and Isolation Boundaries

- `createPanoramaDirectProviderFactory` returns a fallback lease; the main implementation is stateless, acquire initializes shared geometry, and lease release does not destroy host WASM/GPU.
- The module only registers capabilities, with no UI handlers; frameworks obtain implementations through `panorama-contract`.
- `renderPanoramaThumbnail` accepts host renderFrame and uploaded dual textures, caching one HTMLCanvas without creating the main compositor.
- `src/thumbnail/direct-stitcher.ts` is a separate thumbnail utility requesting its own browser GPU device; it is not the shared-device main render path.
- Unsupported initialization returns empty; dispose is idempotent and destroys its own device. Callers own its release responsibility.
- This separate-device path does not prove compliance with the global shared-device goal or support passing opaque textures across devices.

## Dependencies and Verification Entry Points

- Depends on API, `panorama-contract` calibration/output-camera conventions and media telemetry types, not framework UI.
- Framework consumer: `packages/plugin-panorama/src/index.tsx`; Worker consumer: `apps/web/src/lib/headless/worker-panorama-runtime.ts`.
- Tracking consumers include `apps/web/src/lib/tracking/bake-tracking.ts`.
- `src/provider-module.test.ts` covers provider identity, capabilities and factory.
- `src/adapter.test.ts` covers calibration branches, shader declarations, output taps and rolling-shutter packing.
- `src/tracking-chain.test.ts` covers pose-chain/packed-chain consistency and inverse transforms.
- These tests are not actual GPU shader, thumbnail-device or per-platform stitching-quality verification; platform declarations are candidate metadata only.
