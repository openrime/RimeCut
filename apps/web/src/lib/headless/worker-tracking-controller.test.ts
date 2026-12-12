import { expect, test } from "bun:test";
import type {
	TrackerProvider,
	TrackerUpdate,
	TrackingFrameInput,
} from "@rimecut/tracking-contract";
import {
	timelineTicksToTrackingFrame,
	WorkerTrackingController,
} from "./worker-tracking-controller";

function update(targetId: string, frame: number): TrackerUpdate {
	return {
		targetId,
		frame,
		time: frame / 30,
		points: [{ x: 0.25, y: 0.5, status: 0, error: 0 }],
		confidence: 1,
		lost: false,
	};
}
test("converts timeline ticks to the source media frame index", () => {
	expect(timelineTicksToTrackingFrame(48_000, 30, 120_000)).toBe(12);
	expect(timelineTicksToTrackingFrame(49_200, 30, 120_000)).toBe(12);
});

test("worker tracking controller initializes once and synchronizes target deltas", async () => {
	const events: string[] = [];
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init(options) {
			events.push(
				`init:${options.algorithm}:${options.canvasWidth}x${options.canvasHeight}`,
			);
		},
		async addTarget(seed) {
			events.push(`add:${seed.targetId}`);
		},
		removeTarget(targetId) {
			events.push(`remove:${targetId}`);
		},
		async step() {
			return [];
		},
		dispose() {
			events.push("dispose");
		},
	};
	const controller = new WorkerTrackingController(() => provider);

	await controller.configure({
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [
			{ targetId: "a", point: { x: 0.1, y: 0.2 } },
			{ targetId: "b", point: { x: 0.3, y: 0.4 } },
		],
	});
	await controller.configure({
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		panoramic: false,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		targets: [
			{ targetId: "b", point: { x: 0.3, y: 0.4 } },
			{ targetId: "c", point: { x: 0.5, y: 0.6 } },
		],
	});

	expect(events).toEqual([
		"init:lk:640x360",
		"add:a",
		"add:b",
		"remove:a",
		"add:c",
	]);
});

test("worker tracking keeps the newest configuration when provider init overlaps", async () => {
	const firstInit = Promise.withResolvers<void>();
	const firstInitStarted = Promise.withResolvers<void>();
	const events: string[] = [];
	let providerIndex = 0;
	const createProvider = (
		name: string,
		waitForInit: boolean,
	): TrackerProvider => ({
		supportedAlgorithms: ["lk", "yolov8n-track"],
		async init() {
			events.push(`init:${name}`);
			if (waitForInit) firstInitStarted.resolve();
			if (waitForInit) await firstInit.promise;
		},
		async addTarget(seed) {
			events.push(`add:${name}:${seed.targetId}`);
		},
		removeTarget() {},
		async step() {
			return [];
		},
		dispose() {
			events.push(`dispose:${name}`);
		},
	});
	const providers = [
		createProvider("first", true),
		createProvider("second", false),
	];
	const controller = new WorkerTrackingController(
		() => providers[providerIndex++],
	);

	const stale = controller.configure({
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [{ targetId: "stale", point: { x: 0.1, y: 0.2 } }],
	});
	await firstInitStarted.promise;
	const newest = controller.configure({
		algorithm: "yolov8n-track",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 320,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: true,
		targets: [
			{
				targetId: "region",
				bbox: { x: 0.2, y: 0.2, width: 0.3, height: 0.3 },
			},
		],
	});
	firstInit.resolve();
	await Promise.all([stale, newest]);

	expect(controller.activeConfiguration).toMatchObject({
		algorithm: "yolov8n-track",
		panoramic: true,
		targets: [{ targetId: "region" }],
	});
	expect(events).toEqual([
		"init:first",
		"dispose:first",
		"init:second",
		"add:second:region",
	]);
});

