import { describe, expect, test } from "bun:test";
import type {
	DualLensCalibration,
	PerLensCalibration,
} from "@rimecut/media-telemetry";
import type {
	OnlineCalibrationAdapter,
	OnlineCalibrationRequest,
	OnlineCalibrationResult,
	OnlinePanoramaCalibration,
} from "@rimecut/panorama-contract";
import { isEditorOperationLocked } from "@/lib/editor-operation-lock";
import { OnlineCalibrationController } from "../online-calibration-controller";

const lens: PerLensCalibration = {
	fx: 1000,
	fy: 1000,
	cx: 500,
	cy: 500,
	xi: 0,
	radialDistortion: [0, 0, 0],
	tangentialDistortion: [0, 0],
	calibWidth: 1000,
	calibHeight: 1000,
};

const calibration: DualLensCalibration = {
	projectionModel: "mei",
	primary: lens,
	secondary: lens,
	secondaryToPrimaryQ: [1, 0, 0, 0],
};

const request: OnlineCalibrationRequest = {
	version: 1,
	traceId: "trace",
	projectId: "project",
	mediaId: "media",
	elementId: "element",
	timelineTime: 120_000,
	sourceTime: 240_000,
	original: calibration,
	current: calibration,
};

function result(): OnlineCalibrationResult {
	return {
		version: 1,
		algorithmId: "test/v1",
		calibration: { ...calibration, primary: { ...lens, fx: 1100 } },
	};
}

function adapter(
	run: OnlineCalibrationAdapter["run"],
): OnlineCalibrationAdapter {
	return { run };
}

function previousResult(): OnlinePanoramaCalibration {
	return {
		version: 1,
		algorithmId: "previous/v1",
		calibration,
		sourceTime: 0,
		updatedAt: 1,
	};
}

describe("OnlineCalibrationController", () => {
	test("publishes one result and releases the operation lock", async () => {
		const controller = new OnlineCalibrationController();
		const states: string[] = [];
		controller.subscribe(() => states.push(controller.getState().status));
		const commits: Array<OnlinePanoramaCalibration | undefined> = [];
		await controller.run({
			request,
			adapter: adapter(async (_request, context) => {
				context.onProgress(0.25);
				context.onProgress(0.75);
				return result();
			}),
			commit: async (value, isCurrent) => {
				expect(isCurrent()).toBe(true);
				commits.push(value);
			},
			isValid: () => true,
		});
		expect(commits).toHaveLength(1);
		expect(commits[0]).toMatchObject({
			algorithmId: "test/v1",
			sourceTime: request.sourceTime,
			version: 1,
		});
		expect(
			states.filter((status, index) => status !== states[index - 1]),
		).toEqual(["running", "applying", "success"]);
		expect(controller.getState()).toMatchObject({
			status: "success",
			progress: 1,
			mediaId: request.mediaId,
		});
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("cancellation aborts the adapter, publishes nothing and drains the lock", async () => {
		const controller = new OnlineCalibrationController();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const commit = {
			calls: 0,
		};
		const run = controller.run({
			request,
			adapter: adapter(async (_request, { signal }) => {
				started.resolve();
				await gate.promise;
				signal.throwIfAborted();
				return result();
			}),
			commit: async () => {
				commit.calls += 1;
			},
			isValid: () => true,
		});
		await started.promise;
		expect(controller.getState().status).toBe("running");
		controller.cancel();
		expect(controller.getState().status).toBe("stopping");
		gate.resolve();
		await run;
		expect(commit.calls).toBe(0);
		expect(controller.getState()).toMatchObject({
			status: "cancelled",
			mediaId: request.mediaId,
		});
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("a solver failure is reported without publishing or rolling back", async () => {
		const controller = new OnlineCalibrationController();
		const commits: Array<OnlinePanoramaCalibration | undefined> = [];
		await controller.run({
			request,
			adapter: adapter(async () => {
				throw new Error("solver failed");
			}),
			commit: async (value) => {
				commits.push(value);
			},
			isValid: () => true,
		});
		expect(commits).toEqual([]);
		expect(controller.getState()).toMatchObject({
			status: "failed",
			error: "solver failed",
		});
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("diagnostic candidates are surfaced but never published", async () => {
		const controller = new OnlineCalibrationController();
		let committed = 0;
		await controller.run({
			request,
			adapter: adapter(async () => ({
				...result(),
				disposition: "diagnostic",
				diagnostics: { acceptanceReason: "not-enough-inliers" },
			})),
			commit: async () => {
				committed += 1;
			},
			isValid: () => true,
		});
		expect(committed).toBe(0);
		expect(controller.getState()).toMatchObject({
			status: "diagnostic",
			message: "not-enough-inliers",
		});
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("invalid solver output fails before publication", async () => {
		const controller = new OnlineCalibrationController();
		let committed = 0;
		await controller.run({
			request,
			adapter: adapter(async () => ({
				...result(),
				calibration: { ...calibration, secondaryToPrimaryQ: [2, 0, 0, 0] },
			})),
			commit: async () => {
				committed += 1;
			},
			isValid: () => true,
		});
		expect(committed).toBe(0);
		expect(controller.getState().status).toBe("failed");
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("a failed apply restores the previous calibration exactly once", async () => {
		const controller = new OnlineCalibrationController();
		const previous = previousResult();
		const commits: Array<OnlinePanoramaCalibration | undefined> = [];
		await controller.run({
			request,
			adapter: adapter(async () => result()),
			previous,
			commit: async (value, isCurrent) => {
				commits.push(value);
				if (commits.length === 1) {
					expect(isCurrent()).toBe(true);
					throw new Error("persist failed");
				}
				expect(isCurrent()).toBe(true);
			},
			isValid: () => true,
		});
		expect(commits).toHaveLength(2);
		expect(commits[1]).toBe(previous);
		expect(controller.getState()).toMatchObject({
			status: "failed",
			error: "persist failed",
		});
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("a stale session/project after solving never publishes", async () => {
		const controller = new OnlineCalibrationController();
		let valid = true;
		let committed = 0;
		await controller.run({
			request,
			adapter: adapter(async () => {
				valid = false;
				return result();
			}),
			commit: async () => {
				committed += 1;
			},
			isValid: () => valid,
		});
		expect(committed).toBe(0);
		expect(controller.getState().status).toBe("cancelled");
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("a second run cannot interleave with an active task", async () => {
		const controller = new OnlineCalibrationController();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const first = controller.run({
			request,
			adapter: adapter(async () => {
				started.resolve();
				await gate.promise;
				return result();
			}),
			commit: async () => {},
			isValid: () => true,
		});
		await started.promise;
		let secondCommitted = 0;
		await controller.run({
			request,
			adapter: adapter(async () => result()),
			commit: async () => {
				secondCommitted += 1;
			},
			isValid: () => true,
		});
		expect(secondCommitted).toBe(0);
		gate.resolve();
		await first;
		expect(controller.getState().status).toBe("success");
	});
});
