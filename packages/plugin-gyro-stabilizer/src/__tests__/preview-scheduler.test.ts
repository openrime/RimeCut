import { describe, expect, it } from "bun:test";
import { createLatestPreviewScheduler } from "../preview-scheduler";

function buildTestScheduler() {
	const callbacks: Array<() => void> = [];
	const cancelled = new Set<number>();
	const values: number[] = [];
	const scheduler = createLatestPreviewScheduler(
		(value) => values.push(value),
		(callback) => {
			callbacks.push(callback);
			return callbacks.length;
		},
		(id) => cancelled.add(id),
	);
	return { callbacks, cancelled, scheduler, values };
}

describe("latest preview scheduler", () => {
	it("executes only the latest value after a burst", () => {
		const { callbacks, scheduler, values, cancelled } = buildTestScheduler();
		scheduler.schedule(1);
		scheduler.schedule(2);
		scheduler.schedule(3);

		expect(callbacks).toHaveLength(1);
		expect(cancelled.size).toBe(0);
		callbacks[0]?.();
		expect(values).toEqual([3]);
	});

	it("ignores a callback invalidated by a newer schedule", () => {
		const { callbacks, scheduler, values } = buildTestScheduler();
		scheduler.schedule(1);
		scheduler.cancel();
		scheduler.schedule(2);
		callbacks[0]?.();
		expect(values).toEqual([]);
		callbacks[1]?.();
		expect(values).toEqual([2]);
	});

	it("flushes the latest value synchronously", () => {
		const { callbacks, scheduler, values } = buildTestScheduler();
		scheduler.schedule(7);
		scheduler.flush();
		expect(values).toEqual([7]);
		callbacks[0]?.();
		expect(values).toEqual([7]);
	});

	it("cancels a pending value without previewing it", () => {
		const { scheduler, values } = buildTestScheduler();
		scheduler.schedule(4);
		scheduler.cancel();
		expect(values).toEqual([]);
	});
});
