---
id: package-provider-web-codec
type: module-design
status: draft
title: Public Web Codec and GPU Baseline
parent: rimecut-architecture
depends-on: [package-api]
---

# Public Web Codec and GPU Baseline

## Responsibilities and Public Entries

- See `rimecut-architecture` for global baseline, compatible-set and fallback rules; this package owns Web codec/GPU candidate declarations.
- `src/index.ts` default-exports `createWebCodecProviderModule(platform)`, not an already-created singleton module.
- Codec provider ID is `org.rimecut.web-codec`, capability `runtime.media.codec/v1`.
- GPU provider ID is `org.rimecut.web-gpu`, capability `runtime.gpu.device/v1`.
- Module getProviders registers both manifest-sourced capabilities and has no UI handlers.
- Hosts wire preview/export pipelines. The keyframe-decoder subpath owns the independent thumbnail sync-packet reader shared by ordinary video and panorama samplers. It submits only one indexed key packet per request, flushes it, returns actual PTS with track rotation/flip, and disposes the WebCodecs reader with its source; it never decodes intervening GOP packets or falls back to exact sampling.
- `./prores` registers the official `@mediabunny/prores` custom decoder for demux/sink consumers and adapts raw ProRes chunks to the existing bounded preview FIFO with TurboRes. ProRes FourCC/profile metadata selects supported planar `VideoFrame` output formats; source PTS, visible rectangle and color metadata survive conversion. Both entry points share TurboRes WASM CPU decode and close frame/decoder resources on reset, disposal and failure.

## Declaration Contracts and Compatibility

- `buildWebCodecBackend(platform)` returns `CodecBackendExtension` with `id: "web"`, `providerId: "org.rimecut.web-codec"`, `gpuProviderId: "org.rimecut.web-gpu"`, and `binding: "web"`, using the public codec API version.
- `capabilities` returns `protocolVersion: 4` plus `protocol: { major: 4, minor: 1, capabilities: [...] }`, the supplied platform, and identifies WebCodecs plus TurboRes CPU/WASM for the public ProRes fallback.
- decode declares h264/hevc/ProRes only on the Public Web fallback capability descriptor, dual tracks and gpuInterop none; it must not be described as native GPU decode-handle interoperability. Premium platform-native capability descriptors retain their platform-specific hardware set.
- Web sources are file only; other hosts also declare native-path, app-container-path and content-uri, with actual reading dependent on host adaptation.
- encode declares h264/hevc, mp4, audioMux and gpuInput; no codec-support probe runs here.
- Thus available:true is static candidate metadata, not a measurement of availability for a specific browser, codec profile or real media.
- Codec factory compatibility is codecHandle:webcodecs-videoframe and gpuBinding:web.
- GPU factory compatibility is gpuBinding:web with implementation null, meaning the host owns the actual device.
- Factory and module registration entries in `src/index.ts` must preserve both stable identities, not merge IDs because package names are similar.

## Lifecycle and Failure Ownership

- `createWebCodecProviderFactory(platform)` and `createWebGpuProviderFactory()` create fallback factories.
- acquire returns the corresponding descriptor and implementation; activate/drain/deactivate/dispose currently do no additional work.
- Empty lifecycle hooks only mean this package owns no concrete media/device resources; host-pipeline release must not be omitted.
- This package has no Worker or UI initialization hook of its own; hosts create declarations and wire actual implementations on main thread/Worker respectively.
- Unsupported codecs, GPU initialization and frame-release errors must be diagnosed in actual host services, not assumed successful from these declarations.

## Dependencies, Consumers and Evidence

The ProRes adapter tests cover standard FourCC support, ProRes RAW rejection and TurboRes decoder capability independent of native WebCodecs support.

- Depends on `@rimecut/api` capability, codec backend and headless RuntimeProviderFactory contracts.
- Baseline candidate loading: `apps/web/src/lib/plugins/loader.ts`.
- Worker factory wiring: `apps/web/src/lib/headless/worker-host-engine.ts`.
- Default pins are owned by `packages/api/src/default-provider-set.ts`; this package does not replace project selection state.
- `src/index.test.ts` covers lease interfaces, Web binding pairing, atomic catalog resolution and default GPU pin.
- `apps/web/src/lib/plugins/__tests__/codec-service-selection.test.ts` covers the host codec-selection seam.
- The descriptor's web/desktop/mobile platform list is only a candidate declaration; these tests do not prove real codec, export or GPU availability on those platforms.