test("worker tracking serializes initialization of one leased provider", async () => {
	const firstInit = Promise.withResolvers<void>();
	const firstInitStarted = Promise.withResolvers<void>();
	const events: string[] = [];
	let initActive = false;
	let concurrentInit = false;
	let initCount = 0;
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk", "yolov8n-track"],
		async init(configuration) {
			if (initActive) concurrentInit = true;
			initActive = true;
			initCount += 1;
			events.push(`init:${configuration.algorithm}:start`);
			if (initCount === 1) {
				firstInitStarted.resolve();
				await firstInit.promise;
			}
			events.push(`init:${configuration.algorithm}:end`);
			initActive = false;
		},
		async addTarget() {},
		removeTarget() {},
		async step() {
			return [];
		},
		dispose() {
			events.push("dispose");
		},
	};
	const controller = new WorkerTrackingController(() => provider);
	const base = {
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [],
	} as const;

	const stale = controller.configure({ ...base, algorithm: "lk" });
	await firstInitStarted.promise;
	const newest = controller.configure({
		...base,
		algorithm: "yolov8n-track",
	});
	await Promise.resolve();
	await Promise.resolve();
	expect(concurrentInit).toBe(false);
	expect(events).toEqual(["init:lk:start"]);

	firstInit.resolve();
	await Promise.all([stale, newest]);

	expect(controller.activeConfiguration?.algorithm).toBe("yolov8n-track");
	expect(concurrentInit).toBe(false);
	expect(events).toEqual([
		"init:lk:start",
		"init:lk:end",
		"dispose",
		"init:yolov8n-track:start",
		"init:yolov8n-track:end",
	]);
});

test("worker tracking reinitializes when a newer request restores the active identity", async () => {
	const delayedInit = Promise.withResolvers<void>();
	const delayedInitStarted = Promise.withResolvers<void>();
	const events: string[] = [];
	let providerIndex = 0;
	const createProvider = (name: string, delayed = false): TrackerProvider => ({
		supportedAlgorithms: ["lk", "yolov8n-track"],
		async init() {
			events.push(`init:${name}`);
			if (delayed) {
				delayedInitStarted.resolve();
				await delayedInit.promise;
			}
		},
		async addTarget() {},
		removeTarget() {},
		async step() {
			return [];
		},
		dispose() {
			events.push(`dispose:${name}`);
		},
	});
	const providers = [
		createProvider("initial"),
		createProvider("stale", true),
		createProvider("newest"),
	];
	const controller = new WorkerTrackingController(
		() => providers[providerIndex++],
	);
	const base = {
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [],
	} as const;
	await controller.configure({ ...base, algorithm: "lk" });
	const stale = controller.configure({
		...base,
		algorithm: "yolov8n-track",
	});
	await delayedInitStarted.promise;
	const newest = controller.configure({ ...base, algorithm: "lk" });
	delayedInit.resolve();
	await Promise.all([stale, newest]);

	expect(controller.activeConfiguration?.algorithm).toBe("lk");
	expect(events).toEqual([
		"init:initial",
		"dispose:initial",
		"init:stale",
		"dispose:stale",
		"init:newest",
	]);
});

test("worker tracking serializes target changes behind an in-flight step", async () => {
	const step = Promise.withResolvers<readonly TrackerUpdate[]>();
	const events: string[] = [];
	let stepActive = false;
	let concurrentTargetMutation = false;
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget(seed) {
			if (stepActive) concurrentTargetMutation = true;
			events.push(`add:${seed.point?.x}`);
		},
		removeTarget() {
			if (stepActive) concurrentTargetMutation = true;
			events.push("remove");
		},
		async step() {
			stepActive = true;
			events.push("step:start");
			const updates = await step.promise;
			stepActive = false;
			events.push("step:end");
			return updates;
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [{ targetId: "marker", point: { x: 0.25, y: 0.5 } }],
	} as const;
	await controller.configure(configuration);
	events.length = 0;

	const submitted = controller.submit({
		frame: 12,
		time: 0.4,
		getSource: async () => ({}) as CanvasImageSource,
	});
	await Promise.resolve();
	const reconfigured = controller.configure({
		...configuration,
		targets: [{ targetId: "marker", point: { x: 0.75, y: 0.5 } }],
	});
	await Promise.resolve();

	expect(concurrentTargetMutation).toBe(false);
	expect(events).toEqual(["step:start"]);
	step.resolve([update("marker", 12)]);
	expect(await submitted).toEqual([]);
	await reconfigured;
	expect(events).toEqual(["step:start", "step:end", "remove", "add:0.75"]);
	const resubmitted = controller.submit({
		frame: 12,
		time: 0.4,
		getSource: async () => ({}) as CanvasImageSource,
	});
	expect(resubmitted).not.toBeNull();
	await resubmitted;
});

