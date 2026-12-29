import { expect, test } from "bun:test";
import { CodecResourceScope, CodecWorkQueue } from "../codec-pipeline";
import { CodecBufferBudget, CodecByteBudget } from "../codec-buffer-budget";
import { PlaybackScheduler } from "../playback-scheduler";

test("target selection preserves future pairs and retires complete skipped pairs", () => {
	const queue = new PlaybackScheduler<{ time: number; eyes: string[] }>();
	for (const time of [1, 2, 3])
		queue.enqueue({ time, eyes: ["front", "rear"] });
	expect(queue.takeTarget((pair) => pair.time === 0)).toBeNull();
	expect(queue).toHaveLength(3);
	const selected = queue.takeTarget((pair) => pair.time === 2);
	expect(selected?.skipped.map((pair) => pair.eyes)).toEqual([
		["front", "rear"],
	]);
	expect(selected?.output.time).toBe(2);
	expect(
		queue.takeTarget(
			() => false,
			(pair) => pair.time < 4,
		)?.output.time,
	).toBe(3);
	expect(queue).toHaveLength(0);
});

test("one active operation and one latest request; superseded requests settle without waiting for IO", async () => {
	const queue = new CodecWorkQueue();
	const io = Promise.withResolvers<void>();
	const calls: number[] = [];
	const first = queue.runLatest(async (current) => {
		calls.push(1);
		await io.promise;
		return current() ? 1 : null;
	}, null);
	const second = queue.runLatest(async () => {
		calls.push(2);
		return 2;
	}, null);
	const third = queue.runLatest(async () => {
		calls.push(3);
		return 3;
	}, null);
	expect(await second).toBeNull();
	let drained = false;
	const drain = queue.drain().then(() => {
		drained = true;
	});
	await Promise.resolve();
	expect(drained).toBe(false);
	io.resolve();
	expect(await first).toBeNull();
	expect(await third).toBe(3);
	await drain;
	expect(queue.busy).toBe(false);
	expect(calls).toEqual([1, 3]);
});

test("invalidation cancels queued work and drains active work even after rejection", async () => {
	const queue = new CodecWorkQueue();
	const io = Promise.withResolvers<void>();
	const first = queue.runLatest(async () => {
		await io.promise;
		throw new Error("codec");
	}, null);
	const failure = first.catch((error: unknown) => error);
	const second = queue.runLatest(async () => 2, null);
	queue.invalidate();
	expect(await second).toBeNull();
	const drain = queue.drain();
	io.resolve();
	expect(await failure).toEqual(new Error("codec"));
	await drain;
	expect(await queue.runLatest(async () => 4, null)).toBe(4);
});

test("independent preview/cover/export resource scopes never retire another owner's same key", async () => {
	const preview = new CodecResourceScope<string>();
	const textures = new CodecResourceScope<string>();
	const decoders = new CodecResourceScope<string>();
	const events: string[] = [];
	preview.use("frame", () => {
		events.push("preview");
	});
	textures.use("frame", () => {
		events.push("texture");
	});
	decoders.use("clip", () => {
		events.push("decoder");
	});
	textures.beginFrame();
	decoders.beginFrame();
	await textures.retireUnused();
	await decoders.retireUnused();
	expect(events).toEqual(["texture", "decoder"]);
	await textures.dispose();
	expect(events).toHaveLength(2);
	await preview.dispose();
	expect(events).toEqual(["texture", "decoder", "preview"]);
});

test("reused resources stay alive and failed release stays owned for retry while siblings drain", async () => {
	const scope = new CodecResourceScope<string>();
	let fail = true;
	let sibling = 0;
	scope.use("broken", () => {
		if (fail) throw new Error("device");
	});
	scope.use("sibling", () => {
		sibling++;
	});
	scope.beginFrame();
	scope.use("sibling", () => {
		throw new Error("must keep original disposer");
	});
	await expect(scope.retireUnused()).rejects.toThrow(
		"Codec resource retirement failed",
	);
	expect(scope.size).toBe(2);
	fail = false;
	await scope.dispose();
	expect(sibling).toBe(1);
	expect(scope.size).toBe(0);
});

test("frame capacity accounts for all owners in its domain and native held outputs", () => {
	const web = new CodecBufferBudget(() => 120);
	const native = new CodecBufferBudget(() => 120);
	web.register("a", { bytesPerOutput: 10, minimum: 1 });
	let changes = 0;
	web.subscribe(() => changes++);
	web.register("b", { bytesPerOutput: 20, minimum: 1 });
	expect(web.capacity("a")).toBe(4);
	expect(web.capacity("b")).toBe(4);
	native.register("a", {
		bytesPerOutput: 20,
		minimum: 1,
		maximum: 3,
		reservedOutputs: 2,
	});
	expect(native.capacity("a")).toBe(3);
	native.register("b", {
		bytesPerOutput: 40,
		minimum: 1,
		maximum: 3,
		reservedOutputs: 2,
	});
	expect(native.capacity("a")).toBe(1);
	expect(web.capacity("a")).toBe(4);
	web.unregister("b");
	expect(web.capacity("a")).toBe(12);
	expect(changes).toBe(2);
	expect(() =>
		web.register("bad", { bytesPerOutput: 0, minimum: 1 }),
	).toThrow();
});

test("byte/entry limits and idempotent leases apply to isolated thumbnail/pixel budgets", () => {
	const budget = new CodecByteBudget(100, 1);
	const release = budget.reserve(80);
	expect(release).not.toBeNull();
	expect(budget.reserve(1)).toBeNull();
	release?.();
	release?.();
	expect(budget.usedBytes).toBe(0);
	expect(budget.reserve(101)).toBeNull();
	expect(budget.reserve(Number.NaN)).toBeNull();
	expect(budget.reserve(100)).not.toBeNull();
});
