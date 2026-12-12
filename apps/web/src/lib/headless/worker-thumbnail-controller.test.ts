import { afterEach, expect, test } from "bun:test";
import type { MediaAsset } from "@/lib/media/types";
import type { ThumbnailWorkerEvent } from "@/services/thumbnail-cache/worker-protocol";
import { WorkerThumbnailController } from "./worker-thumbnail-controller";

const asset: MediaAsset = {
	id: "video",
	name: "video.mp4",
	type: "video",
	size: 0,
	lastModified: 1,
	source: { kind: "file", file: new File([], "video.mp4") },
};
const request = { asset, targetFrameCount: 2, frameHeight: 96 };
const plan = {
	frameCount: 2,
	frameWidthPx: 96,
	frameAspectRatio: 1,
	sourceDurationSec: 2,
};

const turns: Array<() => void> = [];
const yieldTurn = () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	turns.push(resolve);
	return promise;
};
afterEach(() => {
	turns.length = 0;
});

async function turn(): Promise<void> {
	for (const run of turns.splice(0)) run();
	await Promise.resolve();
}

test("first preview, playback and export each take priority over the next cold step", async () => {
	let steps = 0;
	let released = 0;
	const controller = new WorkerThumbnailController(
		async function* (): AsyncIterable<ThumbnailWorkerEvent> {
			try {
				steps += 1;
				yield { type: "plan", plan };
				steps += 1;
				yield { type: "complete" };
			} finally {
				released += 1;
			}
		},
		yieldTurn,
	);
	controller.openSession("session");
	controller.setSurface("session", "preview", true);
	controller.expectPreview("session", true);
	const job = controller.start("session", request);
	const first = controller.next("session", job);
	await turn();
	expect(steps).toBe(0);
	const previewGeneration = controller.beginPreview("session");
	controller.finishPreview("session", previewGeneration, true);
	expect(await first).toEqual({ type: "plan", plan });
	controller.setPlayback("session", true);
	const next = controller.next("session", job);
	await turn();
	expect(steps).toBe(1);
	controller.setExporting(true);
	controller.setPlayback("session", false);
	await turn();
	expect(steps).toBe(1);
	controller.setExporting(false);
	expect(await next).toEqual({ type: "complete" });
	expect(released).toBe(1);
	await controller.dispose();
});

test("main-thread preview gates playback and ignores stale render completion", async () => {
	let steps = 0;
	const controller = new WorkerThumbnailController(
		async function* (): AsyncIterable<ThumbnailWorkerEvent> {
			steps += 1;
			yield { type: "plan", plan };
			yield { type: "complete" };
		},
		yieldTurn,
	);
	controller.openSession("session");
	controller.setSurface("session", "main-thread-preview", true);
	controller.expectPreview("session", true);
	controller.setPlayback("session", true);
	const job = controller.start("session", request);
	const first = controller.next("session", job);
	await turn();
	expect(steps).toBe(0);

	const oldGeneration = controller.beginPreview("session");
	controller.expectPreview("session", true);
	const currentGeneration = controller.beginPreview("session");
	controller.finishPreview("session", currentGeneration, true);
	controller.setPlayback("session", false);
	await turn();
	expect(steps).toBe(0);
	controller.finishPreview("session", oldGeneration, false);
	await turn();
	expect(steps).toBe(1);
	expect(await first).toEqual({ type: "plan", plan });
	const last = controller.next("session", job);
	await turn();
	expect(await last).toEqual({ type: "complete" });
	await controller.dispose();
});

test("stale successful preview cannot release a newer pending generation", async () => {
	let steps = 0;
	const controller = new WorkerThumbnailController(
		async function* (): AsyncIterable<ThumbnailWorkerEvent> {
			steps += 1;
			yield { type: "plan", plan };
			yield { type: "complete" };
		},
		yieldTurn,
	);
	controller.openSession("session");
	controller.setSurface("session", "main-thread-preview", true);
	controller.expectPreview("session", true);
	const job = controller.start("session", request);
	const first = controller.next("session", job);
	await turn();
	expect(steps).toBe(0);

	const staleGeneration = controller.beginPreview("session");
	controller.expectPreview("session", true);
	controller.finishPreview("session", staleGeneration, true);
	await turn();
	expect(steps).toBe(0);

	const currentGeneration = controller.beginPreview("session");
	controller.finishPreview("session", currentGeneration, true);
	expect(await first).toEqual({ type: "plan", plan });
	const last = controller.next("session", job);
	await turn();
	expect(await last).toEqual({ type: "complete" });
	await controller.dispose();
});

