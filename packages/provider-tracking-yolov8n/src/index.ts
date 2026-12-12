/**
 * `@rimecut/provider-tracking-yolov8n` — YOLOv8n + ByteTrack shared
 * detector/tracker (docs/rimecut-refactor.md §14.1.5). Consumes the
 * TrackingMethod contract and the ONNX metrics DI from
 * `@rimecut/tracking-contract`.
 */

export { YOLOTrackingMethod } from "./yolo-tracking-method";
export {
	buildYoloTrackingResult,
	type YoloTrackResultInput,
} from "./yolo-result";
export {
	createYoloWorkerDescriptor,
	createYoloWorkerDetectorProvider,
	createYoloWorkerTrackerProvider,
	YOLOV8N_DETECT_CAPABILITY,
	YOLOV8N_TRACK_CAPABILITY,
	YOLOV8N_TRACKING_ALGORITHM,
} from "./worker/worker-adapter";
export type {
	YoloWorkerAssetUrls,
	YoloWorkerDescriptorOptions,
	YoloWorkerInit,
	YoloWorkerJob,
	YoloWorkerProviderOptions,
	YoloWorkerResult,
	YoloWorkerSession,
	YoloWorkerSessionFactory,
} from "./worker/worker-adapter";

export {
	createYoloDetectorProvider,
	createYoloTrackerProvider,
} from "./capability-providers";

import type { RimeCutFeatureModule } from "@rimecut/api";
import {
	getYoloCapabilityProviders,
	YOLOV8N_MODEL_ID,
	YOLOV8N_TRACKING_PROVIDER_ID,
} from "./capability-providers";

export { getYoloCapabilityProviders, YOLOV8N_TRACKING_PROVIDER_ID };

export const trackingYolov8nProviderModule: RimeCutFeatureModule = {
	id: YOLOV8N_TRACKING_PROVIDER_ID,
	name: "RimeCut YOLOv8n Tracking Provider",
	getProviders: () => getYoloCapabilityProviders(),
	getHandlers: () => [],
};

/** Vendor-declared algorithm coverage; the host uses this index for
 * algorithm→provider resolution instead of name heuristics (AGENTS.md §6.1). */
export const YOLO_TRACKING_ALGORITHMS: readonly {
	readonly providerId: string;
	readonly algorithms: readonly string[];
}[] = [
	{
		providerId: YOLOV8N_TRACKING_PROVIDER_ID,
		algorithms: ["yolov8n-track", "custom-track"],
	},
];

export { YOLOV8N_MODEL_ID };

export default trackingYolov8nProviderModule;
