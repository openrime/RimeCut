/**
 * `@rimecut/tracking-contract` — TrackingMethod interface, the
 * `compute.tracking.{detect,track}/v1` capability contracts, and the
 * shared WASM accessor consumed by plugin-tracking and every
 * provider-tracking-* package (docs/rimecut-refactor.md §14.1.5).
 * Kept dependency-free of any tracker implementation so a provider
 * package can never reach into a sibling.
 */

export type {
	TrackedPoint,
	TrackingFrameResult,
	TrackingMethod,
	TrackingMethodConfig,
	TrackingMethodResult,
} from "./tracking-method";
export { loadTrackingPluginWasm, setTrackingWasmAccessor } from "./plugin-wasm";

export {
	notifyTrackingOnnxFrame,
	setTrackingOnnxFrameNotifier,
} from "./metrics";

export type {
	TrackerInit,
	TrackerProvider,
	TrackerSeed,
	TrackerUpdate,
	TrackingBBox,
	TrackingDetection,
	TrackingDetectorInit,
	TrackingDetectorProvider,
	TrackingDetectResult,
	TrackingCoordinateSpace,
	TrackingFrameInput,
	TrackingMethodMenuOption,
	TrackingPoint,
} from "./contracts";
export {
	getYoloWorkerTrackerProviderFactory,
	setYoloWorkerTrackerProviderFactory,
	type YoloWorkerTrackerProviderFactory,
} from "./yolo-worker-setup";
