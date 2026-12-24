import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AssetThumbnailPlan } from "@rimecut/api";
import type { MediaAsset } from "@/lib/media/types";
import {
	stitchedFilmstripCover,
	ThumbnailStripCache,
	thumbnailSourceKey,
} from "../service";
import type {
	ThumbnailWorkerEvent,
	ThumbnailWorkerRequest,
} from "../worker-protocol";
import { MAX_STRIP_ATLAS_DIMENSION_PX } from "../worker-protocol";
import { THUMBNAIL_ATLAS_PIXEL_BYTES } from "../pixel-budget";

const originalCanvas = Object.getOwnPropertyDescriptor(
	globalThis,
	"OffscreenCanvas",
);
const originalRaf = globalThis.requestAnimationFrame;
const originalCaf = globalThis.cancelAnimationFrame;
let nextRaf = 0;
const rafs = new Map<number, FrameRequestCallback>();
const canvases: TestCanvas[] = [];
let peakAtlasBytes = 0;
const cleanup: Array<() => void> = [];

test("a saved panorama cover uses the bounded Worker interval before planning", () => {
	const asset: MediaAsset = {
		...makeAsset("saved-stitched"),
		duration: 210,
		panoramic: { projection: "fisheye", needsStitching: true, trackCount: 2 },
		thumbnailUrl: "cover",
		telemetryStatus: "pending",
		telemetryFingerprint: "same-input",
		thumbnailTelemetryFingerprint: "same-input",
	};
	expect(stitchedFilmstripCover(asset)).toEqual({
		url: "cover",
		sourceEndSec: 10,
	});
	expect(
		stitchedFilmstripCover({ ...asset, telemetryFingerprint: "changed-input" }),
	).toBeUndefined();
});

class TestCanvas {
	private w: number;
	private h: number;
	readonly draws: Array<{ bitmap: ImageBitmap; closedAtDraw: boolean }> = [];
	constructor(width: number, height: number) {
		this.w = width;
		this.h = height;
		canvases.push(this);
		this.recordBytes();
	}
	get width() {
		return this.w;
	}
	set width(value: number) {
		this.w = value;
		this.recordBytes();
	}
	get height() {
		return this.h;
	}
	set height(value: number) {
		this.h = value;
		this.recordBytes();
	}
	getContext() {
		return {
			drawImage: (bitmap: ImageBitmap & { closed?: boolean }) => {
				this.draws.push({ bitmap, closedAtDraw: bitmap.closed === true });
			},
		};
	}
	private recordBytes() {
		peakAtlasBytes = Math.max(
			peakAtlasBytes,
			canvases.reduce(
				(bytes, canvas) => bytes + canvas.width * canvas.height * 4,
				0,
			),
		);
	}
}

beforeEach(() => {
	canvases.length = 0;
	peakAtlasBytes = 0;
	rafs.clear();
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: TestCanvas,
	});
	globalThis.requestAnimationFrame = (callback) => {
		const id = ++nextRaf;
		rafs.set(id, callback);
		return id;
	};
	globalThis.cancelAnimationFrame = (id) => {
		rafs.delete(id);
	};
});

afterEach(async () => {
	for (const dispose of cleanup.splice(0)) dispose();
	await advance();
	if (originalCanvas)
		Object.defineProperty(globalThis, "OffscreenCanvas", originalCanvas);
	else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
	globalThis.requestAnimationFrame = originalRaf;
	globalThis.cancelAnimationFrame = originalCaf;
	rafs.clear();
});

function makeAsset(id: string): MediaAsset {
	const file = new File([id], `${id}.mp4`, {
		type: "video/mp4",
		lastModified: 1,
	});
	return {
		id,
		name: file.name,
		type: "video",
		source: { kind: "file", file },
		size: file.size,
		lastModified: file.lastModified,
		duration: 10,
	};
}

const plan: AssetThumbnailPlan = {
	frameCount: 3,
	frameWidthPx: 171,
	frameAspectRatio: 16 / 9,
	sourceDurationSec: 10,
};

function frame(frameIndex: number) {
	const bitmap = {
		width: 171,
		height: 96,
		closed: false,
		close() {
			this.closed = true;
		},
	};
	return { type: "frame" as const, frameIndex, bitmap };
}

