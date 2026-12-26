import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";
import { sourceInstanceKey } from "@rimecut/api/plugin";
import * as pipelineModule from "../init-pipeline";
import { PairedProducer } from "../paired-producer";
import { VideoCache, videoCache as sharedWebCache } from "../service";

/**
 * Two-pass overlap replay regression (user-reported): 60fps asset split into
 * two clips placed overlapping. First playthrough behaves; after seeking back
 * and replaying, the overlap still double-decodes and serves wrong frames.
 *
 * This test drives the REAL PairedProducer state machine through the same
 * orchestration the editor performs: paused exact-frame seek, worker-style
 * per-instance pipelines, prewarm of the upcoming clip, then sequential
 * playing pulls for both clip windows — twice.
 */

// ── Minimal WebCodecs fakes (auto-decode: output lands on a microtask) ──

interface FakeChunk {
	sampleIndex: number;
	type: EncodedVideoChunkType;
}

class FakeVideoFrame {
	readonly displayWidth = 640;
	readonly displayHeight = 360;
	closed = false;
	readonly timestamp: number;
	readonly duration: number;
	constructor(init: { timestamp: number; duration: number }) {
		this.timestamp = init.timestamp;
		this.duration = init.duration;
	}
	close(): void {
		this.closed = true;
	}
}

class FakeVideoDecoder {
	static instances: FakeVideoDecoder[] = [];
	static configureCalls = 0;
	static configureError: DOMException | null = null;
	static decodeError: DOMException | null = null;
	state = "unconfigured" as "unconfigured" | "configured" | "closed";
	decodeCalls = 0;
	private readonly output: (frame: FakeVideoFrame) => void;
	constructor(init: {
		output: (frame: FakeVideoFrame) => void;
		error: (err: DOMException) => void;
	}) {
		this.output = init.output;
		FakeVideoDecoder.instances.push(this);
	}
	configure(): void {
		if (FakeVideoDecoder.configureError) {
			const error = FakeVideoDecoder.configureError;
			FakeVideoDecoder.configureError = null;
			throw error;
		}
		FakeVideoDecoder.configureCalls++;
		this.state = "configured";
	}
	close(): void {
		this.state = "closed";
	}
	decode(chunk: FakeChunk): void {
		if (FakeVideoDecoder.decodeError) {
			const error = FakeVideoDecoder.decodeError;
			FakeVideoDecoder.decodeError = null;
			throw error;
		}
		this.decodeCalls++;
		// Hardware decoders emit asynchronously; a microtask preserves the
		// producer's pending/backpressure dynamics without real waiting.
		queueMicrotask(() => {
			if (this.state !== "configured") return;
			this.output(
				new FakeVideoFrame({
					timestamp: Math.round((chunk.sampleIndex * 1_000_000) / FPS),
					duration: Math.round(1_000_000 / FPS),
				}),
			);
		});
	}
	async flush(): Promise<void> {}
	static async isConfigSupported(): Promise<{ supported: boolean }> {
		return { supported: true };
	}
}

const FPS = 60;
const GOP = 60;
const TOTAL_FRAMES = 360; // 6s @ 60fps

const injectedGlobals = globalThis as unknown as {
	VideoDecoder?: unknown;
	VideoFrame?: unknown;
};
const originalVideoDecoder = injectedGlobals.VideoDecoder;
const originalVideoFrame = injectedGlobals.VideoFrame;

/** Stream starts at the keyframe at/before `fromSecs` (real demuxer contract). */
function chunksFrom(fromSecs: number | null): FakeChunk[] {
	const firstKeyframe =
		fromSecs === null ? 0 : Math.floor((fromSecs * FPS) / GOP) * GOP;
	const chunks: FakeChunk[] = [];
	for (let i = firstKeyframe; i < TOTAL_FRAMES; i++) {
		chunks.push({ sampleIndex: i, type: i % GOP === 0 ? "key" : "delta" });
	}
	return chunks;
}

