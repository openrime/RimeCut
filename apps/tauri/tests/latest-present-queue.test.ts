import { expect, test } from "bun:test";
import { LatestPresentQueue } from "@/services/renderer/latest-present-queue";

test("keeps one active present and processes pending presents in FIFO order", async () => {
	const started: number[] = [];
	const releases: Array<() => void> = [];
	const queue = new LatestPresentQueue<number>(
		(value) =>
			new Promise<void>((resolve) => {
				started.push(value);
				releases.push(resolve);
			}),
	);

	const first = queue.submit(1);
	await Promise.resolve();
	const second = queue.submit(2);
	const third = queue.submit(3);

	expect(started).toEqual([1]);
	releases.shift()?.();
	expect(await first).toBe(true);
	await Promise.resolve();
	expect(started).toEqual([1, 2]);
	releases.shift()?.();
	expect(await second).toBe(true);
	await Promise.resolve();
	expect(started).toEqual([1, 2, 3]);
	releases.shift()?.();
	expect(await third).toBe(true);
});

test("reports a failed present and still hands off to the pending present", async () => {
	let failFirst!: () => void;
	const started: number[] = [];
	const queue = new LatestPresentQueue<number>((value) => {
		started.push(value);
		if (value === 1) {
			return new Promise<void>((_resolve, reject) => {
				failFirst = () => reject(new Error("present failed"));
			});
		}
		return Promise.resolve();
	});

	const first = queue.submit(1);
	await Promise.resolve();
	const second = queue.submit(2);
	failFirst();

	expect(await first).toBe(false);
	expect(await second).toBe(true);
	expect(started).toEqual([1, 2]);
});

test("invalidating a mode boundary drops pending work and suppresses active present", async () => {
	let release!: () => void;
	const presented: number[] = [];
	const queue = new LatestPresentQueue<number>(
		(value, isCurrent) =>
			new Promise<boolean>((resolve) => {
				release = () => {
					if (isCurrent()) presented.push(value);
					resolve(isCurrent());
				};
			}),
	);

	const active = queue.submit(1);
	await Promise.resolve();
	const pending = queue.submit(2);
	const reset = queue.invalidateAndWait();

	expect(await pending).toBe(false);
	release();
	expect(await active).toBe(false);
	await reset;
	expect(presented).toEqual([]);
});

test("keeps each descriptor atomic with its own texture set", async () => {
	type PreparedFrame = { requestId: number; textureLabel: string };
	const events: string[] = [];
	let releaseFirstPrepare!: () => void;
	const firstPrepare = new Promise<void>((resolve) => {
		releaseFirstPrepare = resolve;
	});
	const queue = new LatestPresentQueue<PreparedFrame>(async (prepared) => {
		events.push(`upload:${prepared.textureLabel}`);
		events.push(`prepare:${prepared.requestId}`);
		if (prepared.requestId === 1) await firstPrepare;
		events.push(`present:${prepared.requestId}:${prepared.textureLabel}`);
		return true;
	});

	const first = queue.submit({ requestId: 1, textureLabel: "frame-1" });
	await Promise.resolve();
	const second = queue.submit({ requestId: 2, textureLabel: "frame-2" });
	await Promise.resolve();
	expect(events).toEqual(["upload:frame-1", "prepare:1"]);

	releaseFirstPrepare();
	expect(await first).toBe(true);
	expect(await second).toBe(true);
	expect(events).toEqual([
		"upload:frame-1",
		"prepare:1",
		"present:1:frame-1",
		"upload:frame-2",
		"prepare:2",
		"present:2:frame-2",
	]);
});

test("does not re-run Adaptive work for a held PTS identity", async () => {
	const started: number[] = [];
	const released: number[] = [];
	const queue = new LatestPresentQueue<{ requestId: number; key: string }>(
		(value) => {
			started.push(value.requestId);
			return Promise.resolve(true);
		},
		{
			key: (value) => value.key,
			release: (value) => released.push(value.requestId),
		},
	);

	const first = queue.submit({ requestId: 1, key: "clip:1:1000:1000:0" });
	await Promise.resolve();
	await expect(first).resolves.toBe(true);
	const repeat = queue.submit({ requestId: 2, key: "clip:1:1000:1000:0" });

	await expect(repeat).resolves.toBe(true);
	expect(started).toEqual([1]);
	expect(released).toEqual([2]);
});

test("prefetches only pending work and hands it to the promoted present", async () => {
	const events: string[] = [];
	let releaseFirst!: () => void;
	const firstPresent = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const queue = new LatestPresentQueue<number, string>(
		async (value, _isCurrent, prefetched) => {
			events.push(`present:${value}:${(await prefetched) ?? "none"}`);
			if (value === 1) await firstPresent;
			return true;
		},
		{
			prefetch: async (value) => {
				events.push(`prefetch:${value}`);
				return `capture-${value}`;
			},
		},
	);

	const first = queue.submit(1);
	await Promise.resolve();
	const second = queue.submit(2);
	await Promise.resolve();
	expect(events).toEqual(["prefetch:2", "present:1:none"]);

	releaseFirst();
	await expect(first).resolves.toBe(true);
	await expect(second).resolves.toBe(true);
	expect(events).toEqual([
		"prefetch:2",
		"present:1:none",
		"present:2:capture-2",
	]);
});

test("prefetches FIFO pending presents without cancelling them", async () => {
	let releaseFirst!: () => void;
	const firstPresent = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const prefetched: number[] = [];
	const presented: number[] = [];
	const queue = new LatestPresentQueue<number, string>(
		async (value, _isCurrent, prefetchedResult) => {
			await prefetchedResult;
			if (value === 1) await firstPresent;
			presented.push(value);
			return true;
		},
		{
			prefetch: async (value) => {
				prefetched.push(value);
				return `capture-${value}`;
			},
		},
	);

	const first = queue.submit(1);
	await Promise.resolve();
	const second = queue.submit(2);
	const third = queue.submit(3);

	releaseFirst();
	await expect(Promise.all([first, second, third])).resolves.toEqual([
		true,
		true,
		true,
	]);
	expect(prefetched).toEqual([2, 3]);
	expect(presented).toEqual([1, 2, 3]);
});

test("invalidation waits for active prefetch to settle", async () => {
	const presentGate = Promise.withResolvers<void>();
	const prefetchGate = Promise.withResolvers<void>();
	const queue = new LatestPresentQueue<number, string>(
		async (value, isCurrent) => {
			if (value === 1) await presentGate.promise;
			return isCurrent();
		},
		{
			prefetch: async (value) => {
				await prefetchGate.promise;
				return `capture-${value}`;
			},
		},
	);

	const active = queue.submit(1);
	await Promise.resolve();
	const pending = queue.submit(2);
	await Promise.resolve();

	let invalidated = false;
	const reset = queue.invalidateAndWait().then(() => {
		invalidated = true;
	});
	presentGate.resolve();
	await active;
	await expect(pending).resolves.toBe(false);
	await Promise.resolve();
	expect(invalidated).toBe(false);

	prefetchGate.resolve();
	await reset;
	expect(invalidated).toBe(true);
});