test("worker tracking does not submit while target synchronization is pending", async () => {
	const delayedAdd = Promise.withResolvers<void>();
	const addStarted = Promise.withResolvers<void>();
	let stepCalls = 0;
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget(seed) {
			if (seed.point?.x === 0.75) {
				addStarted.resolve();
				await delayedAdd.promise;
			}
		},
		removeTarget() {},
		async step() {
			stepCalls += 1;
			return [];
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [
			{ targetId: "changed", point: { x: 0.25, y: 0.5 } },
			{ targetId: "unchanged", point: { x: 0.5, y: 0.5 } },
		],
	} as const;
	await controller.configure(configuration);

	const reconfigured = controller.configure({
		...configuration,
		targets: [
			{ targetId: "changed", point: { x: 0.75, y: 0.5 } },
			configuration.targets[1],
		],
	});
	expect(
		controller.submit({
			frame: 12,
			time: 0.4,
			getSource: async () => ({}) as CanvasImageSource,
		}),
	).toBeNull();
	await addStarted.promise;

	expect(
		controller.submit({
			frame: 12,
			time: 0.4,
			getSource: async () => ({}) as CanvasImageSource,
		}),
	).toBeNull();
	expect(stepCalls).toBe(0);
	delayedAdd.resolve();
	await reconfigured;
});
test("worker tracking settles stale target sync before provider replacement", async () => {
	const staleAddStarted = Promise.withResolvers<void>();
	const staleAdd = Promise.withResolvers<void>();
	const events: string[] = [];
	let providerIndex = 0;
	const controller = new WorkerTrackingController(() => {
		const index = providerIndex++;
		return {
			supportedAlgorithms: ["lk"],
			async init() {},
			async addTarget() {
				if (index === 0) {
					events.push("old-add:start");
					staleAddStarted.resolve();
					await staleAdd.promise;
					events.push("old-add:end");
				}
			},
			removeTarget() {},
			async step() {
				return [];
			},
			dispose() {
				events.push(index === 0 ? "old-dispose" : "new-dispose");
			},
		};
	});
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media-a",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [],
	} as const;
	await controller.configure(configuration);
	const staleConfiguration = controller.configure({
		...configuration,
		targets: [{ targetId: "marker", point: { x: 0.25, y: 0.5 } }],
	});
	await staleAddStarted.promise;
	const replacement = controller.configure({
		...configuration,
		mediaId: "media-b",
		targets: [{ targetId: "marker", point: { x: 0.75, y: 0.5 } }],
	});
	await Promise.resolve();
	expect(events).toEqual(["old-add:start"]);

	staleAdd.resolve();
	await Promise.all([staleConfiguration, replacement]);
	expect(events).toEqual(["old-add:start", "old-add:end", "old-dispose"]);
	expect(controller.activeConfiguration?.mediaId).toBe("media-b");
});

test("worker tracking ignores stale target completion on a reused provider", async () => {
	const staleAddStarted = Promise.withResolvers<void>();
	const staleAdd = Promise.withResolvers<void>();
	const events: string[] = [];
	const installed = new Map<string, number>();
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget(seed) {
			events.push(`add:${seed.point?.x}`);
			if (seed.point?.x === 0.25) {
				staleAddStarted.resolve();
				await staleAdd.promise;
			}
			installed.set(seed.targetId, seed.point?.x ?? -1);
		},
		removeTarget(targetId) {
			events.push(`remove:${targetId}`);
			installed.delete(targetId);
		},
		async step() {
			return [];
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media-a",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [],
	} as const;
	await controller.configure(configuration);
	const stale = controller.configure({
		...configuration,
		targets: [{ targetId: "marker", point: { x: 0.25, y: 0.5 } }],
	});
	await staleAddStarted.promise;
	const replacement = {
		...configuration,
		mediaId: "media-b",
		targets: [{ targetId: "marker", point: { x: 0.75, y: 0.5 } }],
	} as const;
	const replacementConfigured = controller.configure(replacement);
	staleAdd.resolve();
	await Promise.all([stale, replacementConfigured]);
	expect(installed.get("marker")).toBe(0.75);

	events.length = 0;
	await controller.configure(replacement);
	expect(events).toEqual([]);
});

