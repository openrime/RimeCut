import { expect, test } from "bun:test";
import { PlaybackScheduler } from "../playback-scheduler";

test("consumes and retires stereo output entries as whole FIFO items", () => {
	const first = { front: "front-0", rear: "rear-0" } as const;
	const second = { front: "front-1", rear: "rear-1" } as const;
	const queue = new PlaybackScheduler<typeof first | typeof second>();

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
	const queue = new PlaybackScheduler<(typeof outputs)[number]>();

	for (const output of outputs) queue.enqueue(output);

	expect(queue.discard(2)).toEqual(outputs.slice(0, 2));
	expect(queue.dequeue()).toBe(outputs[2]);
});

test("applies bounded admission with backend-selected overflow handling", () => {
	const queue = new PlaybackScheduler<number>();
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

test("drops enough oldest outputs when the shared capacity shrinks", () => {
	const queue = new PlaybackScheduler<number>();
	for (const value of [1, 2, 3, 4]) queue.enqueue(value);

	expect(queue.enqueueBounded(5, 2, "drop-oldest")).toEqual({
		accepted: true,
		evicted: [1, 2, 3],
	});
	expect([...queue]).toEqual([4, 5]);
});

test("shares play, scrub, seek, and output-generation state", () => {
	const scheduler = new PlaybackScheduler<number>();
	const initialDemand = scheduler.decodeDemand({ sought: false });
	expect(initialDemand).toEqual({ exact: true, sequential: false });

	scheduler.setPlaybackActive(true);
	expect(scheduler.decodeDemand({ sought: false })).toEqual({
		exact: false,
		sequential: true,
	});

	scheduler.setScrubbing(true);
	expect(scheduler.decodeDemand({ sought: false })).toEqual({
		exact: true,
		sequential: false,
	});
	scheduler.setScrubbing(false);
	const releaseScrub = scheduler.beginScrubbing();
	const releaseNestedScrub = scheduler.beginScrubbing();
	expect(scheduler.scrubbing).toBe(true);
	releaseScrub();
	expect(scheduler.decodeDemand({ sought: false })).toEqual({
		exact: true,
		sequential: false,
	});
	releaseNestedScrub();
	expect(scheduler.scrubbing).toBe(false);
	expect(scheduler.decodeDemand({ sought: true })).toEqual({
		exact: true,
		sequential: false,
	});

	const seek = scheduler.seekRevision;
	expect(scheduler.invalidateSeek()).toBe(seek + 1);
	const operation = scheduler.beginWork();
	expect(scheduler.workGeneration).toBe(operation);
	expect(scheduler.invalidateWork()).toBe(operation + 1);
	scheduler.setPlaybackActive(false);
	expect(scheduler.playbackRevision).toBe(1);
});