type Job = {
	signal: AbortSignal;
	resume: ThumbnailWorkerRequest["resume"];
	targetFrameCount: number;
	hasStitchedCover?: true;
	send: (event: ThumbnailWorkerEvent | Error) => void;
};

function createCache() {
	const jobs: Job[] = [];
	const stream = async function* ({
		signal,
		resume,
		targetFrameCount,
		hasStitchedCover,
	}: ThumbnailWorkerRequest & { signal: AbortSignal }) {
		const events: Array<ThumbnailWorkerEvent | Error> = [];
		let deliver: ((event: ThumbnailWorkerEvent | Error) => void) | null = null;
		jobs.push({
			signal,
			resume,
			targetFrameCount,
			hasStitchedCover,
			send(event) {
				if (deliver) {
					const resolve = deliver;
					deliver = null;
					resolve(event);
				} else events.push(event);
			},
		});
		while (true) {
			let event = events.shift();
			if (!event) {
				const { promise, resolve } = Promise.withResolvers<
					ThumbnailWorkerEvent | Error
				>();
				deliver = resolve;
				event = await promise;
			}
			if (event instanceof Error) throw event;
			yield event;
			if (event.type === "complete") return;
		}
	};
	const cache = new ThumbnailStripCache(stream);
	cleanup.push(() => {
		cache.clearAll();
		for (const job of jobs) job.send({ type: "complete" });
	});
	return { cache, jobs };
}

async function advance() {
	// Drain bounded async-generator handoffs, not timer delays or an unbounded polling loop.
	for (let turn = 0; turn < 16; turn++) await Promise.resolve();
}

function flushFrame() {
	const callbacks = [...rafs.values()];
	rafs.clear();
	for (const callback of callbacks) callback(performance.now());
}