test("worker tracking settles stale work before installing the latest identity", async () => {
	const oldStepStarted = Promise.withResolvers<void>();
	const oldStep = Promise.withResolvers<readonly TrackerUpdate[]>();
	let providerIndex = 0;
	const controller = new WorkerTrackingController(() => {
		const index = providerIndex++;
		return {
			supportedAlgorithms: ["lk"],
			async init() {},
			async addTarget() {},
			removeTarget() {},
			async step() {
				if (index === 0) {
					oldStepStarted.resolve();
					return oldStep.promise;
				}
				return [];
			},
			dispose() {},
		};
	});
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media-a",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [{ targetId: "marker", point: { x: 0.25, y: 0.5 } }],
	} as const;
	await controller.configure(configuration);
	const oldSubmission = controller.submit({
		frame: 1,
		time: 0,
		getSource: async () => ({}) as CanvasImageSource,
	});
	await oldStepStarted.promise;
	const staleConfiguration = controller.configure({
		...configuration,
		targets: [{ targetId: "marker", point: { x: 0.75, y: 0.5 } }],
	});
	const replacement = controller.configure({
		...configuration,
		mediaId: "media-b",
	});
	await Promise.resolve();
	expect(
		controller.submit({
			frame: 2,
			time: 0.1,
			getSource: async () => ({}) as CanvasImageSource,
		}),
	).toBeNull();

	oldStep.resolve([]);
	await Promise.all([oldSubmission, staleConfiguration, replacement]);
	expect(controller.activeConfiguration?.mediaId).toBe("media-b");
	expect(
		controller.submit({
			frame: 2,
			time: 0.1,
			getSource: async () => ({}) as CanvasImageSource,
		}),
	).not.toBeNull();
});

test("worker tracking ignores a superseded target reconfiguration", async () => {
	const step = Promise.withResolvers<readonly TrackerUpdate[]>();
	const events: string[] = [];
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget(seed) {
			events.push(`add:${seed.point?.x}`);
		},
		removeTarget() {
			events.push("remove");
		},
		async step() {
			return step.promise;
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	const base = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
	} as const;
	await controller.configure({
		...base,
		targets: [{ targetId: "marker", point: { x: 0.25, y: 0.5 } }],
	});
	events.length = 0;
	const submitted = controller.submit({
		frame: 12,
		time: 0.4,
		getSource: async () => ({}) as CanvasImageSource,
	});
	await Promise.resolve();
	const stale = controller.configure({
		...base,
		targets: [{ targetId: "marker", point: { x: 0.75, y: 0.5 } }],
	});
	await Promise.resolve();
	const newest = controller.configure({
		...base,
		targets: [{ targetId: "marker", point: { x: 0.25, y: 0.5 } }],
	});
	step.resolve([]);
	await Promise.all([submitted, stale, newest]);

	expect(controller.activeConfiguration?.targets[0]?.point).toEqual({
		x: 0.25,
		y: 0.5,
	});
	expect(events).toEqual([]);
});

test("worker tracking repairs provider targets after an interleaved latest request", async () => {
	const delayedAdd = Promise.withResolvers<void>();
	const staleAddStarted = Promise.withResolvers<void>();
	const events: string[] = [];
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget(seed) {
			events.push(`add:${seed.point?.x}`);
			if (seed.point?.x === 0.75) {
				staleAddStarted.resolve();
				await delayedAdd.promise;
			}
		},
		removeTarget(targetId) {
			events.push(`remove:${targetId}`);
		},
		async step() {
			return [];
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	const base = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
	} as const;
	const initial = {
		...base,
		targets: [{ targetId: "marker", point: { x: 0.25, y: 0.5 } }],
	};
	await controller.configure(initial);
	events.length = 0;

	const stale = controller.configure({
		...base,
		targets: [{ targetId: "marker", point: { x: 0.75, y: 0.5 } }],
	});
	await staleAddStarted.promise;
	const newest = controller.configure(initial);
	await Promise.resolve();
	delayedAdd.resolve();
	await Promise.all([stale, newest]);

	expect(events).toEqual(["remove:marker", "add:0.75", "add:0.25"]);
	expect(controller.activeConfiguration?.targets[0]?.point).toEqual({
		x: 0.25,
		y: 0.5,
	});
});