/** Real-PairedProducer demuxer backend double. */
const backendLog: Array<{ fromSecs: number | null; label: string }> = [];
function makeBackend(label: string) {
	return {
		gopSize: GOP,
		frameCount: TOTAL_FRAMES,
		isDualTrack: false,
		timeAtSample: (idx: number) => idx / FPS,
		findSampleAtTime: (secs: number) =>
			Math.max(0, Math.min(TOTAL_FRAMES - 1, Math.floor(secs * FPS))),
		indexForTimestampUs: (us: number) => Math.round((us * FPS) / 1_000_000),
		distanceFromKeyframe: (idx: number) => idx % GOP,
		*streamFrom(fromSecs: number | null): Generator<FakeChunk, void, unknown> {
			backendLog.push({ fromSecs, label });
			yield* chunksFrom(fromSecs);
		},
	};
}

// Keep the real producer's seek, EOS and pending-frame behavior under test.
const mockPipeline: typeof pipelineModule.initPipeline = async ({
	initialTime,
	onFatalDecoderError,
}) => {
	const backend = makeBackend(`pipeline-${FakeVideoDecoder.instances.length}`);
	const producer = new PairedProducer(
		backend as never,
		{ codec: "avc1.42E01E", codedWidth: 640, codedHeight: 360 },
		null,
		FPS,
		undefined,
		false,
		onFatalDecoderError,
	);
	await producer.init(initialTime ?? null);
	return {
		producer,
		frameRate: FPS,
		frameCount: TOTAL_FRAMES,
		isDualTrack: false,
		rotation: 0,
	};
};

type OverlapCache = InstanceType<typeof VideoCache>;
const liveCaches: OverlapCache[] = [];

beforeEach(() => {
	injectedGlobals.VideoDecoder = FakeVideoDecoder;
	injectedGlobals.VideoFrame = FakeVideoFrame;
});

afterEach(() => {
	// Each pipeline registers in the process-global GPU decode-budget
	// registry (gpu-budget.ts). A cache left attached keeps charging its NV12
	// frames against every later pipeline's fair share — e.g. the halving
	// assertion in paired-producer.test.ts runs in the same process.
	// clearAll() disposes each pipeline and unregisters it.
	for (const cache of liveCaches) cache.clearAll();
	liveCaches.length = 0;
	FakeVideoDecoder.instances.length = 0;
	FakeVideoDecoder.configureCalls = 0;
	FakeVideoDecoder.configureError = null;
	FakeVideoDecoder.decodeError = null;
	backendLog.length = 0;
	injectedGlobals.VideoDecoder = originalVideoDecoder;
	injectedGlobals.VideoFrame = originalVideoFrame;
});

const CLIPS = {
	left: { id: "clip-left", start: 0, duration: 3, trimStart: 0 },
	right: { id: "clip-right", start: 2, duration: 3, trimStart: 3 },
} as const;

function visibleClipsAt(tSecs: number) {
	return [CLIPS.left, CLIPS.right].filter(
		(clip) => tSecs >= clip.start && tSecs < clip.start + clip.duration,
	);
}

function sourceTimeOf(clip: (typeof CLIPS)[keyof typeof CLIPS], tSecs: number) {
	return clip.trimStart + (tSecs - clip.start);
}

