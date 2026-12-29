import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as admission from "@/services/video-cache/source-admission";
import type { MediaSource } from "@rimecut/api";
import type { GyroMethodCatalog } from "@rimecut/gyro-contract";
import {
	getGyroPoseSession,
	prepareBasicStabilization,
	releaseAllGyroSessions,
	setGyroSessionProviders,
} from "@rimecut/plugin-gyro-stabilizer/runtime";
import type { GyroProviderPair } from "@rimecut/plugin-gyro-stabilizer/runtime";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { buildDefaultVideoSampler } from "@/services/thumbnail-cache/default-video-sampler";
import { createWorkerThumbnailSamplerContext } from "@/services/thumbnail-cache/sampler-context";
import type { ThumbnailNativeInvoke } from "@/services/thumbnail-cache/sampler-context";
import { THUMBNAIL_COLD_PIXEL_BYTES } from "@/services/thumbnail-cache/pixel-budget";
import { boundThumbnailPlan } from "@/services/thumbnail-cache/worker-protocol";
import { createWorkerThumbnailStream } from "./worker-thumbnail-sampler";

const originalCanvas = globalThis.OffscreenCanvas;
const originalImageData = globalThis.ImageData;
let admissionSpy: ReturnType<
	typeof spyOn<typeof admission, "validateCodecSource">
>;
beforeEach(() => {
	admissionSpy = spyOn(admission, "validateCodecSource").mockResolvedValue();
});
afterEach(() => {
	admissionSpy.mockRestore();
	globalThis.OffscreenCanvas = originalCanvas;
	globalThis.ImageData = originalImageData;
});

function installCanvas() {
	class Canvas {
		constructor(
			public width: number,
			public height: number,
		) {}
		getContext() {
			return { putImageData() {}, drawImage() {}, clearRect() {} };
		}
		transferToImageBitmap() {
			return { width: this.width, height: this.height, close() {} };
		}
	}
	class Pixels {
		constructor(
			public data: Uint8ClampedArray,
			public width: number,
			public height: number,
		) {}
	}
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		value: Canvas,
		writable: true,
		configurable: true,
	});
	Object.defineProperty(globalThis, "ImageData", {
		value: Pixels,
		writable: true,
		configurable: true,
	});
}

function packet(timestamp: number) {
	const bytes = new Uint8Array(20);
	const header = new DataView(bytes.buffer);
	header.setUint32(0, 1, true);
	header.setUint32(4, 1, true);
	header.setFloat64(8, timestamp, true);
	return bytes;
}

const source: MediaSource = { kind: "native-path", path: "D:/media/clip.mov" };

test("Worker thumbnail stabilization reads source telemetry and leaves preview parameters intact", async () => {
	const catalog: GyroMethodCatalog = {
		modes: ["offline"],
		fusion: [
			{
				id: "gyro",
				label: "test.gyro",
				wasmMethod: 1,
				modes: ["offline"],
				gravityAssist: false,
			},
		],
		smoothing: [
			{
				id: "plain",
				label: "test.plain",
				wasmMethod: 0,
				modes: ["offline"],
				scope: "all",
			},
		],
		defaults: {
			mode: "offline",
			fusion: "gyro",
			smoothing: "plain",
			panoramaSmoothing: "plain",
		},
	};
	const asset = { id: "rimv", gyro: { hasImu: true } };
	const smoothness = new Map<string, number>();
	const released: string[] = [];
	let integrated = 0;
	const providers: GyroProviderPair = {
		fusion: {
			methodCatalog: catalog,
			supportedMethods: [1],
			async integrate(input) {
				if (input.assetId !== asset.id)
					throw new Error(`No IMU samples found for asset: ${input.assetId}`);
				return {
					id: `pose:${++integrated}`,
					assetId: input.assetId,
					payload: {},
				};
			},
			reintegrate() {},
			getCorrection() {
				return undefined;
			},
			getRollingShutterCorrections() {
				return undefined;
			},
			getFrameTransform() {
				return undefined;
			},
			updateParams(session, params) {
				smoothness.set(session.id, params.smoothness);
			},
			release(session) {
				released.push(session.id);
			},
		},
		filter: { methodCatalog: catalog, supportedMethods: [], async smooth() {} },
	};
	setGyroSessionProviders(providers);
	const owner = createWorkerThumbnailSamplerContext({
		signal: new AbortController().signal,
		namespace: "__thumbnail:rimv:",
		waitForIdle: async () => {},
	});
	try {
		await prepareBasicStabilization(asset.id, asset, {
			"gyro.enabled": true,
			"gyro.smoothness": 0.25,
		});
		const preview = getGyroPoseSession(asset.id);
		await owner.context.prepareStabilization?.(asset.id, asset);
		await owner.context.prepareStabilization?.(asset.id, asset);
		expect(integrated).toBe(2);
		expect(smoothness).toEqual(
			new Map([
				["pose:1", 0.25],
				["pose:2", 1],
			]),
		);
		owner.dispose();
		expect(released).toEqual(["pose:2"]);
		expect(getGyroPoseSession(asset.id)).toBe(preview);
	} finally {
		owner.dispose();
		releaseAllGyroSessions();
		setGyroSessionProviders(null);
	}
});

