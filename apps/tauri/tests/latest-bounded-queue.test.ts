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

test("clears lastSettledKey after unkeyed completion and never skips while another item is active", async () => {
	const started: number[] = [];
	const gates = new Map<
		number,
		ReturnType<typeof Promise.withResolvers<void>>
	>();
	const queue = new LatestBoundedQueue<{ id: number; key: string | null }>(
		async (value) => {
			started.push(value.id);
			const gate = Promise.withResolvers<void>();
			gates.set(value.id, gate);
			await gate.promise;
			return true;
		},
		{
			concurrency: 2,
			key: (value) => value.key,
		},
	);

	// 1. Keyed item settles; identical repeat short-circuits while idle.
	const first = queue.submit({ id: 1, key: "frame:A" });
	await Promise.resolve();
	gates.get(1)?.resolve();
	await expect(first).resolves.toBe(true);
	await expect(queue.submit({ id: 2, key: "frame:A" })).resolves.toBe(true);
	expect(started).toEqual([1]);

	// 2. While a different item is active, returning to frame:A must NOT skip
	// against the stale lastSettledKey.
	const second = queue.submit({ id: 3, key: "frame:B" });
	await Promise.resolve();
	const backToA = queue.submit({ id: 4, key: "frame:A" });
	await Promise.resolve();
	expect(started).toEqual([1, 3, 4]);
	gates.get(3)?.resolve();
	gates.get(4)?.resolve();
	await expect(second).resolves.toBe(true);
	await expect(backToA).resolves.toBe(true);

	// 3. An unkeyed item completing clears lastSettledKey so frame:A runs again.
	const unkeyed = queue.submit({ id: 5, key: null });
	await Promise.resolve();
	gates.get(5)?.resolve();
	await expect(unkeyed).resolves.toBe(true);

	const afterUnkeyed = queue.submit({ id: 6, key: "frame:A" });
	await Promise.resolve();
	expect(started).toEqual([1, 3, 4, 5, 6]);
	gates.get(6)?.resolve();
	await expect(afterUnkeyed).resolves.toBe(true);
});

test("failed completion does not resolve a pending entry with the same key as completed", async () => {
	let attempt = 0;
	const firstGate = Promise.withResolvers<void>();
	const secondGate = Promise.withResolvers<void>();
	const queue = new LatestBoundedQueue<{ id: number; key: string }>(
		async (value) => {
			attempt++;
			if (value.id === 1) {
				await firstGate.promise;
				return false;
			}
			await secondGate.promise;
			return true;
		},
		{
			concurrency: 1,
			key: (value) => value.key,
		},
	);

	const first = queue.submit({ id: 1, key: "frame:A" });
	await Promise.resolve();
	firstGate.resolve();
	await expect(first).resolves.toBe(false);

	// Because attempt 1 failed, a subsequent frame:A must still execute.
	const second = queue.submit({ id: 2, key: "frame:A" });
	await Promise.resolve();
	secondGate.resolve();
	await expect(second).resolves.toBe(true);
	expect(attempt).toBe(2);
});