async function flushMicrotasks(rounds = 400) {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe("VideoCache two-pass overlap replay", () => {
	let restorePipeline: () => void;
	beforeEach(() => {
		const web = spyOn(pipelineModule, "initPipeline").mockImplementation(
			mockPipeline,
		);
		const native = spyOn(pipelineModule, "initNativePipeline").mockReturnValue(
			null,
		);
		restorePipeline = () => {
			web.mockRestore();
			native.mockRestore();
		};
	});
	afterEach(() => restorePipeline());

	for (const failure of ["configure", "AbortError", "InvalidStateError"]) {
		test(`cache rebuilds on the next access after ${failure} failure`, async () => {
			const cache = new VideoCache();
			liveCaches.push(cache);
			const source: MediaSource = {
				kind: "file",
				file: new File([], "recovery.mp4"),
			};
			const request = {
				mediaId: "recovery",
				source,
				instanceKey: "clip",
				time: 0,
			};
			cache.attach({
				getTimelineVideos: () => [request],
				subscribe: () => () => {},
			});
			const initial = await cache.getExactFrameAt(request);
			expect(initial?.timestamp).toBe(0);
			const error = new DOMException(
				"Injected decoder failure",
				failure === "configure" ? "NotSupportedError" : failure,
			);
			if (failure === "configure") FakeVideoDecoder.configureError = error;
			else FakeVideoDecoder.decodeError = error;
			const target = { ...request, time: 3 };
			expect(await cache.getExactFrameAt(target)).toBeNull();
			expect(cache.getStats().totalPipelines).toBe(0);
			expect(
				FakeVideoDecoder.instances.every((d) => d.state === "closed"),
			).toBe(true);
			const recovered = await cache.getExactFrameAt(target);
			expect(recovered?.timestamp).toBeCloseTo(3, 5);
			expect(cache.getStats().totalPipelines).toBe(1);
		});
	}

	test("second pass serves each clip its own sequential frames through the public cache entrypoint", async () => {
		const cache = new VideoCache();
		liveCaches.push(cache);
		const file = new File([], "hero8.mp4", { type: "video/mp4" });
		const source: MediaSource = { kind: "file", file };
		cache.attach({
			getTimelineVideos: () => [
				{ mediaId: "hero8", source, instanceKey: CLIPS.left.id },
				{ mediaId: "hero8", source, instanceKey: CLIPS.right.id },
			],
			subscribe: () => () => {},
		});

		const pull = (clip: (typeof CLIPS)[keyof typeof CLIPS], tSecs: number) =>
			cache.getFrameAt({
				mediaId: "hero8",
				source,
				time: sourceTimeOf(clip, tSecs),
				instanceKey: clip.id,
			});

		const violations: string[] = [];
		const playPass = async (pass: number) => {
			// Paused seek to the pass start (editor renders t=0 exactly, paused).
			await pull(CLIPS.left, 0);
			await flushMicrotasks();
			// Prewarm the upcoming right clip exactly like PlaybackManager.
			await cache.warmUp({
				mediaId: "hero8",
				source,
				time: CLIPS.right.trimStart,
				instanceKey: CLIPS.right.id,
			});
			await flushMicrotasks();

			cache.setPlaybackActive(true);
			const step = 1 / FPS;
			for (let frame = 0; frame < 5 * FPS; frame++) {
				const t = frame * step;
				for (const clip of visibleClipsAt(t)) {
					const out = await pull(clip, t);
					if (out === null) continue; // pipeline warming up — recorded below
					const expected = sourceTimeOf(clip, t);
					const drift = Math.abs(out.timestamp - expected);
					if (drift > 1.5 * step) {
						violations.push(
							`pass${pass} t=${t.toFixed(3)} ${clip.id}: expected src ${expected.toFixed(3)} got ${out.timestamp.toFixed(3)}`,
						);
					}
				}
				if (frame % 4 === 0) await flushMicrotasks(80);
			}
			cache.setPlaybackActive(false);
		};

		await playPass(1);
		expect(violations).toEqual([]);

		await playPass(2);
		// Cap the report so a systemic failure is legible.
		expect(violations.slice(0, 12)).toEqual([]);
	});

	test("second pass after seek-while-playing re-anchors EOS pipelines", async () => {
		const cache = new VideoCache();
		liveCaches.push(cache);
		const file = new File([], "hero8.mp4", { type: "video/mp4" });
		const source: MediaSource = { kind: "file", file };
		cache.attach({
			getTimelineVideos: () => [
				{ mediaId: "hero8", source, instanceKey: CLIPS.left.id },
				{ mediaId: "hero8", source, instanceKey: CLIPS.right.id },
			],
			subscribe: () => () => {},
		});

		const pullPlaying = async (
			clip: (typeof CLIPS)[keyof typeof CLIPS],
			tSecs: number,
		) =>
			cache.getFrameAt({
				mediaId: "hero8",
				source,
				time: sourceTimeOf(clip, tSecs),
				instanceKey: clip.id,
			});

		// Pass 1: paused seek to 0, prewarm, play to the end (both pipelines EOS).
		await cache.getFrameAt({
			mediaId: "hero8",
			source,
			time: 0,
			instanceKey: CLIPS.left.id,
		});
		await cache.warmUp({
			mediaId: "hero8",
			source,
			time: CLIPS.right.trimStart,
			instanceKey: CLIPS.right.id,
		});
		await flushMicrotasks();
		cache.setPlaybackActive(true);
		const step = 1 / FPS;
		for (let frame = 0; frame < 5 * FPS; frame++) {
			const t = frame * step;
			for (const clip of visibleClipsAt(t)) await pullPlaying(clip, t);
			if (frame % 4 === 0) await flushMicrotasks(80);
		}

		// PlaybackManager.seek() behavior while playing: cancel staged decodes,
		// playbackActive stays true — the playing branch must still re-anchor.
		cache.cancelPendingSeeks();

		// Pass 2: playing pulls from t=0 against pipelines left at EOS.
		await flushMicrotasks(200);
		const secondPass: string[] = [];
		for (let frame = 0; frame < 2 * FPS; frame++) {
			const t = frame * step;
			for (const clip of visibleClipsAt(t)) {
				const out = await pullPlaying(clip, t);
				if (out === null) {
					secondPass.push(`t=${t.toFixed(3)} ${clip.id}: null`);
					continue;
				}
				const expected = sourceTimeOf(clip, t);
				const drift = Math.abs(out.timestamp - expected);
				// The first pull after the jump may serve the pre-seek held frame
				// while the async re-anchor runs; frame 1 onward must be correct.
				if (frame > 0 && drift > 1.5 * step) {
					secondPass.push(
						`t=${t.toFixed(3)} ${clip.id}: expected src ${expected.toFixed(3)} got ${out.timestamp.toFixed(3)}`,
					);
				}
			}
			if (frame % 4 === 0) await flushMicrotasks(120);
		}
		cache.setPlaybackActive(false);

		expect(secondPass.slice(0, 10)).toEqual([]);
	});

	test("resuming a released stream rebuilds even when the held frame covers the playhead", async () => {
		const cache = new VideoCache();
		liveCaches.push(cache);
		const source: MediaSource = {
			kind: "file",
			file: new File([], "paused.mp4", { type: "video/mp4" }),
		};
		const request = { mediaId: "paused", source, time: 2, instanceKey: "clip" };
		cache.attach({
			getTimelineVideos: () => [request],
			subscribe: () => () => {},
		});
		const paused = await cache.getFrameAt(request);
		expect(paused?.timestamp).toBeCloseTo(2, 5);
		cache.setScrubbing(false);
		expect(cache.getStats().pipelines["paused::clip"].pending0).toBe(0);

		const exactSampling = spyOn(cache, "getExactFrameAt");
		const scheduleSeekCalls = spyOn(
			cache as unknown as { scheduleSeek: (key: string, time: number) => void },
			"scheduleSeek",
		);
		cache.setPlaybackActive(true);
		await cache.getFrameAt(request);
		await flushMicrotasks();
		// Re-anchoring started eagerly on setPlaybackActive(true), never via an
		// implicit scheduleSeek inside the playing getFrameAtSync hot loop.
		expect(scheduleSeekCalls).not.toHaveBeenCalled();
		scheduleSeekCalls.mockRestore();
		// The decode clock must advance before it can request the next frame.
		expect(cache.getHeldFrameSourceSeconds("paused", "clip")).toBeGreaterThan(
			2,
		);
		const configurations = FakeVideoDecoder.configureCalls;
		for (let frame = 1; frame <= 8; frame++) {
			// Sample inside the frame window, not at rounded microsecond boundaries.
			const time = 2 + (frame + 0.5) / FPS;
			const output = await cache.getFrameAt({ ...request, time });
			expect(output?.timestamp).toBeCloseTo(2 + frame / FPS, 5);
			await flushMicrotasks();
		}
		expect(FakeVideoDecoder.configureCalls).toBe(configurations);
		expect(exactSampling).not.toHaveBeenCalled();
		exactSampling.mockRestore();
		cache.setPlaybackActive(false);
		const snapshot = cache.getStats().pipelines["paused::clip"];
		expect(snapshot.fifoLen).toBe(0);
		expect(snapshot.pending0).toBe(0);
		expect(snapshot.hasHeldFrame).toBe(true);
	});

	test("source analysis keeps full frames while the preview uses native textures", async () => {
		const { setNativeVideoInvokeExecutor } = await import("../native-producer");
		const { setVideoCacheDecodeBackend } = await import("../service");
		const { mediaInputSourceAdapter } = await import(
			"@/lib/media/input-source"
		);
		const file: MediaSource = { kind: "file", file: new File([], "hero8.mp4") };
		const createSource = mediaInputSourceAdapter.create.bind(
			mediaInputSourceAdapter,
		);
		const readable = spyOn(
			mediaInputSourceAdapter,
			"create",
		).mockImplementation(() => createSource(file));
		let nativeReads = 0;
		setNativeVideoInvokeExecutor(async () => {
			nativeReads++;
			throw new Error("unexpected native texture");
		});
		setVideoCacheDecodeBackend("native");
		const reader = VideoCache.openExactFrameReader("hero8", {
			kind: "native-path",
			path: "hero8.mp4",
		});
		const sibling = VideoCache.openExactFrameReader("hero8", {
			kind: "native-path",
			path: "hero8.mp4",
		});
		const scoped = VideoCache.openExactFrameReader("hero8", file, 1);
		try {
			const frame = await reader.read(2, 0);
			expect(frame?.timestamp).toBe(2);
			expect(frame?.width).toBe(640);
			expect(frame?.kind).toBe("video-frame");
			await reader.close();
			await expect(reader.read(2, 0)).rejects.toThrow("closed");
			expect((await sibling.read(3, 0))?.timestamp).toBe(3);
			expect((await scoped.read(3, 1))?.timestamp).toBe(3);
			await expect(scoped.read(3, 0)).rejects.toThrow(
				"outside this frame reader",
			);
			expect(nativeReads).toBe(0);
		} finally {
			await reader.close();
			await sibling.close();
			await scoped.close();
			readable.mockRestore();
			setNativeVideoInvokeExecutor(null);
			setVideoCacheDecodeBackend(null);
		}
	});

	test("Tauri surface disposal closes owned frames, preserves siblings, and awaits registered provider teardown", async () => {
		const { CODEC_BACKEND_API_VERSION, NATIVE_CODEC_PROTOCOL_MAJOR } =
			await import("@rimecut/api");
		const { featureRegistry } = await import("@/lib/plugins/registry");
		const { videoCache: routed } = await import(
			"../../../../../tauri/src/shims/runtime-video-cache"
		);
		liveCaches.push(sharedWebCache);
		const source: MediaSource = {
			kind: "file",
			file: new File([], "cover.mp4", { type: "video/mp4" }),
		};
		sharedWebCache.attach({
			getTimelineVideos: () => [
				{ mediaId: "cover", source, instanceKey: "clip" },
			],
			subscribe: () => () => {},
		});
		const owner = "__scene:release-test:";
		const owned = await sharedWebCache.getExactFrameAt({
			mediaId: "cover",
			source,
			time: 2,
			instanceKey: sourceInstanceKey(owner, "clip"),
		});
		const sibling = await sharedWebCache.getExactFrameAt({
			mediaId: "cover",
			source,
			time: 3,
			instanceKey: sourceInstanceKey("__scene:sibling:", "clip"),
		});
		if (
			!(owned?.source instanceof FakeVideoFrame) ||
			!(sibling?.source instanceof FakeVideoFrame)
		)
			throw new Error("expected independently owned decoded frames");
		const closeGate = Promise.withResolvers<void>();
		const providerReleaseOwners: string[] = [];
		const router = featureRegistry.getCodecBackendRouter();
		router.register({
			id: "com.acme.test-codec",
			providerId: "com.acme.test-codec",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => ({
				protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
				platform: "windows",
				decode: {
					available: true,
					codecs: ["h264"],
					sourceKinds: ["native-path"],
					gpuInterop: "d3d11",
					dualTrack: false,
				},
				encode: {
					available: false,
					codecs: [],
					containers: ["mp4"],
					audioMux: false,
					gpuInput: false,
				},
			}),
			services: {
				media: {} as never,
				texture: {} as never,
				compositor: {} as never,
				videoCache: {
					attach() {},
					clearAll() {},
					clearVideo() {},
					cancelPendingSeeks() {},
					setPlaybackActive() {},
					setScrubbing() {},
					subscribe: () => () => {},
					async releaseSourceOwner(value: string) {
						providerReleaseOwners.push(value);
						await closeGate.promise;
					},
					hasPendingSeek: () => false,
					getFrameAt: async () => null,
					getExactFrameAt: async () => null,
					getCurrentFrame: () => null,
					getDualFrameAtSync: () => null,
					hasSecondaryTrack: () => false,
				},
			},
		});
		try {
			let released = false;
			const release = Promise.resolve(routed.releaseSourceOwner(owner)).then(
				() => {
					released = true;
				},
			);
			await flushMicrotasks(8);
			expect(owned.source.closed).toBe(true);
			expect(sibling.source.closed).toBe(false);
			expect(released).toBe(false);
			expect(providerReleaseOwners).toEqual([owner]);
			closeGate.resolve();
			await release;
			expect(released).toBe(true);
			await routed.releaseSourceOwner(owner);
			expect(
				sharedWebCache.getCurrentFrame(
					"cover",
					sourceInstanceKey(owner, "clip"),
				),
			).toBeNull();
			expect(
				sharedWebCache.getCurrentFrame(
					"cover",
					sourceInstanceKey("__scene:sibling:", "clip"),
				)?.source,
			).toBe(sibling.source);
		} finally {
			closeGate.resolve();
			await router.unregister("com.acme.test-codec");
		}
	});

	test("cold getExactFrameAt reuses the initial decoder and overlapping export occurrences isolate from preview without ping-pong resets", async () => {
		const { WorkerMediaSource } = await import(
			"@/lib/headless/worker-media-source"
		);
		const cache = new VideoCache();
		liveCaches.push(cache);
		const file = new File([], "hero8.mp4", { type: "video/mp4" });
		const source: MediaSource = { kind: "file", file };
		const workerSource = new WorkerMediaSource();
		workerSource.set({
			id: "hero8",
			name: "hero8.mp4",
			type: "video",
			source,
		} as never);
		workerSource.syncTimelineInstances([
			{ mediaId: "hero8", instanceKey: "main/preview-clip" },
		]);
		cache.attach(workerSource);

		// Cold exact read configures exactly 1 decoder (no redundant post-init fullResetSeek).
		FakeVideoDecoder.configureCalls = 0;
		const previewFrame = await cache.getExactFrameAt({
			mediaId: "hero8",
			source,
			time: 1,
			instanceKey: "main/preview-clip",
		});
		expect(previewFrame?.timestamp).toBeCloseTo(1, 5);
		expect(FakeVideoDecoder.configureCalls).toBe(1);

		// Export another scene containing two overlapping clips of the same mediaId.
		const exportOwner = "__scene:export-job-1:";
		const releaseExportScope = workerSource.retainTimelineInstances(
			"export:job-1",
			[
				{ mediaId: "hero8", instanceKey: "sub/clip-a" },
				{ mediaId: "hero8", instanceKey: "sub/clip-b" },
			],
		);

		const configuresBeforeExport = FakeVideoDecoder.configureCalls;
		for (let f = 0; f < 10; f++) {
			const frameA = await cache.getExactFrameAt({
				mediaId: "hero8",
				source,
				time: f / FPS,
				instanceKey: sourceInstanceKey(exportOwner, "sub/clip-a"),
			});
			const frameB = await cache.getExactFrameAt({
				mediaId: "hero8",
				source,
				time: 3 + f / FPS,
				instanceKey: sourceInstanceKey(exportOwner, "sub/clip-b"),
			});
			expect(frameA?.timestamp).toBeCloseTo(f / FPS, 5);
			expect(frameB?.timestamp).toBeCloseTo(3 + f / FPS, 5);
		}
		// One decoder for sub/clip-a + one for sub/clip-b, zero ping-pong resets.
		expect(FakeVideoDecoder.configureCalls - configuresBeforeExport).toBe(2);

		cache.releaseSourceOwner(exportOwner);
		releaseExportScope();

		// Export pipelines are completely disposed while active preview survives untouched.
		expect(Object.keys(cache.getStats().pipelines)).toEqual([
			"hero8::main/preview-clip",
		]);
		expect(cache.getCurrentFrame("hero8", "main/preview-clip")).not.toBeNull();
	});
});
