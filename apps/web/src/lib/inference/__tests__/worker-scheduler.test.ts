import { describe, expect, test } from "bun:test";
import {
	InferenceWorkerScheduler,
	releaseInferenceTransfer,
} from "../worker-scheduler";

function job(requestId: string) {
	return { requestId, payload: { requestId }, transfer: [] };
}

describe("InferenceWorkerScheduler", () => {
	test("stores at most one running and one newest pending job", () => {
		const scheduler = new InferenceWorkerScheduler();
		expect(scheduler.enqueue(job("one"))).toEqual(job("one"));
		expect(scheduler.enqueue(job("two"))).toBeNull();
		expect(scheduler.enqueue(job("three"))).toEqual(job("two"));
		expect(scheduler.runningRequestId).toBe("one");
		expect(scheduler.pendingRequestId).toBe("three");
		expect(scheduler.complete("one")).toEqual(job("three"));
		expect(scheduler.runningRequestId).toBe("three");
		expect(scheduler.pendingRequestId).toBeNull();
	});

	test("ignores stale completion and returns dropped jobs for release", () => {
		const scheduler = new InferenceWorkerScheduler();
		scheduler.enqueue(job("one"));
		scheduler.enqueue(job("two"));
		expect(scheduler.complete("stale")).toBeNull();
		expect(scheduler.clear()).toEqual([job("one"), job("two")]);
		expect(scheduler.runningRequestId).toBeNull();
	});

	test("closes an ImageBitmap that was never transferred", () => {
		let closed = false;
		const bitmap = {
			[Symbol.toStringTag]: "ImageBitmap",
			close(): void {
				closed = true;
			},
		};

		releaseInferenceTransfer([bitmap as unknown as Transferable]);
		expect(closed).toBe(true);
	});

	test("closes a VideoFrame that was never transferred", () => {
		let closed = false;
		const frame = {
			[Symbol.toStringTag]: "VideoFrame",
			close(): void {
				closed = true;
			},
		};

		releaseInferenceTransfer([frame as unknown as Transferable]);
		expect(closed).toBe(true);
	});
});
