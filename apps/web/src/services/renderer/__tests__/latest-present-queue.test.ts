import { expect, test } from "bun:test";
import { LatestPresentQueue } from "../latest-present-queue";

test("queue snapshots observe invalidation without mutating the active presentation", async () => {
	const gate = Promise.withResolvers<boolean>();
	const started = Promise.withResolvers<void>();
	const released: string[] = [];
	const queue = new LatestPresentQueue<{ id: string }>(
		async () => {
			started.resolve();
			return gate.promise;
		},
		{
			key: (value) => value.id,
			release: (value) => {
				released.push(value.id);
			},
		},
	);
	const active = queue.submit({ id: "active" });
	await started.promise;
	const pending = queue.submit({ id: "pending" });
	const before = queue.debugSnapshot();
	expect(before.activeKey).toBe("active");
	expect(before.pending).toBe(1);
	// Reading/mutating the returned snapshot cannot mutate the scheduler.
	before.pending = 100;
	expect(queue.debugSnapshot().pending).toBe(1);
	const drained = queue.invalidateAndWait();
	expect(await pending).toBe(false);
	expect(released).toEqual(["pending"]);
	expect(queue.debugSnapshot()).toMatchObject({
		active: true,
		pending: 0,
		generation: 1,
		activeKey: "active",
	});
	gate.resolve(false);
	expect(await active).toBe(false);
	await drained;
	expect(queue.debugSnapshot()).toMatchObject({
		active: false,
		activeKey: null,
		lastSettledKey: null,
	});
});
