import { setWorkerNativeBinaryInvoke } from "../../lib/headless/worker-native-binary";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as admission from "./source-admission";
import { initNativePipeline } from "./init-pipeline";
import {
	NativeProducer,
	setNativeVideoInvokeExecutor,
	resumeNativeProducers,
	releaseNativeProducers,
} from "./native-producer";

const previousVideoFrame = globalThis.VideoFrame;
let admissionSpy: ReturnType<
	typeof spyOn<typeof admission, "validateCodecSource">
>;
class PixelFrame {
	readonly displayWidth: number;
	readonly displayHeight: number;
	readonly timestamp: number;
	closed = false;
	constructor(
		readonly pixels: Uint8Array,
		init: VideoFrameBufferInit,
	) {
		this.displayWidth = init.codedWidth;
		this.displayHeight = init.codedHeight;
		this.timestamp = init.timestamp;
	}
	close() {
		this.closed = true;
	}
}
beforeEach(() => {
	admissionSpy = spyOn(admission, "validateCodecSource").mockResolvedValue();
	resumeNativeProducers();
	Object.defineProperty(globalThis, "VideoFrame", {
		value: PixelFrame,
		configurable: true,
		writable: true,
	});
	setWorkerNativeBinaryInvoke(async (_plugin, command, payload) => {
		if (command === "release-textures") return new Uint8Array();
		const { width, height } = JSON.parse(new TextDecoder().decode(payload));
		return new Uint8Array(width * height * 4).fill(127);
	});
});
afterEach(async () => {
	admissionSpy.mockRestore();
	await releaseNativeProducers();
	resumeNativeProducers();
	setWorkerNativeBinaryInvoke(null);
	setNativeVideoInvokeExecutor(null);
	Object.defineProperty(globalThis, "VideoFrame", {
		value: previousVideoFrame,
		configurable: true,
		writable: true,
	});
});

const MEDIA_INFO = {
	width: 3,
	height: 2,
	durationSecs: 10,
	frameRate: 30,
	videoTrackCount: 1,
};

test("native pipeline admission failure closes the owning native alias before ready rejects", async () => {
	const calls: string[] = [];
	admissionSpy.mockRejectedValueOnce(new Error("PAIRED_INVARIANT degraded"));
	setNativeVideoInvokeExecutor(
		async <T>(_plugin: string, command: string): Promise<T> => {
			calls.push(command);
			return (
				command === "media_open" ? { ...MEDIA_INFO, videoTrackCount: 2 } : null
			) as T;
		},
	);
	const source = { kind: "native-path" as const, path: "/camera/stereo.mp4" };
	const pipeline = initNativePipeline({
		mediaId: "camera",
		source,
		path: source.path,
		initialTime: 1,
	});
	if (!pipeline) throw new Error("Native pipeline missing");
	await expect(pipeline.ready).rejects.toThrow("PAIRED_INVARIANT");
	expect(calls).toEqual(["media_open", "media_close"]);
});

function installDecodeAnswers(
	answer: (requestedSecs: number) => {
		textureId: string;
		timestampSecs: number;
		durationSecs?: number | null;
		sampleIndex: number | null;
	},
): { requests: number[] } {
	const requests: number[] = [];
	setNativeVideoInvokeExecutor(
		async <T>(
			_pluginId: string,
			command: string,
			payload?: unknown,
		): Promise<T> => {
			if (command === "media_open") return MEDIA_INFO as T;
			if (command === "media_decode_frame") {
				if (
					typeof payload !== "object" ||
					payload === null ||
					!("timeSecs" in payload) ||
					typeof payload.timeSecs !== "number"
				) {
					throw new Error("media_decode_frame without a requested time");
				}
				const timeSecs = payload.timeSecs;
				requests.push(timeSecs);
				return { durationSecs: null, ...answer(timeSecs) } as T;
			}
			return null as T;
		},
	);
	return { requests };
}