test("bounds atlas length without flattening panorama or ordinary cell aspect", () => {
	for (const [frameWidthPx, frameAspectRatio] of [
		[192, 2],
		[171, 16 / 9],
	]) {
		const plan = boundThumbnailPlan(
			{
				frameCount: 96,
				frameWidthPx,
				frameAspectRatio,
				sourceDurationSec: 3600,
			},
			96,
		);
		expect(plan.frameCount * plan.frameWidthPx).toBeLessThanOrEqual(4096);
		expect(plan.frameWidthPx).toBe(frameWidthPx);
		expect(plan.frameAspectRatio).toBe(frameAspectRatio);
	}
	expect(() =>
		boundThumbnailPlan(
			{
				frameCount: 1,
				frameWidthPx: 4097,
				frameAspectRatio: 1,
				sourceDurationSec: 1,
			},
			96,
		),
	).toThrow("oversized");
});

test("native cold sampling preserves decoded PTS and closes only its owned source", async () => {
	installCanvas();
	const calls: Array<{ command: string; payload: unknown }> = [];
	const nativeInvoke: ThumbnailNativeInvoke = async <T>(
		_pluginId: string,
		command: string,
		payload?: unknown,
	) => {
		calls.push({ command, payload });
		return (
			command === "media_open"
				? { durationSecs: 20, videoTrackCount: 2 }
				: command === "media_thumbnail"
					? packet(4.125)
					: undefined
		) as T;
	};
	const release = spyOn(
		compositorHost,
		"releaseIndependentNamespace",
	).mockImplementation(() => {});
	const owner = createWorkerThumbnailSamplerContext({
		signal: new AbortController().signal,
		namespace: "__thumbnail:test:",
		waitForIdle: async () => {},
		backend: "native",
		nativeSource: source,
		nativeInvoke,
	});
	try {
		if (!owner.context.openVideoSource)
			throw new Error("Native source bridge unavailable");
		const input = await owner.context.openVideoSource(source);
		const sample = await input.getSample(1, 7);
		expect(sample?.timestamp).toBe(4.125);
		sample?.close();
		await input.close();
		owner.dispose();
		expect(calls).toEqual([
			{
				command: "media_open",
				payload: { mediaId: "__thumbnail:test:decode", path: source.path },
			},
			{
				command: "media_thumbnail",
				payload: {
					mediaId: "__thumbnail:test:decode:rear",
					timeSecs: 7,
					keyframesOnly: true,
				},
			},
			{
				command: "media_close",
				payload: { mediaId: "__thumbnail:test:decode" },
			},
		]);
		expect(release).toHaveBeenCalledWith("__thumbnail:test:");
	} finally {
		release.mockRestore();
	}
});

test("native cold source rejects camera admission before sampling and closes its alias", async () => {
	const calls: string[] = [];
	admissionSpy.mockRejectedValue(new Error("PAIRED_INVARIANT degraded"));
	const nativeInvoke: ThumbnailNativeInvoke = async <T>(
		_plugin: string,
		command: string,
	): Promise<T> => {
		calls.push(command);
		return (
			command === "media_open"
				? { durationSecs: 20, videoTrackCount: 2 }
				: undefined
		) as T;
	};
	const owner = createWorkerThumbnailSamplerContext({
		signal: new AbortController().signal,
		namespace: "__thumbnail:rejected:",
		waitForIdle: async () => {},
		backend: "native",
		nativeSource: source,
		nativeInvoke,
	});
	if (!owner.context.openVideoSource)
		throw new Error("Native source bridge unavailable");
	await expect(owner.context.openVideoSource(source)).rejects.toThrow(
		"PAIRED_INVARIANT",
	);
	expect(calls).toEqual(["media_open", "media_close"]);
});