describe("visible thumbnail demand", () => {
	test("subscriptions alone stay cold; clips share demand, blit then close, and cancel when hidden", async () => {
		const { cache, jobs } = createCache();
		const asset = makeAsset("shared");
		let notifications = 0;
		let unrelatedNotifications = 0;
		const unsubscribe = cache.subscribeMediaId({
			mediaId: asset.id,
			listener: () => {
				notifications++;
			},
		});
		const unsubscribeOther = cache.subscribeMediaId({
			mediaId: "offscreen",
			listener: () => {
				unrelatedNotifications++;
			},
		});
		expect(jobs).toHaveLength(0);
		const releaseA = cache.retain({ asset });
		const releaseB = cache.retain({ asset });
		expect(jobs).toHaveLength(1);
		const first = frame(0);
		jobs[0].send({ type: "plan", plan });
		jobs[0].send(first);
		await advance();
		const snapshot = cache.peek({ mediaId: asset.id });
		expect(snapshot?.sampledMask).toEqual([true, false, false]);
		expect(cache.peek({ mediaId: asset.id })).toBe(snapshot);
		expect(canvases[0].draws[0].closedAtDraw).toBe(false);
		expect(first.bitmap.closed).toBe(true);
		flushFrame();
		expect(notifications).toBe(1);
		expect(unrelatedNotifications).toBe(0);
		expect(rafs.size).toBe(0);
		releaseA();
		expect(jobs[0].signal.aborted).toBe(false);
		releaseB();
		expect(jobs[0].signal.aborted).toBe(true);
		const late = frame(1);
		jobs[0].send(late);
		await advance();
		expect(late.bitmap.closed).toBe(true);
		expect(cache.peek({ mediaId: asset.id })?.sampledCount).toBe(1);
		const releaseVisible = cache.retain({ asset });
		expect(jobs).toHaveLength(2);
		expect(jobs[1].resume).toEqual({ plan, missing: [1, 2] });
		jobs[1].send({ type: "plan", plan });
		jobs[1].send(frame(1));
		jobs[1].send(frame(2));
		jobs[1].send({ type: "complete" });
		await advance();
		expect(cache.peek({ mediaId: asset.id })?.sampledMask).toEqual([
			true,
			true,
			true,
		]);
		expect(cache.peek({ mediaId: asset.id })?.complete).toBe(true);
		releaseVisible();
		cache.clearSource({ mediaId: asset.id });
		expect(cache.peek({ mediaId: asset.id })).toBeNull();
		expect(canvases[0].width).toBe(0);
		unsubscribe();
		unsubscribeOther();
	});

	test("poster patches reuse pixels while replacing immutable gyro metadata rebuilds them", async () => {
		const { cache, jobs } = createCache();
		const gyro = {
			hasImu: true,
			imu: new Float64Array(32),
			poses: new Float64Array(32),
			toJSON() {
				throw new Error("Raw telemetry must not be serialized on Main");
			},
		};
		const file = new File(["versioned"], "versioned.mp4", {
			type: "video/mp4",
			lastModified: 1,
		});
		const asset: MediaAsset = {
			id: "versioned",
			name: file.name,
			type: "video",
			source: { kind: "file", file },
			size: file.size,
			lastModified: file.lastModified,
			duration: 10,
			gyro,
		};
		const releaseOriginal = cache.retain({ asset });
		jobs[0].send({ type: "plan", plan });
		jobs[0].send(frame(0));
		jobs[0].send(frame(1));
		jobs[0].send(frame(2));
		jobs[0].send({ type: "complete" });
		await advance();
		const snapshot = cache.peek({ mediaId: asset.id });
		const releasePoster = cache.retain({
			asset: { ...asset, url: "blob:new", thumbnailUrl: "poster" },
		});
		expect(cache.peek({ mediaId: asset.id })).toBe(snapshot);
		expect(jobs).toHaveLength(1);
		const corrected: MediaAsset = { ...asset, gyro: { ...gyro } };
		const releaseCorrected = cache.retain({ asset: corrected });
		expect(
			cache.peek({
				mediaId: asset.id,
				sourceKey: thumbnailSourceKey({ asset }),
			}),
		).toBeNull();
		expect(canvases[0].width).toBe(0);
		expect(jobs).toHaveLength(2);
		releaseOriginal();
		releasePoster();
		expect(jobs[1].signal.aborted).toBe(false);
		const replacement: MediaAsset = {
			...corrected,
			source: makeAsset("new-bytes").source,
		};
		const releaseReplacement = cache.retain({ asset: replacement });
		expect(jobs[1].signal.aborted).toBe(true);
		const stale = frame(0);
		jobs[1].send(stale);
		await advance();
		expect(stale.bitmap.closed).toBe(true);
		expect(cache.peek({ mediaId: asset.id })).toBeNull();
		releaseCorrected();
		releaseReplacement();
	});

	test("a surface rebind retains the atlas while the new stream fills its missing cells", async () => {
		const { cache, jobs } = createCache();
		const asset = makeAsset("surface-rebind");
		const release = cache.retain({ asset });
		jobs[0].send({ type: "plan", plan });
		jobs[0].send(frame(0));
		await advance();
		const atlas = cache.peek({ mediaId: asset.id })?.atlas;
		expect(atlas).toBeTruthy();

		cache.invalidateWorker(true);
		expect(jobs[0].signal.aborted).toBe(true);
		expect(cache.peek({ mediaId: asset.id })?.atlas).toBe(atlas);
		const stale = frame(2);
		jobs[0].send(stale);
		await advance();
		expect(stale.bitmap.closed).toBe(true);
		expect(cache.peek({ mediaId: asset.id })?.sampledMask).toEqual([
			true,
			false,
			false,
		]);
		expect(jobs[1].resume).toEqual({ plan, missing: [1, 2] });

		jobs[1].send({ type: "plan", plan });
		jobs[1].send(frame(1));
		jobs[1].send(frame(2));
		jobs[1].send({ type: "complete" });
		await advance();
		flushFrame();
		const completedSnapshot = cache.peek({ mediaId: asset.id });
		let notifications = 0;
		const unsubscribe = cache.subscribeMediaId({
			mediaId: asset.id,
			listener: () => {
				notifications++;
			},
		});
		cache.invalidateWorker(true);
		flushFrame();
		expect(cache.peek({ mediaId: asset.id })).toBe(completedSnapshot);
		expect(cache.peek({ mediaId: asset.id })).toMatchObject({
			atlas,
			complete: true,
		});
		expect(notifications).toBe(0);
		expect(jobs).toHaveLength(2);
		// Off-screen completed strips also stay cached across preserveAtlas transitions.
		release();
		cache.invalidateWorker(true);
		flushFrame();
		expect(cache.peek({ mediaId: asset.id })).toBe(completedSnapshot);
		expect(canvases[0].width).toBeGreaterThan(0);
		expect(notifications).toBe(0);
		const releaseAgain = cache.retain({ asset });
		expect(jobs).toHaveLength(2);
		releaseAgain();
		unsubscribe();
	});

	test("preserveAtlas invalidation retries a previously failed build without dropping drawn cells", async () => {
		const warning = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { cache, jobs } = createCache();
			const asset = makeAsset("failed-then-switched");
			let notifications = 0;
			const unsubscribe = cache.subscribeMediaId({
				mediaId: asset.id,
				listener: () => {
					notifications++;
				},
			});
			const release = cache.retain({ asset });
			jobs[0].send({ type: "plan", plan });
			jobs[0].send(frame(0));
			jobs[0].send(new Error("native decoder failed"));
			await advance();
			flushFrame();
			const atlas = cache.peek({ mediaId: asset.id })?.atlas;
			expect(cache.peek({ mediaId: asset.id })).toMatchObject({
				atlas,
				complete: true,
				sampledMask: [true, false, false],
			});
			notifications = 0;

			cache.invalidateWorker(true);
			flushFrame();
			expect(notifications).toBe(1);
			expect(cache.peek({ mediaId: asset.id })).toMatchObject({
				atlas,
				complete: false,
				sampledMask: [true, false, false],
			});
			expect(jobs).toHaveLength(2);
			expect(jobs[1].resume).toEqual({ plan, missing: [1, 2] });
			jobs[1].send({ type: "plan", plan });
			jobs[1].send(frame(1));
			jobs[1].send(frame(2));
			jobs[1].send({ type: "complete" });
			await advance();
			expect(cache.peek({ mediaId: asset.id })).toMatchObject({
				atlas,
				complete: true,
				sampledMask: [true, true, true],
			});
			release();
			unsubscribe();
		} finally {
			warning.mockRestore();
		}
	});

	test("Worker invalidation restarts retained demand; a partial failure does not retry on notification", async () => {
		const warning = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { cache, jobs } = createCache();
			const asset = makeAsset("worker-generation");
			const release = cache.retain({ asset });
			jobs[0].send({ type: "plan", plan });
			jobs[0].send(frame(0));
			await advance();
			cache.invalidateWorker();
			expect(jobs[0].signal.aborted).toBe(true);
			expect(cache.peek({ mediaId: asset.id })).toBeNull();
			const old = frame(1);
			jobs[0].send(old);
			await advance();
			expect(old.bitmap.closed).toBe(true);
			expect(jobs).toHaveLength(2);
			jobs[1].send({ type: "plan", plan });
			expect(jobs[1].resume).toBeUndefined();
			jobs[1].send(frame(2));
			jobs[1].send(new Error("decoder unavailable"));
			await advance();
			const partial = cache.peek({ mediaId: asset.id });
			expect(partial?.sampledMask).toEqual([false, false, true]);
			expect(partial?.complete).toBe(true);
			flushFrame();
			await advance();
			expect(jobs).toHaveLength(2);
			release();
			const releaseRetry = cache.retain({ asset });
			expect(jobs).toHaveLength(3);
			expect(jobs[2].resume).toEqual({ plan, missing: [0, 1] });
			releaseRetry();
		} finally {
			warning.mockRestore();
		}
	});

	test("wide strips and active demand stay within the atlas budget", async () => {
		const { cache, jobs } = createCache();
		const releases = Array.from({ length: 30 }, (_, index) =>
			cache.retain({ asset: makeAsset(`budget-${index}`) }),
		);
		// Finish admitted jobs; remaining visible sources must wait rather than evict live pixels.
		for (let index = 0; index < jobs.length; index++) {
			jobs[index].send({ type: "plan", plan: { ...plan, frameCount: 96 } });
			for (let cell = 0; cell < 96; cell++) jobs[index].send(frame(cell));
			jobs[index].send({ type: "complete" });
			for (let batch = 0; batch < 14; batch++) await advance();
		}
		expect(jobs.length).toBeLessThan(releases.length);
		expect(peakAtlasBytes).toBeLessThanOrEqual(THUMBNAIL_ATLAS_PIXEL_BYTES);
		for (const canvas of canvases)
			expect(canvas.width).toBeLessThanOrEqual(MAX_STRIP_ATLAS_DIMENSION_PX);
		const admitted = jobs.length;
		releases[0]();
		expect(jobs.length).toBeGreaterThan(admitted);
		for (const release of releases) release();
		cache.clearAll();
		expect(
			canvases.every((canvas) => canvas.width === 0 && canvas.height === 0),
		).toBe(true);
	});
});