test("held frame reports the decoder's identity instead of the request time", async () => {
	installDecodeAnswers(() => ({
		textureId: "video:frame",
		timestampSecs: 1,
		sampleIndex: 30,
	}));
	const producer = new NativeProducer({
		mediaId: "asset-3",
		path: "C:\\media\\clip.mp4",
	});
	try {
		await producer.init(null);
		const frame = await producer.sampleAt(2);
		if (!frame) throw new Error("native frame missing");
		// The playhead clamp reads this value; claiming 2.0 would let the
		// timeline run a full second ahead of a decoder that is still chasing.
		expect(frame.timestamp).toBeCloseTo(1, 6);
		expect(frame.sampleIndex).toBe(30);
		expect(frame.frame0.timestamp).toBe(1_000_000);
		expect(producer.fifoTailTimestamp).toBeCloseTo(1, 6);
		expect(producer.frameCoversTime(2)).toBe(false);
		expect(producer.frameCoversTime(1.01)).toBe(true);
		expect(producer.advanceTo(2)).toBe(false);
		expect(producer.advanceTo(1.01)).toBe(true);
	} finally {
		producer.dispose();
	}
});

test("prefetch advances actual output while the clock is clamped to a lagging frame", async () => {
	const { requests } = installDecodeAnswers((time) => ({
		textureId: "video:frame",
		timestampSecs: time >= 2 ? 1 / 30 : time,
		sampleIndex: time >= 2 ? 1 : Math.round(time * 30),
	}));
	let delivered: (() => void) | undefined;
	const producer = new NativeProducer({
		mediaId: "asset-4",
		path: "C:\\media\\clip.mp4",
		onFrameAvailable: () => delivered?.(),
	});
	try {
		await producer.init(null);
		await producer.sampleAt(2);
		const held = producer.peekCurrent();
		if (!held) throw new Error("initial frame missing");
		const nextFrame = Promise.withResolvers<void>();
		delivered = nextFrame.resolve;
		// Playback clamps to the returned PTS, so the pull is already covered.
		// Only prefetch can advance decoding and release that clock clamp.
		producer.pump();
		producer.pullAtTime(held.timestamp);
		await Promise.resolve();
		expect(requests).toEqual([2, 2 / 30]);
		await nextFrame.promise;
		expect(producer.fifoTailTimestamp).toBeGreaterThan(held.timestamp);
	} finally {
		producer.dispose();
	}
});

test("prefetch reaches the next actual frame of variable-duration media", async () => {
	const { requests } = installDecodeAnswers((time) => ({
		textureId: "video:vfr",
		timestampSecs: time < 0.16 ? 0.08 : 0.16,
		durationSecs: 0.08,
		sampleIndex: time < 0.16 ? 2 : 3,
	}));
	const nextFrame = Promise.withResolvers<void>();
	let waiting = false;
	const producer = new NativeProducer({
		mediaId: "vfr",
		path: "C:\\media\\vfr.mp4",
		onFrameAvailable: () => {
			if (waiting) nextFrame.resolve();
		},
	});
	try {
		await producer.init(null);
		await producer.sampleAt(0.08);
		waiting = true;
		producer.pump();
		await Promise.resolve();
		expect(requests).toEqual([0.08, 0.16]);
		await nextFrame.promise;
		expect(producer.fifoTailTimestamp).toBe(0.16);
	} finally {
		producer.dispose();
	}
});

test("an invalid native timestamp cannot be replaced with the requested time", async () => {
	installDecodeAnswers(() => ({
		textureId: "video:invalid",
		timestampSecs: Number.NaN,
		sampleIndex: 0,
	}));
	const producer = new NativeProducer({
		mediaId: "invalid",
		path: "C:\\media\\invalid.mp4",
	});
	try {
		await producer.init(null);
		await expect(producer.sampleAt(2)).rejects.toThrow(
			"invalid native decoded frame identity",
		);
	} finally {
		producer.dispose();
	}
});