test("worker tracking waits for the active step before replacing a provider", async () => {
	const oldStepStarted = Promise.withResolvers<void>();
	const oldStep = Promise.withResolvers<readonly TrackerUpdate[]>();
	const events: string[] = [];
	let providerIndex = 0;
	const controller = new WorkerTrackingController(() => {
		const isOldProvider = providerIndex++ === 0;
		return {
			supportedAlgorithms: ["lk"],
			async init() {},
			async addTarget() {},
			removeTarget() {},
			step: async () => {
				if (isOldProvider) {
					events.push("old-step:start");
					oldStepStarted.resolve();
					const updates = await oldStep.promise;
					events.push("old-step:end");
					return updates;
				}
				return [];
			},
			dispose() {
				events.push(isOldProvider ? "old-dispose" : "new-dispose");
			},
		};
	});
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media-a",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [{ targetId: "marker", point: { x: 0.5, y: 0.5 } }],
	} as const;
	await controller.configure(configuration);
	const submitted = controller.submit({
		frame: 1,
		time: 0,
		getSource: async () => ({}) as CanvasImageSource,
	});
	await oldStepStarted.promise;
	const replacement = controller.configure({
		...configuration,
		mediaId: "media-b",
	});
	await Promise.resolve();
	expect(events).toEqual(["old-step:start"]);

	oldStep.resolve([]);
	await Promise.all([submitted, replacement]);
	expect(events).toEqual(["old-step:start", "old-step:end", "old-dispose"]);
	await controller.disposeSettled();
});

test("worker tracking settles the replacement provider step", async () => {
	const oldStepStarted = Promise.withResolvers<void>();
	const newStepStarted = Promise.withResolvers<void>();
	const oldStep = Promise.withResolvers<readonly TrackerUpdate[]>();
	const newStep = Promise.withResolvers<readonly TrackerUpdate[]>();
	let providerIndex = 0;
	const controller = new WorkerTrackingController(() => {
		const isOldProvider = providerIndex++ === 0;
		const step = isOldProvider ? oldStep : newStep;
		const started = isOldProvider ? oldStepStarted : newStepStarted;
		return {
			supportedAlgorithms: ["lk"],
			async init() {},
			async addTarget() {},
			removeTarget() {},
			step: () => {
				started.resolve();
				return step.promise;
			},
			dispose() {},
		};
	});
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media-a",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [{ targetId: "marker", point: { x: 0.5, y: 0.5 } }],
	} as const;
	await controller.configure(configuration);
	const oldSubmission = controller.submit({
		frame: 1,
		time: 0,
		getSource: async () => ({}) as CanvasImageSource,
	});
	expect(oldSubmission).not.toBeNull();
	await oldStepStarted.promise;
	const replacement = controller.configure({
		...configuration,
		mediaId: "media-b",
	});
	await Promise.resolve();
	expect(
		controller.submit({
			frame: 2,
			time: 1 / 30,
			getSource: async () => ({}) as CanvasImageSource,
		}),
	).toBeNull();

	oldStep.resolve([]);
	await Promise.all([oldSubmission, replacement]);
	const newSubmission = controller.submit({
		frame: 2,
		time: 1 / 30,
		getSource: async () => ({}) as CanvasImageSource,
	});
	expect(newSubmission).not.toBeNull();
	await newStepStarted.promise;
	let settled = false;
	const settling = controller.settle().then(() => {
		settled = true;
	});
	await Promise.resolve();
	expect(settled).toBe(false);

	newStep.resolve([]);
	await Promise.all([newSubmission, settling]);
	expect(settled).toBe(true);
});