test("host source preparation waits for preview and is cancelled with its session", async () => {
	const controller = new WorkerThumbnailController(
		async function* (): AsyncIterable<ThumbnailWorkerEvent> {
			yield { type: "complete" };
		},
		yieldTurn,
	);
	controller.openSession("session");
	controller.setSurface("session", "preview", true);
	controller.expectPreview("session", true);
	let copies = 0;
	const preparing = controller
		.waitForHostIdle("session", "video", "host-a")
		.then(() => {
			copies++;
		});
	await turn();
	expect(copies).toBe(0);
	controller.setSurface("session", "preview", false);
	await preparing;
	expect(copies).toBe(1);
	const queuedJob = controller.start("session", request);
	const queued = controller.next("session", queuedJob);
	await turn();
	controller.releaseHostIdle("session", "host-a");
	expect(await queued).toEqual({ type: "complete" });
	controller.setExporting(true);
	const blocked = controller.waitForHostIdle("session", "video", "host-b");
	const rejected = blocked.catch((error: unknown) => {
		controller.releaseHostIdle("session", "host-b");
		return error;
	});
	await turn();
	await controller.disposeSession("session");
	expect(await rejected).toMatchObject({ name: "AbortError" });
});

test("media removal waits for the in-flight host copy before admitting another cold job", async () => {
	const controller = new WorkerThumbnailController(
		async function* (): AsyncIterable<ThumbnailWorkerEvent> {
			yield { type: "complete" };
		},
		yieldTurn,
	);
	controller.openSession("session");
	const admitted = controller.waitForHostIdle("session", "video", "host-copy");
	await turn();
	await admitted;
	await controller.cancelStreams("session");
	let drained = false;
	const drain = controller.cancelMedia("session", "video").then(() => {
		drained = true;
	});
	const next = controller.start("session", request);
	const result = controller.next("session", next);
	await turn();
	expect(drained).toBe(false);
	controller.releaseHostIdle("session", "host-copy");
	await drain;
	expect(await result).toEqual({ type: "complete" });
	await controller.dispose();
});

test("a waiting poster and strip get a turn after the first frame of a long strip", async () => {
	const longPlan = { ...plan, frameCount: 3 };
	const bitmap = { width: 96, height: 96, close() {} } as ImageBitmap;
	const opened: string[] = [];
	let active = 0;
	const controller = new WorkerThumbnailController(async function* (
		_sessionId,
		request,
	): AsyncIterable<ThumbnailWorkerEvent> {
		expect(active).toBe(0);
		active++;
		const sourcePlan = { ...longPlan, frameCount: request.targetFrameCount };
		const indices =
			request.resume?.missing ??
			Array.from({ length: sourcePlan.frameCount }, (_, index) => index);
		opened.push(`${request.asset.id}:${indices.join(",")}`);
		try {
			yield { type: "plan", plan: sourcePlan };
			for (const frameIndex of indices)
				yield { type: "frame", frameIndex, bitmap };
			yield { type: "complete" };
		} finally {
			active--;
		}
	}, yieldTurn);
	controller.openSession("session");
	const long = controller.start("session", {
		...request,
		targetFrameCount: 3,
		resume: { plan: longPlan, missing: [0, 2] },
	});
	const poster = controller.start("session", {
		...request,
		asset: { ...asset, id: "poster" },
		targetFrameCount: 1,
	});
	const strip = controller.start("session", {
		...request,
		asset: { ...asset, id: "strip" },
	});
	const pull = async (jobId: string) => {
		const next = controller.next("session", jobId);
		await turn();
		return next;
	};
	try {
		expect(await pull(long)).toEqual({ type: "plan", plan: longPlan });
		const posterPlan = pull(poster);
		const stripPlan = pull(strip);
		expect(await pull(long)).toMatchObject({ type: "frame", frameIndex: 0 });
		expect(await posterPlan).toMatchObject({ type: "plan" });
		const continuingLong = pull(long);
		expect(await pull(poster)).toMatchObject({ type: "frame", frameIndex: 0 });
		await controller.cancel("session", poster);
		expect(await stripPlan).toMatchObject({ type: "plan" });
		expect(await pull(strip)).toMatchObject({ type: "frame", frameIndex: 0 });
		expect(await continuingLong).toMatchObject({
			type: "frame",
			frameIndex: 2,
		});
		expect(await pull(long)).toEqual({ type: "complete" });
		expect(opened).toEqual(["video:0,2", "poster:0", "strip:0,1", "video:2"]);
	} finally {
		await controller.dispose();
	}
});