test.each([
	true,
	undefined,
])("native bridge always requires keyframes, including without the old optional hint (%s)", async (thumbnailKeyframes) => {
	installCanvas();
	const requests: unknown[] = [];
	const nativeInvoke: ThumbnailNativeInvoke = async <T>(
		_pluginId: string,
		command: string,
		payload?: unknown,
	) => {
		if (command === "media_open")
			return { durationSecs: 2, videoTrackCount: 1, thumbnailKeyframes } as T;
		if (command === "media_thumbnail") {
			requests.push(payload);
			return packet(0.6) as T;
		}
		return undefined as T;
	};
	const owner = createWorkerThumbnailSamplerContext({
		signal: new AbortController().signal,
		namespace: "test:",
		backend: "native",
		waitForIdle: async () => {},
		nativeInvoke,
	});
	const input = await owner.context.openVideoSource?.(source);
	try {
		const sample = await input?.getSample(0, 0.55);
		expect(sample?.timestamp).toBe(0.6);
		sample?.close();
		expect(requests).toEqual([
			{
				mediaId: "test:decode",
				timeSecs: 0.55,
				keyframesOnly: true,
			},
		]);
	} finally {
		await input?.close();
		owner.dispose();
	}
});

test("native old packets and missing bridges fail explicitly instead of completing", async () => {
	const nativeInvoke: ThumbnailNativeInvoke = async <T>(
		_pluginId: string,
		command: string,
	) =>
		(command === "media_open"
			? { durationSecs: 1, videoTrackCount: 1 }
			: new Uint8Array(12)) as T;
	const options = {
		signal: new AbortController().signal,
		namespace: "__thumbnail:old:",
		waitForIdle: async () => {},
		backend: "native" as const,
		nativeSource: source,
	};
	const owner = createWorkerThumbnailSamplerContext({
		...options,
		nativeInvoke,
	});
	if (!owner.context.openVideoSource)
		throw new Error("Native source bridge unavailable");
	const input = await owner.context.openVideoSource(source);
	try {
		await expect(input.getSample(0, 0)).rejects.toThrow("protocol v4");
	} finally {
		await input.close();
	}
	const unavailable = createWorkerThumbnailSamplerContext(options);
	if (!unavailable.context.openVideoSource)
		throw new Error("Native source bridge unavailable");
	await expect(unavailable.context.openVideoSource(source)).rejects.toThrow(
		"bridge",
	);
});

test("preview gate abort after decode closes the frame and independent input", async () => {
	const abort = new AbortController();
	let decoded = false;
	let sampleCloses = 0;
	let inputCloses = 0;
	const sampler = buildDefaultVideoSampler()
		.sample({
			asset: { id: "ordinary" },
			source,
			targetFrameCount: 1,
			frameHeight: 96,
			plan: {
				frameCount: 1,
				frameWidthPx: 171,
				frameAspectRatio: 16 / 9,
				sourceDurationSec: 1,
			},
			signal: abort.signal,
			context: {
				yieldToPreview: async () => {
					if (decoded)
						abort.abort(new DOMException("preview replaced", "AbortError"));
				},
				openVideoSource: async () => ({
					durationSec: 1,
					trackCount: 1,
					getSample: async () => {
						decoded = true;
						return {
							timestamp: 0,
							draw() {},
							close() {
								sampleCloses++;
							},
						};
					},
					close() {
						inputCloses++;
					},
				}),
			},
		})
		[Symbol.asyncIterator]();
	await expect(sampler.next()).rejects.toThrow("preview replaced");
	expect(sampleCloses).toBe(1);
	expect(inputCloses).toBe(1);
});

test("Worker stream advances native decode only when pulled and cleans up on early return", async () => {
	installCanvas();
	let decodes = 0;
	let closes = 0;
	let gates = 0;
	const nativeInvoke: ThumbnailNativeInvoke = async <T>(
		_pluginId: string,
		command: string,
	) => {
		if (command === "media_open")
			return { durationSecs: 10, videoTrackCount: 1 } as T;
		if (command === "media_thumbnail") {
			decodes++;
			return packet(1.25) as T;
		}
		if (command === "media_close") closes++;
		return undefined as T;
	};
	const release = spyOn(
		compositorHost,
		"releaseIndependentNamespace",
	).mockImplementation(() => {});
	const stream = createWorkerThumbnailStream(
		{
			asset: {
				id: "native",
				name: "clip.mov",
				type: "video",
				source,
				size: 1,
				lastModified: 1,
				width: 1920,
				height: 1080,
				duration: 10,
			},
			nativeSource: source,
			targetFrameCount: 3,
			frameHeight: 96,
		},
		{
			signal: new AbortController().signal,
			namespace: "__thumbnail:pull:",
			waitForIdle: async () => {
				gates++;
			},
			backend: "native",
			nativeInvoke,
		},
	)[Symbol.asyncIterator]();
	try {
		expect((await stream.next()).value?.type).toBe("plan");
		expect(decodes).toBe(0);
		const first = (await stream.next()).value;
		expect(first?.type).toBe("frame");
		if (first?.type === "frame") first.bitmap.close();
		expect(decodes).toBe(1);
		await stream.return?.();
		expect(closes).toBe(2);
		expect(gates).toBeGreaterThan(decodes);
		expect(release).toHaveBeenCalledWith("__thumbnail:pull:");
	} finally {
		await stream.return?.();
		release.mockRestore();
	}
});