test("the last picture releases the decode clock at the end of its interval", async () => {
	const { requests } = installDecodeAnswers(() => ({
		textureId: "video:last",
		timestampSecs: 9.7,
		durationSecs: 0.3,
		sampleIndex: 299,
	}));
	const producer = new NativeProducer({
		mediaId: "last",
		path: "C:\\media\\last.mp4",
	});
	try {
		await producer.init(null);
		await producer.sampleAt(9.8);
		expect(producer.isFeedEos).toBe(true);
		expect(producer.fifoTailTimestamp).toBe(9.7);
		producer.pump();
		expect(requests).toEqual([9.8]);
	} finally {
		producer.dispose();
	}
});

test("native preview materializes current pixels and rejects an unavailable adapter", async () => {
	installDecodeAnswers((t) => ({
		textureId: "frame-" + t,
		timestampSecs: t,
		sampleIndex: Math.round(t * 30),
	}));
	const producer = new NativeProducer({
		mediaId: "pixels",
		path: "fixture.mp4",
	});
	await producer.init(null);
	let currentPixels = 0;
	const releasedTextures: string[] = [];
	setWorkerNativeBinaryInvoke(async (_plugin, command, payload) => {
		if (command === "release-textures") {
			releasedTextures.push(
				...JSON.parse(new TextDecoder().decode(payload)).textureIds,
			);
			return new Uint8Array();
		}
		const args = JSON.parse(new TextDecoder().decode(payload));
		expect(args.textureId).toBe("frame-1");
		return new Uint8Array(args.width * args.height * 4).fill(++currentPixels);
	});
	const first = await producer.sampleAt(1);
	expect(first?.frame0).toBeInstanceOf(PixelFrame);
	expect((first?.frame0 as unknown as PixelFrame).pixels[0]).toBe(1);
	setWorkerNativeBinaryInvoke(null);
	await expect(producer.sampleAt(2)).rejects.toThrow(
		"native-preview-unavailable",
	);
	expect((first?.frame0 as unknown as PixelFrame).closed).toBe(false);
	await producer.release();
	expect(releasedTextures).toContain("frame-1");
	expect((first?.frame0 as unknown as PixelFrame).closed).toBe(true);
});

test("late open is drained and cannot close a replacement generation", async () => {
	const open = Promise.withResolvers<typeof MEDIA_INFO>();
	const closed: string[] = [];
	const opened: string[] = [];
	setNativeVideoInvokeExecutor(
		async <T>(
			_plugin: string,
			command: string,
			payload?: unknown,
		): Promise<T> => {
			const id = (payload as { mediaId: string }).mediaId;
			if (command === "media_open") {
				opened.push(id);
				return (opened.length === 1 ? await open.promise : MEDIA_INFO) as T;
			}
			if (command === "media_close") closed.push(id);
			return null as T;
		},
	);
	const old = new NativeProducer({ mediaId: "same", path: "fixture.mp4" });
	const opening = old.init(null);
	const releasing = old.release();
	const replacement = new NativeProducer({
		mediaId: "same",
		path: "fixture.mp4",
	});
	await replacement.init(null);
	expect(opened[0]).not.toBe(opened[1]);
	open.resolve(MEDIA_INFO);
	await opening;
	await releasing;
	expect(closed).toEqual([opened[0]]);
	await replacement.release();
	expect(closed).toEqual(opened);
});

