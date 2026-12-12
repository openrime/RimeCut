import { afterEach, expect, spyOn, test } from "bun:test";
import {
	WorkerScopeController,
	type WorkerScopeResult,
} from "./worker-scope-controller";

class Bitmap {
	closes = 0;
	close(): void {
		this.closes++;
	}
}

interface Frame {
	value: number;
}

let clock = 0;
let restoreClock: (() => void) | undefined;
afterEach(() => restoreClock?.());

function harness() {
	clock = 0;
	const timer = spyOn(performance, "now").mockImplementation(() => clock);
	restoreClock = () => timer.mockRestore();
	const captures: { frame: Frame; mask: number }[] = [];
	const pending: ReturnType<typeof Promise.withResolvers<Bitmap | null>>[] = [];
	const results: WorkerScopeResult<Bitmap>[] = [];
	const errors: unknown[] = [];
	const releases: ReturnType<typeof Promise.withResolvers<void>>[] = [];
	const controller = new WorkerScopeController<Frame, Bitmap>(
		(frame, mask) => {
			captures.push({ frame, mask });
			const job = Promise.withResolvers<Bitmap | null>();
			pending.push(job);
			return job.promise;
		},
		(result) => results.push(result),
		() => {
			const job = Promise.withResolvers<void>();
			releases.push(job);
			return job.promise;
		},
		(error) => errors.push(error),
	);
	controller.configure({ generation: 1, kindsMask: 7, enabled: true });
	const submit = (revision = 1, time = 100) =>
		controller.submit(
			{ value: revision },
			{
				sourceRevision: revision,
				timeMicroseconds: time,
				sourceKind: "composite",
			},
		);
	return { controller, captures, pending, results, errors, releases, submit };
}