test.each([
	10, 12,
])("resumed Worker stream uses the original indices when live duration is %s", async (durationSecs) => {
	installCanvas();
	const sampled: number[] = [];
	const frames: number[] = [];
	const asset = {
		id: "resume",
		name: "clip.mov",
		type: "video" as const,
		source,
		size: 1,
		lastModified: 1,
		width: 1920,
		height: 1080,
	};
	const nativeInvoke: ThumbnailNativeInvoke = async <T>(
		_id: string,
		command: string,
		payload?: unknown,
	) => {
		if (command === "media_open")
			return { durationSecs, videoTrackCount: 1 } as T;
		if (command === "media_thumbnail") {
			const { timeSecs } = payload as { timeSecs: number };
			sampled.push(timeSecs);
			return packet(timeSecs) as T;
		}
		return undefined as T;
	};
	for await (const event of createWorkerThumbnailStream(
		{
			asset,
			targetFrameCount: 5,
			frameHeight: 96,
			resume: {
				plan: {
					frameCount: 5,
					frameWidthPx: 171,
					frameAspectRatio: 16 / 9,
					sourceDurationSec: 10,
				},
				missing: [1, 4],
			},
		},
		{
			signal: new AbortController().signal,
			namespace: "__thumbnail:resume:",
			waitForIdle: async () => {},
			backend: "native",
			nativeInvoke,
		},
	)) {
		if (event.type === "frame") {
			frames.push(event.frameIndex);
			event.bitmap.close();
		}
	}
	expect(frames).toEqual(durationSecs === 10 ? [1, 4] : [0, 1, 2, 3, 4]);
	const expected = durationSecs === 10 ? [3, 9] : [1.2, 3.6, 6, 8.4, 10.8];
	expect(sampled).toHaveLength(expected.length);
	for (const [index, time] of expected.entries())
		expect(sampled[index]).toBeCloseTo(time);
});

test("thumbnail namespace pixels are admitted before render and released at disposal", async () => {
	const render = spyOn(
		compositorHost,
		"renderIndependentBitmap",
	).mockResolvedValue(null);
	const ready = spyOn(compositorHost, "ensureGpuReady").mockResolvedValue(
		undefined,
	);
	const release = spyOn(
		compositorHost,
		"releaseIndependentNamespace",
	).mockImplementation(() => {});
	const owner = createWorkerThumbnailSamplerContext({
		signal: new AbortController().signal,
		namespace: "__thumbnail:budget:",
		waitForIdle: async () => {},
	});
	const frame = { width: 192, height: 96 };
	const textures = [
		{ kind: "external", width: 512, height: 512 },
		{ kind: "external", width: 512, height: 512 },
	];
	const releaseDecode = owner.context.reservePixelBytes(
		THUMBNAIL_COLD_PIXEL_BYTES - 2 * 512 * 512 * 4,
	);
	try {
		await expect(
			owner.context.renderIndependent({ frame, textures }),
		).rejects.toThrow("budget exceeded");
		expect(render).not.toHaveBeenCalled();
		releaseDecode();
		await owner.context.renderIndependent({ frame, textures });
		await owner.context.renderIndependent({ frame, textures });
		expect(render).toHaveBeenCalledTimes(2);
		expect(() =>
			owner.context.reservePixelBytes(THUMBNAIL_COLD_PIXEL_BYTES),
		).toThrow("budget exceeded");
		owner.dispose();
		owner.context.reservePixelBytes(THUMBNAIL_COLD_PIXEL_BYTES)();
	} finally {
		releaseDecode();
		render.mockRestore();
		ready.mockRestore();
		release.mockRestore();
	}
});