test.each([
	"poster-first",
	"strip-first",
	"saved",
	"saved-no-telemetry",
] as const)("stitched cover fills sample zero without a second decode (%s)", async (order) => {
	const { cache, jobs } = createCache();
	const imageUrl = "data:image/jpeg;base64,cover";
	const hasSavedCover = order === "saved" || order === "saved-no-telemetry";
	const fingerprint =
		order === "saved-no-telemetry" ? undefined : "stitched-calibration";
	const asset: MediaAsset = {
		...makeAsset("stitched"),
		panoramic: { projection: "fisheye", needsStitching: true },
		telemetryStatus: fingerprint ? "ready" : undefined,
		telemetryFingerprint: fingerprint,
		...(hasSavedCover
			? {
					thumbnailUrl: imageUrl,
					thumbnailTelemetryFingerprint: fingerprint,
				}
			: {}),
	};
	const panoramaPlan: AssetThumbnailPlan = {
		frameCount: 3,
		frameWidthPx: 192,
		frameAspectRatio: 2,
		sourceDurationSec: 10,
	};
	const cover = frame(0);
	cover.bitmap.width = 192;
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const originalImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
	const restores = (
		name: "document" | "Image",
		descriptor: PropertyDescriptor | undefined,
	) =>
		descriptor
			? Object.defineProperty(globalThis, name, descriptor)
			: Reflect.deleteProperty(globalThis, name);
	cleanup.push(() => {
		restores("document", originalDocument);
		restores("Image", originalImage);
	});
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			createElement: () => ({
				getContext: () => ({ drawImage() {} }),
				toDataURL: () => imageUrl,
			}),
		},
	});
	Object.defineProperty(globalThis, "Image", {
		configurable: true,
		value: class {
			naturalWidth = 192;
			naturalHeight = 96;
			async decode() {}
		},
	});
	const requestPoster = () =>
		cache.stitchedCover({ asset, signal: new AbortController().signal });
	const posterBefore = order === "poster-first" ? requestPoster() : undefined;
	const release = cache.retain({ asset });
	cleanup.push(release);
	const poster = posterBefore ?? requestPoster();
	if (!hasSavedCover) {
		expect(jobs.map((job) => job.targetFrameCount)).toEqual([1]);
		jobs[0].send(cover as ThumbnailWorkerEvent);
		expect(await poster).toBe(imageUrl);
		expect(cover.bitmap.closed).toBe(true);
	}
	await advance();
	expect(jobs.map((job) => job.targetFrameCount)).toEqual(
		hasSavedCover ? [10] : [1, 10],
	);
	const strip = jobs.at(-1);
	if (!strip) throw new Error("Expected a filmstrip job");
	expect(strip.hasStitchedCover).toBe(true);
	strip.send({ type: "plan", plan: panoramaPlan });
	await advance();
	expect(cache.peek({ mediaId: asset.id })?.sampledMask).toEqual([
		true,
		false,
		false,
	]);
	expect(canvases[0]?.draws).toHaveLength(1);
	strip.send(frame(1) as ThumbnailWorkerEvent);
	strip.send(frame(2) as ThumbnailWorkerEvent);
	strip.send({ type: "complete" });
	await advance();
	expect(cache.peek({ mediaId: asset.id })).toMatchObject({
		sampledCount: 3,
		complete: true,
		sampledMask: [true, true, true],
	});
});
