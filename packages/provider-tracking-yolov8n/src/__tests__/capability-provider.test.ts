import { afterEach, describe, expect, test } from "bun:test";
import {
	getYoloWorkerTrackerProviderFactory,
	setYoloWorkerTrackerProviderFactory,
	type TrackingFrameInput,
} from "@rimecut/tracking-contract";
import manifest from "../../package.json";
import { createYoloTrackerProvider } from "../capability-providers";
import {
	createYoloDetectorProvider as createPublicYoloDetectorProvider,
	createYoloTrackerProvider as createPublicYoloTrackerProvider,
	trackingYolov8nProviderModule,
} from "../index";
import { YOLOTrackingMethod } from "../yolo-tracking-method";

const originalInit = YOLOTrackingMethod.prototype.init;
const originalTick = YOLOTrackingMethod.prototype.tick;

afterEach(() => {
	YOLOTrackingMethod.prototype.init = originalInit;
	YOLOTrackingMethod.prototype.tick = originalTick;
});

async function withInProcessTrackerFactory<T>(
	run: () => Promise<T>,
): Promise<T> {
	const factory = getYoloWorkerTrackerProviderFactory();
	setYoloWorkerTrackerProviderFactory(null);
	try {
		return await run();
	} finally {
		setYoloWorkerTrackerProviderFactory(factory);
	}
}

describe("YOLOv8n capability provider module", () => {
	test("exports detector and tracker factories from the package entry point", () => {
		expect(typeof createPublicYoloDetectorProvider).toBe("function");
		expect(typeof createPublicYoloTrackerProvider).toBe("function");
	});

	test("package manifest, module and providers register the canonical identity", () => {
		const canonical = "org.rimecut.tracking-yolov8n";
		expect(manifest["rimecut-plugin"].id).toBe(canonical);
		expect(trackingYolov8nProviderModule.id).toBe(canonical);
		for (const provider of trackingYolov8nProviderModule.getProviders?.() ??
			[]) {
			expect(provider.providerId, provider.capability).toBe(canonical);
		}
	});

	test("declares detector and tracker providers for manifest capabilities", () => {
		const providers = trackingYolov8nProviderModule.getProviders?.() ?? [];
		expect(providers.map(({ capability }) => capability).sort()).toEqual([
			"compute.tracking.detect/v1",
			"compute.tracking.track/v1",
		]);
		expect(providers.every(({ source }) => source === "manifest")).toBe(true);
		expect(
			providers.every(
				({ providerId }) => providerId === "org.rimecut.tracking-yolov8n",
			),
		).toBe(true);
	});

	test("exposes the YOLOv8n model through the detector contract", () => {
		const detector = trackingYolov8nProviderModule
			.getProviders?.()
			?.find(({ capability }) => capability === "compute.tracking.detect/v1")
			?.implementation as { supportedModels?: readonly string[] } | undefined;
		expect(detector?.supportedModels).toEqual(["yolov8n"]);
	});

	test("does not reconfigure the in-process tracker on every frame", async () => {
		await withInProcessTrackerFactory(async () => {
			let initCalls = 0;
			YOLOTrackingMethod.prototype.init = async () => {
				initCalls += 1;
			};
			YOLOTrackingMethod.prototype.tick = async () => {};

			const provider = createYoloTrackerProvider();
			try {
				await provider.init({ canvasWidth: 640, canvasHeight: 320 });
				const frame = (frameNumber: number): TrackingFrameInput => ({
					frame: frameNumber,
					time: frameNumber / 30,
					generation: 1,
					coordinateSpace: "panorama-erp",
					canvasWidth: 640,
					canvasHeight: 320,
					panoramic: true,
					source: {} as CanvasImageSource,
				});

				await provider.step(frame(1));
				await provider.step(frame(2));

				expect(initCalls).toBe(1);
			} finally {
				provider.dispose();
			}
		});
	});
});
