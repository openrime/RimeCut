import { describe, expect, test } from "bun:test";
import type {
	TrackerInit,
	TrackerProvider,
	TrackerSeed,
	TrackerUpdate,
	TrackingFrameInput,
	TrackingMethodConfig,
	TrackingMethodResult,
} from "@rimecut/tracking-contract";
import { createTrackingMethodFromProvider } from "../capability-method";

class RecordingTrackerProvider implements TrackerProvider {
	readonly submittedFrames: TrackingFrameInput[] = [];
	updates: readonly TrackerUpdate[] = [];
	stepPromise: Promise<readonly TrackerUpdate[]> | null = null;
	readonly seeds: TrackerSeed[] = [];
	readonly removedTargetIds: string[] = [];
	disposed = false;

	readonly supportedAlgorithms: readonly string[] = ["yolov8n-track"];

	async init(_init: TrackerInit): Promise<void> {}

	async addTarget(seed: TrackerSeed): Promise<void> {
		this.seeds.push(seed);
	}

	removeTarget(targetId: string): void {
		this.removedTargetIds.push(targetId);
	}

	async step(request: TrackingFrameInput): Promise<readonly TrackerUpdate[]> {
		this.submittedFrames.push(request);
		return this.stepPromise ?? this.updates;
	}

	dispose(): void {
		this.disposed = true;
	}
}

const config: TrackingMethodConfig = {
	canvasWidth: 640,
	canvasHeight: 360,
	getFrame: () => ({ frame: 172, time: 6.88 }),
	getSourceFrame: () => ({}) as unknown as CanvasImageSource,
};

async function tickWithUpdates(
	updates: readonly TrackerUpdate[],
): Promise<TrackingMethodResult | null> {
	const provider = new RecordingTrackerProvider();
	provider.updates = updates;
	const method = createTrackingMethodFromProvider(provider, "yolov8n-track");
	await method.init(config);
	await method.startTracking("Region 1", { x: 0.5, y: 0.5 });
	await method.tick();
	await Promise.resolve();
	await Promise.resolve();
	return method.consumeResult("Region 1");
}
describe("createTrackingMethodFromProvider result normalization", () => {
	test("bbox-only update yields a tracked center point, not an empty points array", async () => {
		const result = await tickWithUpdates([
			{
				targetId: "Region 1",
				frame: 172,
				time: 6.88,
				bbox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
				confidence: 0.87,
				lost: false,
			},
		]);

		// Regression: an empty points array made the UI's
		// `points.every(p => p.status !== 0)` vacuously true, so the first
		// successful YOLO detection was immediately judged lost.
		expect(result?.points).toEqual([{ x: 0.25, y: 0.4, status: 0, error: 0 }]);
		expect(result?.bbox).toEqual([0.1, 0.2, 0.1 + 0.3, 0.2 + 0.4]);
	});

	test("lost update yields a lost status point so the UI stops the target", async () => {
		const result = await tickWithUpdates([
			{
				targetId: "Region 1",
				frame: 172,
				time: 6.88,
				confidence: 0,
				lost: true,
			},
		]);

		expect(result?.points).toEqual([{ x: 0, y: 0, status: 1, error: 1 }]);
	});

	test("explicit provider points are passed through unchanged", async () => {
		const result = await tickWithUpdates([
			{
				targetId: "Region 1",
				frame: 172,
				time: 6.88,
				points: [{ x: 0.25, y: 0.5, status: 0, error: 0.01 }],
				confidence: 1,
				lost: false,
			},
		]);

		expect(result?.points).toEqual([
			{ x: 0.25, y: 0.5, status: 0, error: 0.01 },
		]);
	});

	test("points-only update without lost flag keeps tracked status", async () => {
		const result = await tickWithUpdates([
			{
				targetId: "Region 1",
				frame: 172,
				time: 6.88,
				points: [{ x: 0.3, y: 0.6, status: 1, error: 4 }],
				confidence: 0,
				lost: true,
			},
		]);

		expect(result?.points).toEqual([{ x: 0.3, y: 0.6, status: 1, error: 4 }]);
	});

	describe("tick pacing", () => {
		test("tick skips inference until the source frame number advances", async () => {
			const provider = new RecordingTrackerProvider();
			provider.updates = [];
			const method = createTrackingMethodFromProvider(
				provider,
				"yolov8n-track",
			);
			await method.init(config);
			await method.startTracking("Region 1", { x: 0.5, y: 0.5 });
			// config.getFrame() is fixed at frame 172; the rAF loop calls tick
			// at display rate (e.g. 118 Hz) but inference must run at most once
			// per source frame or the GPU readback + inference storm starves
			// the decoder and compositor.
			await method.tick();
			await method.tick();
			await method.tick();
			expect(provider.submittedFrames.length).toBe(1);
		});

		test("tick skips inference while the tracker has no targets", async () => {
			const provider = new RecordingTrackerProvider();
			const method = createTrackingMethodFromProvider(
				provider,
				"yolov8n-track",
			);
			await method.init(config);
			await method.tick();
			expect(provider.submittedFrames.length).toBe(0);
		});

		test("tick returns before slow provider inference completes", async () => {
			const provider = new RecordingTrackerProvider();
			const gate = Promise.withResolvers<readonly TrackerUpdate[]>();
			provider.stepPromise = gate.promise;
			const method = createTrackingMethodFromProvider(
				provider,
				"yolov8n-track",
			);
			await method.init(config);
			await method.startTracking("Region 1", { x: 0.5, y: 0.5 });

			let settled = false;
			const tick = method.tick().then(() => {
				settled = true;
			});
			await Promise.resolve();
			expect(settled).toBe(true);
			gate.resolve([]);
			await tick;
		});
	});
});