async function settle(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("capture snapshots synchronously; busy and unacknowledged submissions never queue", async () => {
	const h = harness();
	const frame = { value: 1 };
	h.controller.submit(frame, {
		sourceRevision: 9,
		timeMicroseconds: 123,
		sourceKind: "erp",
	});
	expect(h.captures).toEqual([{ frame, mask: 7 }]);
	h.controller.submit(frame, {
		sourceRevision: 9,
		timeMicroseconds: 124,
		sourceKind: "erp",
	});
	expect(h.captures).toHaveLength(1);
	const bitmap = new Bitmap();
	h.pending[0].resolve(bitmap);
	await settle();
	expect(h.results).toEqual([
		{
			generation: 1,
			sequence: 1,
			sourceRevision: 9,
			timeMicroseconds: 123,
			sourceKind: "erp",
			bitmap,
		},
	]);
	clock = 1000;
	h.submit(3);
	h.controller.ack(0, 1);
	h.controller.ack(1, 99);
	h.submit(4);
	expect(h.captures).toHaveLength(1);
	h.controller.ack(1, 1);
	await settle();
	expect(h.captures).toHaveLength(1);
	h.submit(5);
	expect(h.captures[1].frame.value).toBe(5);
	expect(bitmap.closes).toBe(0); // Successful publication transferred ownership.
});

test("20 Hz throttle drops demand, dedupes paused frames, but accepts paused edits", async () => {
	const h = harness();
	h.submit();
	h.pending[0].resolve(new Bitmap());
	await settle();
	h.controller.ack(1, 1);
	clock = 49;
	h.submit(2);
	expect(h.captures).toHaveLength(1);
	clock = 50;
	h.submit();
	expect(h.captures).toHaveLength(1);
	h.submit(3); // Same PTS, new content revision.
	expect(h.captures[1].frame.value).toBe(3);
	h.pending[1].resolve(new Bitmap());
	await settle();
	h.controller.ack(1, 2);
	clock = 100;
	h.submit(3, 101);
	expect(h.captures).toHaveLength(3);
});

test("slow asynchronous capture reduces admission to 15 then 10 Hz", async () => {
	const h = harness();
	h.submit();
	clock = 51;
	h.pending[0].resolve(new Bitmap());
	await settle();
	h.controller.ack(1, 1);
	clock = 66;
	h.submit(2);
	expect(h.captures).toHaveLength(1);
	clock = 67;
	h.submit(2);
	expect(h.captures).toHaveLength(2);
	clock = 118;
	h.pending[1].resolve(new Bitmap());
	await settle();
	h.controller.ack(1, 2);
	clock = 166;
	h.submit(3);
	expect(h.captures).toHaveLength(2);
	clock = 167;
	h.submit(3);
	expect(h.captures).toHaveLength(3);
});

test("generation changes close late bitmaps without allowing parallel captures", async () => {
	const h = harness();
	h.submit();
	h.controller.configure({ generation: 2, kindsMask: 4, enabled: true });
	clock = 100;
	h.submit(2);
	expect(h.captures).toHaveLength(1);
	const late = new Bitmap();
	h.pending[0].resolve(late);
	await settle();
	expect(late.closes).toBe(1);
	expect(h.results).toHaveLength(0);
	h.submit(2);
	expect(h.captures[1].mask).toBe(4);
	h.pending[1].resolve(new Bitmap());
	await settle();
	expect(h.results[0].generation).toBe(2);
	h.controller.ack(1, h.results[0].sequence);
	clock = 200;
	h.submit(3);
	expect(h.captures).toHaveLength(2);
	h.controller.ack(2, h.results[0].sequence);
	h.submit(3);
	expect(h.captures).toHaveLength(3);
});

test("disable drains before release and rapid reopen stays gated through release", async () => {
	const h = harness();
	h.submit();
	h.controller.configure({ generation: 1, kindsMask: 7, enabled: false });
	h.controller.configure({ generation: 1, kindsMask: 7, enabled: true });
	clock = 100;
	h.submit(2);
	expect(h.releases).toHaveLength(0);
	const late = new Bitmap();
	h.pending[0].resolve(late);
	await settle();
	expect(late.closes).toBe(1);
	expect(h.releases).toHaveLength(1);
	h.submit(2);
	expect(h.captures).toHaveLength(1);
	h.releases[0].resolve();
	await settle();
	h.submit(); // Disable cleared dedupe, even with the same generation.
	expect(h.captures).toHaveLength(2);
});

test("disable clears an ACK fence but never closes a transferred bitmap", async () => {
	const h = harness();
	h.submit();
	const bitmap = new Bitmap();
	h.pending[0].resolve(bitmap);
	await settle();
	h.controller.configure({ generation: 2, kindsMask: 0, enabled: false });
	await settle();
	h.releases[0].resolve();
	await settle();
	h.controller.configure({ generation: 3, kindsMask: 7, enabled: true });
	clock = 100;
	h.submit();
	expect(h.captures).toHaveLength(2);
	expect(bitmap.closes).toBe(0);
});

test("dispose is idempotent, drains late capture, awaits cleanup, and stops admission", async () => {
	const h = harness();
	h.submit();
	const disposed = h.controller.dispose();
	expect(h.controller.dispose()).toBe(disposed);
	let finished = false;
	void disposed.then(() => {
		finished = true;
	});
	h.controller.configure({ generation: 2, kindsMask: 7, enabled: true });
	clock = 100;
	h.submit(2);
	expect(h.captures).toHaveLength(1);
	expect(h.releases).toHaveLength(0);
	const late = new Bitmap();
	h.pending[0].resolve(late);
	await settle();
	expect(late.closes).toBe(1);
	expect(h.results).toHaveLength(0);
	expect(finished).toBe(false);
	h.releases[0].resolve();
	await disposed;
	expect(finished).toBe(true);
	expect(h.releases).toHaveLength(1);
});

test("capture rejection and null results do not strand admission", async () => {
	const h = harness();
	const error = new Error("capture failed");
	expect(h.submit()).toBeUndefined();
	h.pending[0].reject(error);
	await settle();
	expect(h.errors).toEqual([error]);
	clock = 100;
	h.submit(2);
	h.pending[1].resolve(null);
	await settle();
	clock = 200;
	h.submit(3);
	expect(h.captures).toHaveLength(3);
	expect(h.results).toHaveLength(0);
});

test("publish failure closes untransferred bitmap and release failure is contained", async () => {
	const h = harness();
	const publishError = new Error("postMessage failed");
	const releaseError = new Error("cleanup failed");
	const bitmap = new Bitmap();
	const errors: unknown[] = [];
	const controller = new WorkerScopeController<Frame, Bitmap>(
		() => Promise.resolve(bitmap),
		() => {
			throw publishError;
		},
		() => Promise.reject(releaseError),
		(error) => errors.push(error),
	);
	controller.configure({ generation: 1, kindsMask: 7, enabled: true });
	controller.submit(
		{ value: 1 },
		{ sourceRevision: 1, timeMicroseconds: 0, sourceKind: "composite" },
	);
	await settle();
	expect(bitmap.closes).toBe(1);
	await controller.dispose();
	expect(errors).toEqual([publishError, releaseError]);
	expect(h.errors).toEqual([]);
});

test("synchronous capture throws and throwing reporters cannot escape submit or dispose", async () => {
	const controller = new WorkerScopeController<Frame, Bitmap>(
		() => {
			throw new Error("snapshot failed");
		},
		() => {},
		() => Promise.reject(new Error("release failed")),
		() => {
			throw new Error("report failed");
		},
	);
	controller.configure({ generation: 1, kindsMask: 7, enabled: true });
	expect(() =>
		controller.submit(
			{ value: 1 },
			{ sourceRevision: 1, timeMicroseconds: 0, sourceKind: "composite" },
		),
	).not.toThrow();
	await controller.dispose();
});

test("mask updates preserve delivery backpressure until ACK", async () => {
	const h = harness();
	h.submit();
	h.pending[0].resolve(new Bitmap());
	await settle();
	h.controller.configure({ generation: 1, kindsMask: 4, enabled: true });
	clock = 100;
	h.submit(2);
	expect(h.captures).toHaveLength(1);
	h.controller.ack(1, 1);
	h.submit(2);
	expect(h.captures[1].mask).toBe(4);
});

test("disabled and empty-mask configurations do not capture", () => {
	const h = harness();
	h.controller.configure({ generation: 1, kindsMask: 0, enabled: true });
	h.submit();
	expect(h.captures).toHaveLength(0);
	h.controller.configure({ generation: 1, kindsMask: 7, enabled: false });
	h.submit();
	expect(h.captures).toHaveLength(0);
});

test("content changes supersede an in-flight capture without retaining the new frame", async () => {
	const h = harness();
	h.submit(1);
	h.submit(2);
	const stale = new Bitmap();
	h.pending[0].resolve(stale);
	await settle();
	expect(h.results).toHaveLength(0);
	expect(stale.closes).toBe(1);
	clock = 1000;
	h.submit(2);
	expect(h.captures).toHaveLength(2);
});

test("a null capture may retry the same paused identity after the rate interval", async () => {
	const h = harness();
	h.submit(1, 100);
	h.pending[0].resolve(null);
	await settle();
	clock = 250;
	h.submit(1, 100);
	expect(h.captures).toHaveLength(2);
});
