/**
 * Phase 0 regression harness entry surface
 * (docs/rimecut-refactor.md §14.1.1 "冻结回归素材"). Modules under
 * `scripts/regression/` are pure numerics — no filesystem, no video
 * decode, no wasm — so they can be TDD'd and reused from any callsite
 * (a future `scripts/run-regression.mjs`, a plugin's own vitest suite,
 * or a manual notebook once fixture assets land).
 *
 * The actual asset drop + runner (which will hydrate reference frames
 * from disk, drive the compositor, and enforce thresholds) is blocked
 * on the fixture-asset delivery tracked separately.
 */

export {
	computePsnr,
	computeSsimLuma,
	psnrForRgb,
	type FrameGeometry,
} from "./frame-quality";

export {
	compareQuaternionSequences,
	quaternionAngularError,
	type Quaternion,
	type QuaternionDriftReport,
} from "./quaternion-drift";

export {
	compareProjectRoundTrip,
	IGNORED_METADATA_FIELDS,
	type ProjectDiff,
	type ProjectRoundTripOptions,
	type ProjectRoundTripReport,
} from "./project-round-trip";

export {
	comparePanoramaBaseOutputs,
	compareTrackingProviderOutputs,
	normalizeTrackingMethodResult,
	type LegacyTrackingMethodOutput,
	type PanoramaProviderOutput,
	type ProviderParityDiff,
	type ProviderParityOptions,
	type ProviderParityReport,
	type TrackingProviderOutput,
} from "./provider-parity";