test("worker tracking drains only the newest frame submitted while a step is active", async () => {
	const firstStep = Promise.withResolvers<readonly TrackerUpdate[]>();
	const latestStep = Promise.withResolvers<readonly TrackerUpdate[]>();
	const receivedFrames: number[] = [];
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget() {},
		removeTarget() {},
		step(request) {
			receivedFrames.push(request.frame);
			return request.frame === 1 ? firstStep.promise : latestStep.promise;
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	await controller.configure({
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		panoramic: false,
		targets: [{ targetId: "marker", point: { x: 0.5, y: 0.5 } }],
	});
	const submit = (frame: number) =>
		controller.submit({
			frame,
			time: frame / 30,
			getSource: async () => ({}) as CanvasImageSource,
		});

	const first = submit(1);
	await Promise.resolve();
	const superseded = submit(2);
	const latest = submit(3);

	expect(first).not.toBeNull();
	expect(superseded).not.toBeNull();
	expect(latest).not.toBeNull();
	expect(await superseded).toEqual([]);
	expect(receivedFrames).toEqual([1]);

	firstStep.resolve([update("marker", 1)]);
	expect(await first).toEqual([update("marker", 1)]);
	await Promise.resolve();
	expect(receivedFrames).toEqual([1, 3]);

	let settled = false;
	const settling = controller.settle().then(() => {
		settled = true;
	});
	await Promise.resolve();
	expect(settled).toBe(false);

	latestStep.resolve([update("marker", 3)]);
	expect(await latest).toEqual([update("marker", 3)]);
	await settling;
	expect(settled).toBe(true);
});

test("worker tracking exposes completed updates without another frame", async () => {
	const step = Promise.withResolvers<readonly TrackerUpdate[]>();
	let received: TrackingFrameInput | null = null;
	const provider: TrackerProvider = {
		supportedAlgorithms: ["yolov8n-track"],
		async init() {},
		async addTarget() {},
		removeTarget() {},
		async step(request) {
			received = request;
			return step.promise;
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	await controller.configure({
		algorithm: "yolov8n-track",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 1024,
		canvasHeight: 256,
		panoramic: true,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		targets: [{ targetId: "region", point: { x: 0.5, y: 0.5 } }],
	});
	const source = {} as CanvasImageSource;

	const submitted = controller.submit({
		frame: 12,
		time: 0.4,
		sourcePtsUs: 412_345,
		getSource: async () => source,
	});
	await Promise.resolve();

	expect(received).toMatchObject({
		source,
		frame: 12,
		time: 0.4,
		sourcePtsUs: 412_345,
		generation: 1,
		coordinateSpace: "stabilized-erp",
		canvasWidth: 1024,
		canvasHeight: 256,
		panoramic: true,
	});
	expect(submitted).toBeDefined();

	step.resolve([update("region", 12)]);
	expect(await submitted).toEqual([update("region", 12)]);
});

test("worker tracking waits for the active step before settled disposal", async () => {
	const step = Promise.withResolvers<readonly TrackerUpdate[]>();
	const events: string[] = [];
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget() {},
		removeTarget() {},
		async step() {
			events.push("step:start");
			const updates = await step.promise;
			events.push("step:end");
			return updates;
		},
		dispose() {
			events.push("dispose");
		},
	};
	const controller = new WorkerTrackingController(() => provider);
	await controller.configure({
		algorithm: "lk",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		panoramic: false,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		targets: [{ targetId: "marker", point: { x: 0.5, y: 0.5 } }],
	});

	const submitted = controller.submit({
		frame: 4,
		time: 4 / 30,
		getSource: async () => ({}) as CanvasImageSource,
	});
	await Promise.resolve();
	const disposal = controller.disposeSettled();
	await Promise.resolve();
	expect(events).toEqual(["step:start"]);

	step.resolve([update("marker", 4)]);
	await Promise.all([submitted, disposal]);
	expect(events).toEqual(["step:start", "step:end", "dispose"]);
});

test("worker tracking rejects reconfiguration after settled disposal begins", async () => {
	const step = Promise.withResolvers<readonly TrackerUpdate[]>();
	const stepStarted = Promise.withResolvers<void>();
	const events: string[] = [];
	let providerIndex = 0;
	const controller = new WorkerTrackingController(() => {
		const name = providerIndex++ === 0 ? "initial" : "late";
		return {
			supportedAlgorithms: ["lk"],
			async init() {
				events.push(`init:${name}`);
			},
			async addTarget() {},
			removeTarget() {},
			async step() {
				events.push(`step:${name}`);
				stepStarted.resolve();
				return step.promise;
			},
			dispose() {
				events.push(`dispose:${name}`);
			},
		};
	});
	const configuration = {
		algorithm: "lk",
		elementId: "element",
		mediaId: "media-a",
		canvasWidth: 640,
		canvasHeight: 360,
		panoramic: false,
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
		targets: [{ targetId: "marker", point: { x: 0.5, y: 0.5 } }],
	} as const;
	await controller.configure(configuration);
	const submitted = controller.submit({
		frame: 4,
		time: 4 / 30,
		getSource: async () => ({}) as CanvasImageSource,
	});
	await stepStarted.promise;

	const disposal = controller.disposeSettled();
	const lateConfiguration = controller.configure({
		...configuration,
		mediaId: "media-b",
	});
	step.resolve([]);

	await expect(lateConfiguration).rejects.toThrow("disposed");
	await Promise.all([submitted, disposal]);
	expect(events).toEqual(["init:initial", "step:initial", "dispose:initial"]);
});

test("worker tracking controller skips repeated presentation of one media frame", async () => {
	let stepCount = 0;
	let sourceCount = 0;
	const provider: TrackerProvider = {
		supportedAlgorithms: ["yolov8n-track"],
		async init() {},
		async addTarget() {},
		removeTarget() {},
		async step(request) {
			stepCount += 1;
			return [update("region", request.frame)];
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);
	await controller.configure({
		algorithm: "yolov8n-track",
		elementId: "element",
		mediaId: "media",
		canvasWidth: 640,
		canvasHeight: 360,
		panoramic: false,
		targets: [{ targetId: "region", point: { x: 0.5, y: 0.5 } }],
		frameRate: 30,
		timelineTicksPerSecond: 120_000,
	});
	const submit = (time: number) =>
		controller.submit({
			frame: 12,
			time,
			getSource: async () => {
				sourceCount += 1;
				return {} as CanvasImageSource;
			},
		});

	submit(0.4);
	await controller.settle();
	submit(0.41);
	await controller.settle();

	expect(stepCount).toBe(1);
	expect(sourceCount).toBe(1);
});

test("worker tracking controller rejects an algorithm unsupported by the selected lease", async () => {
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {},
		async addTarget() {},
		removeTarget() {},
		async step() {
			return [];
		},
		dispose() {},
	};
	const controller = new WorkerTrackingController(() => provider);

	expect(
		controller.configure({
			algorithm: "yolov8n-track",
			elementId: "element",
			mediaId: "media",
			canvasWidth: 640,
			canvasHeight: 360,
			panoramic: false,
			frameRate: 30,
			timelineTicksPerSecond: 120_000,
			targets: [],
		}),
	).rejects.toThrow('does not support algorithm "yolov8n-track"');
});

test("worker tracking disposes a provider whose initialization fails", async () => {
	const events: string[] = [];
	const provider: TrackerProvider = {
		supportedAlgorithms: ["lk"],
		async init() {
			events.push("init");
			throw new Error("init failed");
		},
		async addTarget() {},
		removeTarget() {},
		async step() {
			return [];
		},
		dispose() {
			events.push("dispose");
		},
	};
	const controller = new WorkerTrackingController(() => provider);

	await expect(
		controller.configure({
			algorithm: "lk",
			elementId: "element",
			mediaId: "media",
			canvasWidth: 640,
			canvasHeight: 360,
			panoramic: false,
			frameRate: 30,
			timelineTicksPerSecond: 120_000,
			targets: [],
		}),
	).rejects.toThrow("init failed");
	expect(events).toEqual(["init", "dispose"]);
});
