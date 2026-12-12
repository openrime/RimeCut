/**
 * `@rimecut/gyro-engine-wasm` — shared wasm engine that
 * `plugin-gyro-stabilizer` (framework) and `provider-gyro` (algorithm) both import
 * (docs/rimecut-refactor.md §14.1.4).
 *
 * The engine owns a single wasm-module + per-asset state map. Two
 * consumers importing the same module get the same singleton so
 * `engines.get(assetId)` never diverges.
 */

export type { GyroMetadata, FrameReadoutDirection } from "./types";
export { GYROFLOW_SOURCE_FRAME } from "./types";
export type { GyroStabilizerRuntimeParams as StabilizerParams } from "@rimecut/gyro-contract";
export type { GyroWasmModule } from "./wasm-runtime";
export { loadGyroWasm, setGyroWasmAssetService } from "./wasm-runtime";
export { buildSmoothParams, packFrameReadoutTime } from "./engine/params";
export {
	createStabilizerEngine,
	disposeAllEngines,
	disposeStabilizerEngine,
	ensureEngineReady,
	getExposureTimeMs,
	getStabilizerEngine,
	initWasm,
	smoothingFocalDenominator,
	updateEngineParams,
	updateEngineSmoothOnly,
} from "./engine/wasm-bridge";
export {
	createStabilizerSession,
	disposeStabilizerSession,
	ensureSessionWasm,
	getSessionExposureTimeMs,
	sessionGetCorrection,
	sessionGetSourceOrientation,
	sessionGetFrameTransform,
	sessionGetRollingShutterCorrections,
	sessionGetTimeOriginUs,
	sessionReintegrate,
	sessionSmooth,
	sessionUpdateParams,
	type StabilizerEngineInstance,
	type StabilizerSessionPayload,
} from "./engine/stabilizer-session";

export {
	frameReadoutCenterUs,
	readoutCenterFraction,
	frameReadoutQueryUs,
	loadVideoFrameTimes,
} from "./engine/frame-timing";

export {
	STABILIZER_PROJECTION_WGSL,
	packStabilizerParams,
} from "./stabilizer-projection";