test("producer releases host publications before closing its native decoder", async () => {
	const order: string[] = [];
	setNativeVideoInvokeExecutor(
		async <T>(_plugin: string, command: string): Promise<T> => {
			if (command === "media_open") return MEDIA_INFO as T;
			if (command === "media_decode_frame")
				return {
					textureId: "owned-frame",
					timestampSecs: 0,
					durationSecs: 1 / 30,
					sampleIndex: 0,
				} as T;
			if (command === "media_close") order.push("decoder");
			return null as T;
		},
	);
	setWorkerNativeBinaryInvoke(async (_plugin, command, payload) => {
		if (command === "release-textures") {
			expect(JSON.parse(new TextDecoder().decode(payload)).textureIds).toEqual([
				"owned-frame",
			]);
			order.push("publication");
			return new Uint8Array();
		}
		return new Uint8Array(MEDIA_INFO.width * MEDIA_INFO.height * 4);
	});
	const producer = new NativeProducer({
		mediaId: "owned",
		path: "fixture.mp4",
	});
	await producer.init(null);
	await producer.sampleAt(0);
	await producer.release();
	expect(order).toEqual(["publication", "decoder"]);
});

test("producer forwards exact/sequential flags, retries native-frame-pending segments, and preempts superseded pending walks", async () => {
	const calls: Array<{
		timeSecs: number;
		exact?: boolean;
		sequential?: boolean;
	}> = [];
	let pendingRemainingForTwo = 3;
	let holdSlowWalk: PromiseWithResolvers<void> | null = null;

	setNativeVideoInvokeExecutor(
		async <T>(
			_plugin: string,
			command: string,
			payload?: unknown,
		): Promise<T> => {
			if (command === "media_open") return MEDIA_INFO as T;
			if (command === "media_decode_frame") {
				const req = payload as {
					timeSecs: number;
					exact?: boolean;
					sequential?: boolean;
				};
				calls.push({
					timeSecs: req.timeSecs,
					exact: req.exact,
					sequential: req.sequential,
				});
				if (Math.abs(req.timeSecs - 2) < 1e-6 && pendingRemainingForTwo > 0) {
					pendingRemainingForTwo -= 1;
					throw new Error(
						"native-frame-pending: exact seek is filling the packet ring",
					);
				}
				if (Math.abs(req.timeSecs - 5) < 1e-6) {
					holdSlowWalk = Promise.withResolvers<void>();
					await holdSlowWalk.promise;
					throw new Error(
						"native-frame-pending: exact seek is filling the packet ring",
					);
				}
				return {
					textureId: `frame:${req.timeSecs.toFixed(3)}`,
					timestampSecs: req.timeSecs,
					durationSecs: 1 / 30,
					sampleIndex: Math.round(req.timeSecs * 30),
				} as T;
			}
			return null as T;
		},
	);

	const delivered = Promise.withResolvers<void>();
	let armDelivered = false;
	const producer = new NativeProducer({
		mediaId: "pending-clip",
		path: "content://com.android.providers.media/video/42",
		onFrameAvailable: () => {
			if (armDelivered) delivered.resolve();
		},
	});
	try {
		await producer.init(null);
		// Exact sampleAt retries through 3 packet-ring pending segments and succeeds.
		const sought = await producer.sampleAt(2);
		expect(sought?.timestamp).toBeCloseTo(2, 6);
		expect(calls.slice(0, 4)).toEqual([
			{ timeSecs: 2, exact: true, sequential: undefined },
			{ timeSecs: 2, exact: true, sequential: undefined },
			{ timeSecs: 2, exact: true, sequential: undefined },
			{ timeSecs: 2, exact: true, sequential: undefined },
		]);

		// Sequential prefetch after a held frame marks sequential: true, exact: undefined.
		calls.length = 0;
		armDelivered = true;
		producer.pump();
		await delivered.promise;
		expect(calls).toHaveLength(1);
		expect(calls[0]?.exact).toBeUndefined();
		expect(calls[0]?.sequential).toBe(true);

		// A newer scrubSeek preempts an in-flight native-frame-pending walk so the obsolete GOP stops retrying.
		calls.length = 0;
		const obsoleteSeek = producer.sampleAt(5);
		while (!holdSlowWalk) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		const newerSeek = producer.sampleAt(1);
		(holdSlowWalk as PromiseWithResolvers<void>).resolve();
		const [obsoleteResult, newerResult] = await Promise.all([
			obsoleteSeek,
			newerSeek,
		]);
		expect(obsoleteResult).toBeNull();
		expect(newerResult?.timestamp).toBeCloseTo(1, 6);
		expect(
			calls.filter((call) => Math.abs(call.timeSecs - 5) < 1e-6),
		).toHaveLength(1);
	} finally {
		await producer.release();
	}
});

