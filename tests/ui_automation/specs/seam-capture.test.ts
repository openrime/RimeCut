import { registerActualMediaCaptureSuite } from "../helpers/actual-media-capture";

/**
 * Actual-frame capture for real dual-fisheye media.
 *
 * The suite imports the fixture itself (native-path E2E transport), pins the
 * UI locale, applies `SEAM_MODES` (default Direct -> Adaptive -> Direct), and
 * writes per-frame PNGs plus pixel/solver evidence into `SEAM_OUTPUT_DIR`.
 *
 * Required env:
 * - `SEAM_FIXTURE`              absolute `.insv`/`.mp4` path (or a name inside
 *                               the app's `RIMECUT_E2E_FIXTURES`)
 * - `SEAM_DURATION_SECONDS`     probed media duration
 * Optional env:
 * - `SEAM_MODES`, `SEAM_FRAME_COUNT`, `SEAM_INDICES`, `SEAM_FPS`,
 *   `SEAM_LABEL`, `SEAM_OUTPUT_DIR`, `SEAM_LOCALE`,
 *   `SEAM_REQUIRE_ADAPTIVE_EVIDENCE`
 *
 * Run it with `tests/ui_automation/run-actual-media-ab.ps1`.
 */
registerActualMediaCaptureSuite({
	suiteTitle: "Actual real-media stitch capture",
	defaultLabel: "seam-capture",
});
