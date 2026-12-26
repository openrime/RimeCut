import type { CapabilityProvider } from "@rimecut/api";
import type {
	TrackingDetectorInit,
	TrackingDetectorProvider,
	TrackerInit,
	TrackerProvider,
	TrackingFrameInput,
	TrackerSeed,
	TrackerUpdate,
} from "@rimecut/tracking-contract";
import { getYoloWorkerTrackerProviderFactory } from "@rimecut/tracking-contract";
import { YOLOTrackingMethod } from "./yolo-tracking-method";

export const YOLOV8N_MODEL_ID = "yolov8n";
export const YOLOV8N_TRACKING_PROVIDER_ID = "org.rimecut.tracking-yolov8n";

function createMethod(): YOLOTrackingMethod {
	return new YOLOTrackingMethod();
}

export function createYoloDetectorProvider(): TrackingDetectorProvider {
	let method: YOLOTrackingMethod | null = null;
	let initialized = false;
	let frameState = {
		frame: 0,
		time: 0,
		panoramic: false,
		source: null as CanvasImageSource | null,
	};

	return {
		supportedModels: [YOLOV8N_MODEL_ID],
		async init(_options: TrackingDetectorInit) {
			method?.dispose();
			method = createMethod();
			initialized = false;
			frameState = {
				frame: 0,
				time: 0,
				panoramic: false,
				source: null,
			};
			// The model operator/runtime seam currently resolves the public model
			// asset at /models/yolov8n.onnx. The asset service remains part of the
			// capability contract so native/runtime adapters can replace loading.
			await method.init({
				canvasWidth: 1,
				canvasHeight: 1,
				get panoramic() {
					return frameState.panoramic;
				},
				getFrame: () => ({
					frame: frameState.frame,
					time: frameState.time,
				}),
				getSourceFrame: async () => frameState.source,
			});
			initialized = true;
		},
		async detect(request: TrackingFrameInput) {
			if (!method || !initialized) {
				throw new Error("YOLOv8n detector is not initialized");
			}
			frameState = {
				frame: request.frame,
				time: request.time,
				panoramic: request.panoramic === true,
				source: request.source,
			};
			const detections = await method.detectOnce();
			return {
				frame: request.frame,
				time: request.time,
				detections: detections.map((detection) => ({
					bbox: {
						x: detection.bbox[0],
						y: detection.bbox[1],
						width: detection.bbox[2] - detection.bbox[0],
						height: detection.bbox[3] - detection.bbox[1],
					},
					confidence: detection.score,
					trackId: detection.trackId,
				})),
			};
		},
		dispose() {
			method?.dispose();
			method = null;
			initialized = false;
			frameState.source = null;
		},
	};
}

export function createYoloTrackerProvider(): TrackerProvider {
	const workerProvider = getYoloWorkerTrackerProviderFactory()?.create();
	if (workerProvider) return workerProvider;

	let method: YOLOTrackingMethod | null = null;
	let initialized = false;
	let frameState = {
		frame: 0,
		time: 0,
		panoramic: false,
		source: null as CanvasImageSource | null,
	};
	const targetIds = new Set<string>();

	return {
		supportedAlgorithms: ["yolov8n-track"],
		menuOptions: [
			{
				algorithmId: "yolov8n-track",
				label: "provider.tracking-yolov8n.model.yolov8n",
				targetKind: "region",
			},
		],
		async init(options: TrackerInit) {
			method?.dispose();
			method = createMethod();
			initialized = false;
			frameState = {
				frame: 0,
				time: 0,
				panoramic: false,
				source: null,
			};
			await method.init({
				canvasWidth: options.canvasWidth,
				canvasHeight: options.canvasHeight,
				get panoramic() {
					return frameState.panoramic;
				},
				getFrame: () => ({
					frame: frameState.frame,
					time: frameState.time,
				}),
				getSourceFrame: async () => frameState.source,
			});
			initialized = true;
		},
		async addTarget(seed: TrackerSeed) {
			if (!method || !initialized) return;
			// Region seeds carry only a bbox; derive the binding point from
			// its center (same convention as the LK provider).
			const point =
				seed.point ??
				(seed.bbox
					? {
							x: seed.bbox.x + seed.bbox.width / 2,
							y: seed.bbox.y + seed.bbox.height / 2,
						}
					: null);
			if (!point) return;
			targetIds.add(seed.targetId);
			await method.startTracking(seed.targetId, point);
		},
		removeTarget(targetId: string) {
			targetIds.delete(targetId);
			method?.stopTracking(targetId);
		},
		async step(request: TrackingFrameInput): Promise<readonly TrackerUpdate[]> {
			if (!method || !initialized) {
				throw new Error("YOLOv8n tracker is not initialized");
			}
			frameState = {
				frame: request.frame,
				time: request.time,
				panoramic: request.panoramic === true,
				source: request.source,
			};
			await method.tick();
			return [...targetIds].map((targetId) => {
				const result = method?.consumeResult(targetId);
				if (!result) {
					return {
						targetId,
						frame: request.frame,
						time: request.time,
						confidence: 0,
						lost: true,
					};
				}
				return {
					targetId,
					frame: result.frame,
					time: result.time,
					bbox: result.bbox && {
						x: result.bbox[0],
						y: result.bbox[1],
						width: result.bbox[2] - result.bbox[0],
						height: result.bbox[3] - result.bbox[1],
					},
					points: result.points,
					confidence: result.points.some((point) => point.status !== 0) ? 0 : 1,
					lost: result.points.some((point) => point.status !== 0),
				};
			});
		},
		dispose() {
			method?.dispose();
			method = null;
			initialized = false;
			frameState.source = null;
			targetIds.clear();
		},
	};
}

export function getYoloCapabilityProviders(): readonly CapabilityProvider[] {
	return [
		{
			providerId: YOLOV8N_TRACKING_PROVIDER_ID,
			capability: "compute.tracking.detect/v1",
			implementation: createYoloDetectorProvider(),
			source: "manifest",
		},
		{
			providerId: YOLOV8N_TRACKING_PROVIDER_ID,
			capability: "compute.tracking.track/v1",
			implementation: createYoloTrackerProvider(),
			source: "manifest",
		},
	];
}
