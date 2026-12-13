import { expect, test } from "bun:test";
import { AtomicOutputQueue } from "../atomic-output-queue";

test("consumes and retires stereo output entries as whole FIFO items", () => {
	const first = { front: "front-0", rear: "rear-0" } as const;
	const second = { front: "front-1", rear: "rear-1" } as const;
	const queue = new AtomicOutputQueue<typeof first | typeof second>();

	queue.enqueue(first);
	queue.enqueue(second);

	expect(queue.dequeue()).toBe(first);
	expect(queue.clear()).toEqual([second]);
	expect(queue.length).toBe(0);
});

test("retains the complete output when discarding a FIFO prefix", () => {
	const outputs = [
		{ front: 0, rear: 100 },
		{ front: 1, rear: 101 },
		{ front: 2, rear: 102 },
	];
	const queue = new AtomicOutputQueue<(typeof outputs)[number]>();

	for (const output of outputs) queue.enqueue(output);

	expect(queue.discard(2)).toEqual(outputs.slice(0, 2));
	expect(queue.dequeue()).toBe(outputs[2]);
});

test("applies bounded admission with backend-selected overflow handling", () => {
	const queue = new AtomicOutputQueue<number>();
	queue.enqueueBounded(1, 1, "reject");

	expect(queue.enqueueBounded(2, 1, "reject")).toEqual({
		accepted: false,
		evicted: [],
	});
	expect(queue.enqueueBounded(3, 1, "drop-oldest")).toEqual({
		accepted: true,
		evicted: [1],
	});
	expect([...queue]).toEqual([3]);
	expect(queue.discardUntil((value) => value === 4, true)).toBeNull();
	expect([...queue]).toEqual([3]);
});
