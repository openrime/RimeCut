import { expect, test } from "bun:test";
import { PreviewCaptureQueue } from "./preview-capture-queue";

test("keeps one successor until its capture finishes", async () => {
	const queue = new PreviewCaptureQueue();
	const gpu = Promise.withResolvers<void>();
	expect(queue.schedule(1, "scene", () => gpu.promise)).toBe(true);
	expect(queue.schedule(2, "scene", async () => {})).toBe(false);
	const next = queue.consume("scene");
	expect(queue.schedule(3, "scene", async () => {})).toBe(false);
	gpu.resolve();
	expect(await next).toBe(1);
	expect(await queue.consume("scene")).toBe(1);
	expect(queue.schedule(4, "scene", async () => {})).toBe(true);
	expect(await queue.consume("scene")).toBe(4);
	expect(await queue.consume("after seek")).toBeUndefined();
	expect(await queue.consume("scene")).toBeUndefined();
});

test("invalidates on key change and drains the old GPU work", async () => {
	const queue = new PreviewCaptureQueue();
	const gpu = Promise.withResolvers<void>();
	const started = Promise.withResolvers<AbortSignal>();
	queue.schedule(1, "before seek", (signal) => {
		started.resolve(signal);
		return gpu.promise;
	});
	const signal = await started.promise;
	const next = queue.consume("after seek");
	expect(signal.aborted).toBe(true);
	expect(queue.schedule(2, "after seek", async () => {})).toBe(false);
	gpu.resolve();
	expect(await next).toBeUndefined();

	queue.schedule(3, "after seek", async () => {});
	const matching = queue.consume("after seek");
	queue.cancel();
	expect(await matching).toBeUndefined();
	const retired = queue.generation;
	queue.cancel();
	expect(queue.schedule(4, "after seek", async () => {}, retired)).toBe(false);
});
