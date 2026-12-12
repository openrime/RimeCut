import { expect, test } from "bun:test";
import { LatestBoundedQueue } from "@/services/renderer/latest-bounded-queue";

test("runs up to the configured bound and keeps only the latest pending work", async () => {
	const started: number[] = [];
	const gates = new Map<
		number,
		ReturnType<typeof Promise.withResolvers<void>>
	>();
	const queue = new LatestBoundedQueue<number>(
		async (value, isCurrent) => {
			started.push(value);
			const gate = Promise.withResolvers<void>();
			gates.set(value, gate);
			await gate.promise;
			return isCurrent();
		},
		{ concurrency: 2 },
	);

	const first = queue.submit(1);
	const second = queue.submit(2);
	await Promise.resolve();
	const replaced = queue.submit(3);
	const latest = queue.submit(4);

	expect(started).toEqual([1, 2]);
	await expect(replaced).resolves.toBe(false);
	gates.get(1)?.resolve();
	await expect(first).resolves.toBe(true);
	await Promise.resolve();
	expect(started).toEqual([1, 2, 4]);

	gates.get(2)?.resolve();
	gates.get(4)?.resolve();
	await expect(second).resolves.toBe(true);
	await expect(latest).resolves.toBe(true);
});

test("invalidation suppresses all late active completions", async () => {
	const presented: number[] = [];
	const gates = new Map<
		number,
		ReturnType<typeof Promise.withResolvers<void>>
	>();
	const queue = new LatestBoundedQueue<number>(
		async (value, isCurrent) => {
			const gate = Promise.withResolvers<void>();
			gates.set(value, gate);
			await gate.promise;
			if (!isCurrent()) return false;
			presented.push(value);
			return true;
		},
		{ concurrency: 2 },
	);

	const first = queue.submit(1);
	const second = queue.submit(2);
	await Promise.resolve();
	const invalidated = queue.invalidateAndWait();
	gates.get(1)?.resolve();
	gates.get(2)?.resolve();

	await expect(first).resolves.toBe(false);
	await expect(second).resolves.toBe(false);
	await invalidated;
	expect(presented).toEqual([]);
});
test("rejects equivalent work while the same frame is active", async () => {
	const gate = Promise.withResolvers<void>();
	const released: number[] = [];
	const started: number[] = [];
	const queue = new LatestBoundedQueue<{ id: number; key: string }>(
		async (value) => {
			started.push(value.id);
			await gate.promise;
			return true;
		},
		{
			concurrency: 1,
			key: (value) => value.key,
			release: (value) => released.push(value.id),
		},
	);

	const first = queue.submit({ id: 1, key: "frame:1" });
	await Promise.resolve();
	const pending = queue.submit({ id: 2, key: "frame:1" });
	await expect(pending).resolves.toBe(false);
	gate.resolve();

	await expect(first).resolves.toBe(true);
	expect(started).toEqual([1]);
	expect(released).toEqual([2]);
});