test("a cancelled queued job never acquires decoders and cannot hold the following job", async () => {
	let opened = 0;
	const controller = new WorkerThumbnailController(
		async function* (): AsyncIterable<ThumbnailWorkerEvent> {
			opened += 1;
			yield { type: "complete" };
		},
		yieldTurn,
	);
	controller.openSession("session");
	controller.setSurface("session", "preview", true);
	controller.setPlayback("session", true);
	const cancelled = controller.start("session", request);
	const pending = controller.next("session", cancelled);
	const rejected = pending.then(
		() => {
			throw new Error("Cancelled job unexpectedly succeeded");
		},
		(error: unknown) => error,
	);
	const cancelling = controller.cancel("session", cancelled);
	await turn();
	await cancelling;
	expect(await rejected).toMatchObject({ name: "AbortError" });
	expect(opened).toBe(0);
	controller.setPlayback("session", false);
	const following = controller.start("session", request);
	const completed = controller.next("session", following);
	await turn();
	expect(await completed).toEqual({ type: "complete" });
	expect(opened).toBe(1);
	await controller.dispose();
});

test("overlapping cancellations keep the decoder slot until its iterator closes", async () => {
	const closing = Promise.withResolvers<void>();
	const drained = Promise.withResolvers<void>();
	let followingOpened = false;
	const controller = new WorkerThumbnailController(async function* (
		_sessionId,
		request,
	): AsyncIterable<ThumbnailWorkerEvent> {
		if (request.asset.id === "following") {
			followingOpened = true;
			yield { type: "complete" };
			return;
		}
		try {
			yield { type: "plan", plan };
		} finally {
			closing.resolve();
			await drained.promise;
		}
	}, yieldTurn);
	controller.openSession("session");
	const first = controller.start("session", request);
	const following = controller.start("session", {
		...request,
		asset: { ...asset, id: "following" },
	});
	try {
		const initial = controller.next("session", first);
		await turn();
		await initial;
		const cancellation = controller.cancel("session", first);
		await closing.promise;
		const surfaceDrain = controller.cancel("session", first);
		const result = controller.next("session", following);
		await turn();
		expect(followingOpened).toBe(false);
		drained.resolve();
		await Promise.all([cancellation, surfaceDrain]);
		expect(await result).toEqual({ type: "complete" });
	} finally {
		drained.resolve();
		await controller.dispose();
	}
});

test("one cold owner and one result in flight survive slow consumers and session disposal", async () => {
	let live = 0;
	let peak = 0;
	const controller = new WorkerThumbnailController(
		async function* (): AsyncIterable<ThumbnailWorkerEvent> {
			live += 1;
			peak = Math.max(peak, live);
			try {
				yield { type: "plan", plan };
				yield { type: "complete" };
			} finally {
				live -= 1;
			}
		},
		yieldTurn,
	);
	controller.openSession("session");
	const a = controller.start("session", request);
	const b = controller.start("session", request);
	const first = controller.next("session", a);
	await turn();
	await first;
	const blocked = controller.next("session", b);
	const rejected = blocked.then(
		() => {
			throw new Error("Disposed job unexpectedly succeeded");
		},
		(error: unknown) => error,
	);
	await turn();
	expect(live).toBe(1);
	await expect(controller.next("session", b)).rejects.toThrow(
		"already in flight",
	);
	await controller.disposeSession("session");
	expect(await rejected).toMatchObject({ name: "AbortError" });
	expect(live).toBe(0);
	expect(peak).toBe(1);
	await expect(controller.next("session", a)).rejects.toThrow("unavailable");
});
