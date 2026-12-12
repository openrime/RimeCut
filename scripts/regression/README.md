# Phase 0 regression harness

Pure-library primitives for the Phase 0 fixture pipeline
(the archived Phase 0 design §14.1.1). Every module is dependency-free,
data-in / data-out; the actual asset drop and driver script are
tracked separately and blocked on fixture delivery.

## Modules

| File | Metric | Contract |
| --- | --- | --- |
| `frame-quality.ts` | Per-frame PSNR + SSIM (Rec. 601 luma) | `Uint8Array` RGB in, `number` out; identity → +∞ / 1 |
| `quaternion-drift.ts` | Angular error mean / p95 / max between two quaternion sequences | `[w,x,y,z]` unit quaternions; antipodal-equivalent |
| `project-round-trip.ts` | Structural project-doc equality with `updatedAt` / `commandHistory` ignored | Data-only diff report, capped at `maxDiffs` |
| `provider-parity.ts` | Tracking snapshot and panorama base-pass comparison | Data-only old/new snapshots; numeric tolerance; optional frame-backend metadata excluded |

`provider-parity.ts` deliberately does not load media, invoke WASM/native code, or import
the Premium workspace. Public and Premium runners can emit the shared snapshot shapes,
then use these comparators; a comparator pass is not evidence that either runtime
provider produces equivalent output until the same real fixture has been exercised.

`index.ts` re-exports every public helper. All are covered by
`__tests__/*.test.ts`; run with `bun test scripts/regression`.

## Consuming these from a runner

When the frozen regression fixtures are available, the driver script should:

1. Decode the reference render (`ffmpeg -f rawvideo -pix_fmt rgb24 …`) into a
   `Uint8Array` per frame, hand pairs of frames to `psnrForRgb` /
   `computeSsimLuma`, and assert on per-plugin thresholds.
2. Load the reference gyro correction sequence + the candidate provider
   output, hand them to `compareQuaternionSequences`, and assert
   `.p95 < <plugin-specific>` (see the archived Phase 0 design §14.1.4).
3. Save the fixture project, reload it through the loader, and feed both
   snapshots to `compareProjectRoundTrip`; any `equal: false` is a Phase 0
   regression.

The threshold table + fixture asset paths land alongside the fixture-asset
drop and are intentionally not committed here.
## Asset manifest probe

The checked-in manifest records content-addressed metadata only; large
media files remain outside Git. Set `RIMECUT_FIXTURE_ROOT` to a directory
containing the referenced files, then run:

```bash
RIMECUT_FIXTURE_ROOT=/path/to/data/gpmf bun scripts/regression/probe-assets.ts
```

The probe validates file size, SHA-256, container format, stream count,
codec where present, dimensions where present, frame rate, frame count
where present, and duration. A missing or changed asset fails before any
WebGPU-dependent baseline runner starts.

The current manifest contains two Insta360 dual-track INSV panorama
fixtures, one GoPro Max equirectangular/GPMD fixture, one DJI Action4
DJMD/DBGI telemetry fixture, and one GoPro Hero11 GPMD telemetry fixture.
Panorama pixel baselines, gyro correction sequences, tracking outputs,
and project snapshots remain separate artifacts captured after the
complete provider wiring is manually exercised in Tauri.
