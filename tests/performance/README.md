# Video performance regression

This suite measures the current source commit through RimeCut shared Web editor on a Windows amd64 performance runner. Product source and UI automation suites are unchanged. Runner scheduling and private media fixture access are configured outside this public repository.

## Workload

| Case | Source | Output | Frame rate |
|---|---|---|---|
| normal | pinned `normal.mp4`, HEVC 4096×3072 | MP4/H.264 4096×3072 + AAC | 60000/1001 |
| panorama | pinned `panorama.insv`, two HEVC 2880×2880 streams | direct stitch, 3840×1920 ERP + AAC | 30000/1001 |

The original files stay in Generic Package Registry; file size, SHA-256, stream layout and rational frame rate are checked before use. They are never transcoded or committed to Git.

For each source, two Preview rounds start at source time 0. Each warms up for 2 wall-clock seconds and records 5 seconds, then stops. The original source duration remains on the Preview timeline; the suite does not play the entire file. Each case then exports only `[0,7s)` once through the existing export path. The seven-second contract contains 420 normal output frames and 210 panorama frames, including the frame at the end boundary. Independent `ffprobe -count_frames` checks H.264, AAC, exact dimensions/rate/frame count and duration within one frame. Unsupported configurations fail; the driver does not silently lower resolution, change codec, skip a case, or manufacture FPS.

Project setup and the seven-second export range use the Session-backed
`TimelineManager.updateElementTrim()` intent with `ripplePolicy: "leave"`.
Gyro and panorama parameters are committed separately through the existing
parameter-only update path; mixed timing/trim/parameter patches are rejected.

## Measurements

A Vite plugin in `tests/performance/` instruments the existing semantic tick sites only for this test build. Production files and production build configuration are not edited.

- rAF: callbacks in the application’s rAF sampler.
- Preview: successful redraw events at the existing Preview sampler sites.
- Decoder: real primary-track decoder output; dual-stream INSV counts logical primary frames once, not both streams summed.
- Compositor: real compositor dispatch at the existing sampler sites; fingerprint-cache skips are not dispatches.

Workers buffer bounded epoch timestamps locally and send one batch at the end; the observer does not send an IPC message for every frame. Main and Worker measurements use the same epoch window. Evidence contains raw counters, one-second buckets, rAF intervals/P95, playback advance, actual elapsed time and stable environment identity. Zero counters remain zero; missing counters, capture errors and invalid windows do not become passing evidence. Export FPS is independently counted output frames divided by actual job wall time, including initialization, encoding, audio and finalization but excluding output copying/hash/probing.

## Baselines and Runner identity

The first official baseline must come from the designated performance runner, not developer-workstation measurements or source constants. Each runner configuration maintains its own baseline.

Evidence records Runner ID, manager system ID, a SHA-256 fingerprint of Windows MachineGuid, browser/version, GPU/driver, viewport/DPR and source commit. Manager system ID is resolved from the authenticated current GitLab job and checked against the actual job and Runner. The raw Windows MachineGuid is never published; BIOS/board serial availability is not a prerequisite. A changed Runner, system ID or machine fingerprint returns `incomparable`; it never silently refreshes or merges a baseline.

Calibration runs exactly three complete valid samples of the same commit, asset, configuration and environment. Baselines use per-round arithmetic means independently for all four FPS metrics, playback ratio and P95 interval, and the arithmetic mean of the three Export FPS values (not total frames divided by total elapsed time). Sample ranges and relative spread are retained as diagnostics only; fluctuations never invalidate an otherwise valid calibration. Missing/corrupt samples, failed exports and incompatible identities still fail. A greater-than-25% decrease in rAF, Preview, Decoder, Compositor or Export FPS is a regression; exactly 25% passes. Playback ratio retains its greater-than-10% decrease rule; rAF P95 still requires both greater-than-20% and greater-than-2ms growth. Raw maximum intervals and other diagnostics are retained.

## CI artifacts

The independent Windows GUI job builds the performance-only Web host from the same commit’s verified WASM/plugin artifacts, then runs headed Chrome and the real local files serially. It does not add specs to the existing `tests/ui_automation/specs/**/*.test.ts` discovery.

Its `needs` graph waits only for `build-wasm` and `build-plugins`; desktop
packaging and ordinary E2E jobs do not gate performance execution. A retry
uses that job's original commit, so driver migrations require a new pipeline.

