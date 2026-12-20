import { beforeEach, describe, expect, test } from "bun:test";
import {
	formatLoadingItemLabel,
	getLatestProjectLoadingProgress,
	mapWithConcurrency,
	reportProjectLoadingProgress,
	resetProjectLoadingProgress,
	subscribeProjectLoadingProgress,
} from "../loading-progress";

describe("project loading progress", () => {
	beforeEach(() => {
		resetProjectLoadingProgress();
	});

	test("formats labels as basename without leaking directory paths", () => {
		expect(formatLoadingItemLabel("D:\\videos\\trip\\VID_001.rimv")).toBe(
			"VID_001.rimv",
		);
		expect(formatLoadingItemLabel("/Users/demo/clips/take-2.mp4")).toBe(
			"take-2.mp4",
		);
		expect(formatLoadingItemLabel("   ", "fallback-id")).toBe("fallback-id");
		expect(formatLoadingItemLabel(undefined, "asset-1")).toBe("asset-1");
	});

	test("publishes deduplicated progress messages and replays latest to new subscribers", () => {
		const observed: string[] = [];
		const unsub = subscribeProjectLoadingProgress((msg) => observed.push(msg));
		reportProjectLoadingProgress("Loading plugin: panorama (1/4)");
		reportProjectLoadingProgress("Loading plugin: panorama (1/4)");
		reportProjectLoadingProgress("Loading media: clip.mp4 (1/2)");
		expect(observed).toEqual([
			"Loading plugin: panorama (1/4)",
			"Loading media: clip.mp4 (1/2)",
		]);
		expect(getLatestProjectLoadingProgress()).toBe(
			"Loading media: clip.mp4 (1/2)",
		);

		const lateObserved: string[] = [];
		const unsubLate = subscribeProjectLoadingProgress((msg) =>
			lateObserved.push(msg),
		);
		expect(lateObserved).toEqual(["Loading media: clip.mp4 (1/2)"]);

		unsub();
		unsubLate();
	});

	test("mapWithConcurrency enforces concurrency limit, preserves order, and drains before throwing", async () => {
		let inFlight = 0;
		let peakInFlight = 0;
		const gates = Array.from({ length: 5 }, () =>
			Promise.withResolvers<void>(),
		);

		const runPromise = mapWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
			inFlight++;
			peakInFlight = Math.max(peakInFlight, inFlight);
			try {
				await gates[item].promise;
				return `item-${item}`;
			} finally {
				inFlight--;
			}
		});

		await Promise.resolve();
		expect(peakInFlight).toBe(2);

		// Complete out of order (1 before 0, 3 before 2)
		gates[1].resolve();
		await Promise.resolve();
		gates[0].resolve();
		gates[3].resolve();
		gates[2].resolve();
		gates[4].resolve();

		expect(await runPromise).toEqual([
			"item-0",
			"item-1",
			"item-2",
			"item-3",
			"item-4",
		]);
		expect(peakInFlight).toBe(2);

		// Failure drains already-started sibling before rejecting
		const secondGate = Promise.withResolvers<void>();
		let siblingSettled = false;
		const failing = mapWithConcurrency([0, 1, 2], 2, async (item) => {
			if (item === 0) throw new Error("boom");
			if (item === 1) {
				await secondGate.promise;
				siblingSettled = true;
				return "ok";
			}
			throw new Error("item 2 should never be started");
		});
		let settledError: unknown;
		void failing.catch((err) => {
			settledError = err;
		});
		await Promise.resolve();
		expect(settledError).toBeUndefined();
		secondGate.resolve();
		await expect(failing).rejects.toThrow("boom");
		expect(siblingSettled).toBe(true);
	});
});
