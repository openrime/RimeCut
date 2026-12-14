import { registerActualMediaCaptureSuite } from "../helpers/actual-media-capture";

/**
 * Direct -> Feature Points -> Direct A/B capture against real dual-fisheye media.
 *
 * Excluded by default through `DEFAULT_E2E_EXCLUDES` (`./specs/adaptive-*.test.ts`)
 * because it needs a native host, a real fixture, and several minutes of GPU
 * work. Select it explicitly:
 *
 *   RIMECUT_E2E_SPECS="./specs/adaptive-real-media-ab.test.ts" \
 *   SEAM_FIXTURE="<path to .insv>" \
 *   SEAM_DURATION_SECONDS="<probed duration>" \
 *   ... wdio run wdio.conf.ts
 *
 * `tests/ui_automation/run-actual-media-ab.ps1` sets all of it and maps
 * `-Backend native` / `-Backend web` onto the Tauri native-compositor and
 * WebCodecs/WASM-compositor hosts.
 */
registerActualMediaCaptureSuite({
	suiteTitle: "Direct/Feature Points real-media A/B capture",
	defaultModes: "direct,nn-features,direct",
	defaultLabel: "adaptive-real-media-ab",
});