Results are uploaded under `performance-results/<job-id>/`:

- `performance-plan-*.json`: exact source/config/Runner/asset contract;
- `performance-evidence-*.json`: individual raw runs;
- `normal-preview.json`, `panorama-preview.json`: completed Preview stages even if Export fails;
- exported MP4 and independent ffprobe JSON;
- screenshots/JSON on failure;
- `normal-baseline-<identity-hash>.json`, `panorama-baseline-<identity-hash>.json` only after valid stable calibration;
- `baseline-summary.json`: the actual Runner FPS values and identities.

Ordinary MR CI success without this artifact is not a performance baseline. No local smoke output is an official baseline. Missing/failed Export or incomplete measurements prevent baseline creation and merge acceptance.

## Commands

Run from the repository root. Install only the existing pinned UI dependencies if absent:

```powershell
bun install --cwd tests/ui_automation --frozen-lockfile
bun test tests/performance/
bun scripts/performance/assets.mjs verify --normal <normal.mp4> --panorama <panorama.insv> --output-dir <external-results>
```

The configured Windows performance runner invokes:

```powershell
node scripts/performance/ci-run.mjs
```

`RIMECUT_PERFORMANCE_MODE=calibrate` is the explicitly selected first-baseline job mode: three valid samples produce reviewable baseline artifacts. Once those real Runner baselines are reviewed and stored under `tests/performance/baselines/`, the job switches to `check`. Check mode runs one two-Preview/one-Export sample, loads the matching machine’s immutable baseline, and fails on missing baseline, regression, invalid evidence or incomparable environment. It never generates or refreshes a baseline automatically.

For diagnostic smoke on a non-Runner, create an explicitly labelled smoke plan and invoke `browser-driver.mjs --plan <plan.json> --evidence <external-results>/evidence.json`. `RIMECUT_CHROME_BINARY`, `RIMECUT_CHROMEDRIVER`, or `RIMECUT_WEBDRIVER_URL` may select an existing headed Chrome/driver. Official CI defaults to a fixed Chrome-for-Testing version; never compare a changed browser version against the old environment silently. Headless measurement is rejected.

Case failure JSON retains the first 100 browser errors in that case, including realm and stack traces; driver-level diagnostics retain the latest 100 errors. A panic, GPU error or preview render failure aborts the active warmup/measurement and stops observation/playback before another preview round or export begins. Its original cause remains the failure reason. Valid measurement windows, export requirements and regression thresholds are unchanged.

Chrome for Testing and ChromeDriver 152.0.7977.75 are provisioned by the configured runner alongside test media. CI verifies each archive size and SHA-256 before reuse; a missing or invalid cache entry is fetched from the runtime-configured asset registry. The registry endpoint and credentials are runtime configuration and are not stored in this public repository. No Google download fallback is used. Archives are cached beside the videos under %LOCALAPPDATA%\rimecut-performance-fixtures\issue-26-v1; RIMECUT_PERFORMANCE_ASSET_DIR can select a separate browser cache. Preparation reuses an installed binary only after checking its exact version. It never replaces an installed browser directory that may still be in use; a missing or mismatched installation is extracted to a temporary directory and published to a fresh path. Each job gets a distinct ChromeDriver port. Windows Chrome is inspected through file version metadata, not chrome.exe --version, which can launch a browser and lock the temporary installation.

Baseline creation is explicit and immutable. `--config` accepts a saved plan with `evidenceContracts`; each input evidence file is rooted at `{normal,panorama}`:

```powershell
bun scripts/performance/baseline.mjs create --case normal --config <plan.json> --runs <run1.json,run2.json,run3.json> --output <external-results>/normal-baseline.json
bun scripts/performance/baseline.mjs compare --case normal --config <plan.json> --baseline <normal-baseline.json> --run <later-run.json>
```

Use `--case panorama` for its independent baseline. Without `--output`, creation names the file using the case and a hash of the Runner identity. Existing files are not overwritten. Comparison is read-only and exits nonzero for `regression`, `invalid`, or `incomparable`. Credentials are not included in plans/evidence, output URLs or measurement-child environments. Only the CI setup process uses its short-lived job credential for private-registry access.

The short-window case does not certify long-duration memory growth, long seeks, thermal throttling, native Tauri paths or other operating systems.