test.each([
	"cancel",
	"supersede",
] as const)("%s during pixel readback rejects and closes the obsolete frame", async (action) => {
	installDecodeAnswers((time) => ({
		textureId: `video:${time}`,
		timestampSecs: time,
		sampleIndex: Math.round(time * 30),
	}));
	const started = Promise.withResolvers<void>();
	const readback = Promise.withResolvers<Uint8Array>();
	const frames: PixelFrame[] = [];
	let notifications = 0;
	setWorkerNativeBinaryInvoke(async (_plugin, command, payload) => {
		if (command === "release-textures") return new Uint8Array();
		const { textureId } = JSON.parse(new TextDecoder().decode(payload));
		if (textureId === "video:1") {
			started.resolve();
			return readback.promise;
		}
		return new Uint8Array(24);
	});
	class TrackedFrame extends PixelFrame {
		constructor(pixels: Uint8Array, init: VideoFrameBufferInit) {
			super(pixels, init);
			frames.push(this);
		}
	}
	Object.defineProperty(globalThis, "VideoFrame", { value: TrackedFrame });
	const producer = new NativeProducer({
		mediaId: "readback-race",
		path: "fixture.mp4",
		onFrameAvailable: () => notifications++,
	});
	await producer.init(null);
	const obsolete = producer.sampleAt(1);
	await started.promise;
	const replacement = action === "supersede" ? producer.sampleAt(2) : null;
	if (action === "cancel") producer.cancelPendingDecode();
	readback.resolve(new Uint8Array(24));
	expect(await obsolete).toBeNull();
	expect(frames[0]?.closed).toBe(true);
	if (replacement) {
		expect((await replacement)?.timestamp).toBe(2);
		expect(producer.peekCurrent()?.timestamp).toBe(2);
		expect(notifications).toBe(1);
	} else {
		expect(producer.peekCurrent()).toBeNull();
		expect(notifications).toBe(0);
	}
});

test("dual-track partial decode failure records and releases the fulfilled eye's GPU texture", async () => {
	const dualTrackInfo = { ...MEDIA_INFO, videoTrackCount: 2 };
	const releasedTextures: string[] = [];
	setWorkerNativeBinaryInvoke(async (_plugin, command, payload) => {
		if (command === "release-textures") {
			releasedTextures.push(
				...JSON.parse(new TextDecoder().decode(payload)).textureIds,
			);
			return new Uint8Array();
		}
		const args = JSON.parse(new TextDecoder().decode(payload));
		return new Uint8Array(args.width * args.height * 4);
	});
	setNativeVideoInvokeExecutor(
		async <T>(
			_plugin: string,
			command: string,
			payload?: unknown,
		): Promise<T> => {
			if (command === "media_open") return dualTrackInfo as T;
			if (command === "media_decode_frame") {
				const req = payload as { mediaId: string; timeSecs: number };
				if (req.mediaId.endsWith(":rear")) {
					throw new Error("rear eye decoder fault");
				}
				return {
					textureId: "video:front-eye:frame",
					timestampSecs: req.timeSecs,
					durationSecs: 1 / 30,
					sampleIndex: 0,
				} as T;
			}
			return null as T;
		},
	);

	const producer = new NativeProducer({
		mediaId: "dual-partial-fail",
		path: "C:\\media\\dual.insv",
		source: { kind: "native-path", path: "C:\\media\\dual.insv" },
	});
	await producer.init(null);
	await expect(producer.sampleAt(0.5)).rejects.toThrow(
		"rear eye decoder fault",
	);
	await producer.release();
	expect(releasedTextures).toContain("video:front-eye:frame");
});
