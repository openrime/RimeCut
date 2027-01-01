/**
 * PairedProducer unit tests (F0.2).
 *
 * WebCodecs is a browser API; Bun's test runner has no VideoDecoder /
 * VideoFrame. We inject minimal fakes onto `globalThis` and a hand-rolled
 * `PairedDemuxerBackend` mock. The fakes are named at module load with a
 * one-line reason so no `as` assertion appears inline in test bodies.
 *
 * Scenarios covered (from doc §5.3 F0.2 verification list):
 *   1. Single-track — chunks flow, commitPair fires per frame
 *   2. Dual-track — staging accumulates until mate arrives, then commit
 *   3. Dual-track — mates arriving out of order still commit correctly
 *   4. seekTo full success → firstFrameReady resolves
 *   5. seekTo timeout (no decoder output) → firstFrameReady resolves
 *   6. seekTo P0 fast-path forward within GOP — no decoder reset, promise
 *      created and resolved on the emitted target frame
 *   8. dispose mid-flight → firstFrameReady resolves + resources cleaned
 *   9. commitPair empty→has fires onFrameAvailable; subsequent pushes don't
 *   10. Backpressure (§4.6 F8a) — runFeed stops when pending hits targetDepth
 */

import { describe, expect, test } from "bun:test";
import type { PairedDemuxerBackend } from "../paired-demuxer-backend";
import { PairedProducer, selectPairedVideoFrame } from "../paired-producer";
import {
	pipelineShareFor,
	registerPipeline,
	unregisterPipeline,
} from "../gpu-budget";

// ── Fakes ────────────────────────────────────────────────────────────────

interface FakeVideoFrameInit {
	timestamp: number;
	duration?: number;
}

class FakeVideoFrame {
	closed = false;
	readonly timestamp: number;
	readonly duration: number | null;

	constructor(init: FakeVideoFrameInit) {
		this.timestamp = init.timestamp;
		this.duration = init.duration ?? null;
	}

	close(): void {
		this.closed = true;
	}
}

type DecoderState = "unconfigured" | "configured" | "closed";

interface FakeVideoDecoderInit {
	output: (frame: FakeVideoFrame) => void;
	error: (err: DOMException) => void;
}

/**
 * Recorded decode() invocation. Tests fire matching output frames via
 * `emitOutput` to simulate the real hardware decoder returning them.
 */
interface DecodeCall {
	chunk: FakeEncodedVideoChunk;
}

class FakeVideoDecoder {
	static instances: FakeVideoDecoder[] = [];
	static failConfigureAt = -1;
	static configSupported = true;
	static decodeError: DOMException | null = null;
	static delayOutputs = false;
	static configSupportGate: Promise<void> | null = null;
	/** Configs passed to configure(), in call order. */
	static configureCalls: VideoDecoderConfig[] = [];
	state: DecoderState = "unconfigured";
	readonly decodeCalls: DecodeCall[] = [];
	readonly output: (frame: FakeVideoFrame) => void;
	readonly errorCb: (err: DOMException) => void;
	private readonly delayedChunks: FakeEncodedVideoChunk[] = [];

	constructor(init: FakeVideoDecoderInit) {
		this.output = init.output;
		this.errorCb = init.error;
		FakeVideoDecoder.instances.push(this);
	}

	configure(config: VideoDecoderConfig): void {
		if (FakeVideoDecoder.instances.length === FakeVideoDecoder.failConfigureAt)
			throw new DOMException(
				"Decoder configuration failed",
				"NotSupportedError",
			);
		this.state = "configured";
		FakeVideoDecoder.configureCalls.push(config);
	}

	reset(): void {
		this.state = "unconfigured";
		this.decodeCalls.length = 0;
	}

	close(): void {
		this.state = "closed";
	}

	decode(chunk: FakeEncodedVideoChunk): void {
		if (FakeVideoDecoder.decodeError !== null)
			throw FakeVideoDecoder.decodeError;
		this.decodeCalls.push({ chunk });
		if (FakeVideoDecoder.delayOutputs) this.delayedChunks.push(chunk);
	}

	async flush(): Promise<void> {
		while (this.delayedChunks.length > 0) {
			const chunk = this.delayedChunks.shift();
			if (chunk !== undefined) {
				this.emitOutput((chunk.sampleIndex * 1_000_000) / 30);
			}
		}
	}
	static clearInstances(): void {
		FakeVideoDecoder.instances = [];
		FakeVideoDecoder.failConfigureAt = -1;
		FakeVideoDecoder.configSupported = true;
		FakeVideoDecoder.decodeError = null;
		FakeVideoDecoder.delayOutputs = false;
		FakeVideoDecoder.configSupportGate = null;
		FakeVideoDecoder.configureCalls = [];
	}

	/** Simulate the hardware decoder outputting a frame at `timestampUs`. */
	emitOutput(timestampUs: number): FakeVideoFrame {
		const frame = new FakeVideoFrame({ timestamp: timestampUs });
		this.output(frame);
		return frame;
	}

	static async isConfigSupported(
		config: VideoDecoderConfig,
	): Promise<VideoDecoderSupport> {
		if (FakeVideoDecoder.configSupportGate !== null) {
			await FakeVideoDecoder.configSupportGate;
		}
		// Mimic Chromium: HEVC has no software decoder. Used to verify the
		// escalation probe keeps the original config instead of throwing.
		const softwareOnly =
			config.hardwareAcceleration === "prefer-software" &&
			config.codec.startsWith("hev");
		const supported: Pick<VideoDecoderSupport, "supported"> = {
			supported: FakeVideoDecoder.configSupported && !softwareOnly,
		};
		return supported satisfies Pick<
			VideoDecoderSupport,
			"supported"
		> as VideoDecoderSupport;
	}
}

interface FakeEncodedVideoChunk {
	__tag: "chunk";
	sampleIndex: number;
	type: EncodedVideoChunkType;
}

// ── Global installation ──────────────────────────────────────────────────

// Bun's test environment has no WebCodecs. We install our fakes onto
// `globalThis` under the real API names so PairedProducer's `new VideoDecoder`
// / `VideoDecoder.isConfigSupported` calls hit them. Both fakes intentionally
// match only the surface PairedProducer uses; the `as unknown as ...` casts
// exist because the DOM type surface is intentionally not implemented in full.
const injectedGlobals = globalThis as unknown as {
	VideoDecoder?: unknown;
	VideoFrame?: unknown;
};
injectedGlobals.VideoDecoder = FakeVideoDecoder;
injectedGlobals.VideoFrame = FakeVideoFrame;

// ── PairedDemuxerBackend mock ────────────────────────────────────────────

class MockPairedDemuxerBackend {
	readonly frameCount: number;
	readonly gopSize: number;
	readonly isDualTrack: boolean;
	readonly firstPtsUs: number;

	/** Recorded streamFrom calls: (fromSecs, trackIndex). */
	readonly streamFromCalls: Array<{
		fromSecs: number | null;
		trackIndex: 0 | 1;
	}> = [];

	/**
	 * Chunks to return from streamFrom(*, 0) and streamFrom(*, 1). Tests push
	 * chunks with a specific sampleIndex to control what the fake decoder gets.
	 */
	pendingChunks0: FakeEncodedVideoChunk[] = [];
	pendingChunks1: FakeEncodedVideoChunk[] = [];

	constructor(opts: {
		frameCount: number;
		isDualTrack: boolean;
		gopSize?: number;
		firstPtsUs?: number;
	}) {
		this.frameCount = opts.frameCount;
		this.isDualTrack = opts.isDualTrack;
		this.gopSize = opts.gopSize ?? 30;
		this.firstPtsUs = opts.firstPtsUs ?? 0;
	}

	timeAtSample(index: number): number {
		return this.firstPtsUs / 1_000_000 + index / 30;
	}

	indexForTimestampUs(tsUs: number): number {
		return Math.round((tsUs - this.firstPtsUs) / (1_000_000 / 30));
	}

	distanceFromKeyframe(index: number): number {
		return index % 30;
	}

	findSampleAtTime(timeSecs: number): number {
		return Math.max(
			0,
			Math.floor((timeSecs - this.firstPtsUs / 1_000_000) * 30),
		);
	}

	streamFrom(
		fromSecs: number | null,
		trackIndex: 0 | 1,
	): AsyncGenerator<FakeEncodedVideoChunk, void, unknown> {
		this.streamFromCalls.push({ fromSecs, trackIndex });
		const queue = trackIndex === 0 ? this.pendingChunks0 : this.pendingChunks1;
		return (async function* () {
			while (queue.length > 0) {
				const next = queue.shift();
				if (next === undefined) break;
				yield next;
				// Yield to microtask so tests can observe intermediate state.
				await Promise.resolve();
			}
		})() as AsyncGenerator<FakeEncodedVideoChunk, void, unknown>;
	}
}

/**
 * PairedProducer's constructor takes `PairedDemuxerBackend` by concrete type
 * (Rev 6). MockPairedDemuxerBackend implements the same surface but isn't a
 * subclass, so we hand it in through a single named cast with a reason.
 */
function asBackend(mock: MockPairedDemuxerBackend): PairedDemuxerBackend {
	// Structural equivalent for tests; real backend has private fields the
	// mock does not need. Boundary cast, not inlined.
	return mock as unknown as PairedDemuxerBackend;
}

// ── Test fixture builder ─────────────────────────────────────────────────

interface Fixture {
	backend: MockPairedDemuxerBackend;
	producer: PairedProducer;
	decoders: FakeVideoDecoder[];
	onFrameAvailableCount: () => number;
	fatalErrors: DOMException[];
}

const dummyConfig: VideoDecoderConfig = {
	codec: "avc1.42E01E",
	codedWidth: 1920,
	codedHeight: 1080,
};

async function build(opts: {
	isDualTrack: boolean;
	frameCount?: number;
	codec?: string;
	hardwareAcceleration?: VideoDecoderConfig["hardwareAcceleration"];
}): Promise<Fixture> {
	FakeVideoDecoder.clearInstances();
	const config: VideoDecoderConfig = {
		...dummyConfig,
		...(opts.codec !== undefined ? { codec: opts.codec } : {}),
		...(opts.hardwareAcceleration !== undefined
			? { hardwareAcceleration: opts.hardwareAcceleration }
			: {}),
	};
	const backend = new MockPairedDemuxerBackend({
		frameCount: opts.frameCount ?? 300,
		isDualTrack: opts.isDualTrack,
	});
	let count = 0;
	const fatalErrors: DOMException[] = [];
	const producer = new PairedProducer(
		asBackend(backend),
		config,
		opts.isDualTrack ? config : null,
		30,
		() => {
			count++;
		},
		false,
		(err) => fatalErrors.push(err),
	);
	await producer.init();
	return {
		backend,
		producer,
		decoders: FakeVideoDecoder.instances.slice(),
		onFrameAvailableCount: () => count,
		fatalErrors,
	};
}

function chunk(
	sampleIndex: number,
	type: EncodedVideoChunkType = "key",
): FakeEncodedVideoChunk {
	return { __tag: "chunk", sampleIndex, type };
}

/** Sleep just long enough for the microtask queue to drain. */
async function tick(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

/** Wait for observable setup/feed progress instead of a fixed microtask count. */
async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await tick();
	}
	throw new Error("Producer did not reach the expected state");
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("PairedProducer", () => {
	describe("fatal recovery", () => {
		test("lost codec support during seek is reported and releases the pipeline", async () => {
			const fx = await build({ isDualTrack: true });
			try {
				FakeVideoDecoder.configSupported = false;
				await fx.producer.seekTo(50);
				expect(fx.fatalErrors).toHaveLength(1);
				expect(fx.fatalErrors[0].name).toBe("OperationError");
				expect(fx.fatalErrors[0].message).toContain("Codec not supported");
				expect(fx.decoders.every((d) => d.state === "closed")).toBe(true);
			} finally {
				fx.producer.dispose();
			}
		});

		for (const isDualTrack of [false, true]) {
			for (const track of isDualTrack ? [0, 1] : [0]) {
				test(`rebuild failure on track ${track} retires the ${isDualTrack ? "dual" : "single"} pipeline`, async () => {
					const fx = await build({ isDualTrack });
					try {
						FakeVideoDecoder.failConfigureAt =
							FakeVideoDecoder.instances.length + track + 1;
						await fx.producer.seekTo(50);
						expect(fx.fatalErrors).toHaveLength(1);
						expect(fx.fatalErrors[0].name).toBe("NotSupportedError");
						expect(
							FakeVideoDecoder.instances.every((d) => d.state === "closed"),
						).toBe(true);
						const late = FakeVideoDecoder.instances.at(-1)?.emitOutput(0);
						expect(late?.closed).toBe(true);
						expect(fx.producer.buffered).toBe(0);
						fx.producer.pump();
						await fx.producer.seekTo(60);
						expect(fx.fatalErrors).toHaveLength(1);
					} finally {
						fx.producer.dispose();
					}
				});
			}
		}

		for (const name of ["AbortError", "InvalidStateError", "DataError"]) {
			test(`current ${name} wakes seek waiters and retires the pipeline`, async () => {
				const fx = await build({ isDualTrack: true });
				try {
					// Keep this request on the forward path so firstFrameReady exists
					// before the asynchronous feed reaches the failing decode call.
					fx.decoders[0].emitOutput(0);
					fx.decoders[1].emitOutput(0);
					fx.backend.pendingChunks0.push(chunk(1));
					fx.backend.pendingChunks1.push(chunk(1));
					const error = new DOMException("Current decode failed", name);
					FakeVideoDecoder.decodeError = error;
					let seekSettled = false;
					const seek = fx.producer.seekTo(1).then(() => {
						seekSettled = true;
					});
					let firstSettled = false;
					const first = fx.producer.firstFrameReady?.then(() => {
						firstSettled = true;
					});
					for (let i = 0; i < 60; i++) await Promise.resolve();
					expect(firstSettled).toBe(true);
					expect(seekSettled).toBe(true);
					await Promise.all([seek, first]);
					expect(fx.fatalErrors).toEqual([error]);
					expect(fx.decoders.every((d) => d.state === "closed")).toBe(true);
					expect(fx.producer.getSnapshot().pending0).toBe(0);
					expect(fx.producer.getSnapshot().pending1).toBe(0);
				} finally {
					fx.producer.dispose();
				}
			});
		}

		test("intentional cancellation suppresses a late feed failure", async () => {
			const fx = await build({ isDualTrack: false });
			try {
				const { promise, reject } = Promise.withResolvers<never>();
				fx.backend.streamFrom = () =>
					(async function* () {
						await promise;
						yield chunk(50);
					})();
				const seek = fx.producer.seekTo(50);
				for (let i = 0; i < 30; i++) await Promise.resolve();
				fx.producer.cancelPendingDecode();
				reject(new DOMException("Cancelled read", "InvalidStateError"));
				await seek;
				expect(fx.fatalErrors).toHaveLength(0);
			} finally {
				fx.producer.dispose();
			}
		});
	});

	describe("single-track mode", () => {
		test("commit fires immediately on decoder output", async () => {
			const fx = await build({ isDualTrack: false });
			expect(fx.decoders.length).toBe(1);
			expect(fx.producer.buffered).toBe(0);

			fx.decoders[0].emitOutput(0);
			expect(fx.producer.buffered).toBe(1);
			expect(fx.producer.headIndex).toBe(0);
			expect(fx.onFrameAvailableCount()).toBe(1);

			fx.decoders[0].emitOutput(33333);
			expect(fx.producer.buffered).toBe(2);
			// FIFO edge fires only on empty→has, not on subsequent pushes.
			expect(fx.onFrameAvailableCount()).toBe(1);

			fx.producer.dispose();
		});

		test("frame coverage uses a half-open presentation window", async () => {
			const fx = await build({ isDualTrack: false });
			fx.decoders[0].emitOutput(0);
			expect(fx.producer.frameCoversTime(0)).toBe(false);
			expect(fx.producer.advanceTo(0)).toBe(true);
			expect(fx.producer.frameCoversTime(0)).toBe(true);
			expect(fx.producer.frameCoversTime(1 / 30)).toBe(false);
			expect(fx.producer.frameCoversTime(0.03)).toBe(true);
			fx.producer.dispose();
		});

		test("flushes delayed output at packet EOS", async () => {
			const fx = await build({ isDualTrack: false, frameCount: 4 });
			FakeVideoDecoder.delayOutputs = true;
			for (let i = 0; i < 4; i++) fx.backend.pendingChunks0.push(chunk(i));
			fx.producer.pump();
			for (let i = 0; i < 10 && !fx.producer.getSnapshot().eos; i++) {
				await tick();
			}
			expect(fx.producer.getSnapshot().eos).toBe(true);
			expect(fx.producer.getSnapshot().lastDecodedIndex).toBe(3);
			expect(fx.producer.advanceTo(3 / 30)).toBe(true);
			expect(fx.producer.peekCurrent()?.sampleIndex).toBe(3);
			fx.producer.dispose();
		});
		test("single-track rejects rear-frame selection", async () => {
			const fx = await build({ isDualTrack: false });
			fx.decoders[0].emitOutput(0);
			const head = fx.producer.peek();
			expect(head).not.toBeNull();
			if (!head) throw new Error("expected primary frame");
			expect(selectPairedVideoFrame(head, 1)).toBeNull();
			fx.producer.dispose();
		});

		test("dispose closes decoder and unblocks awaiters", async () => {
			const fx = await build({ isDualTrack: false });
			const seekPromise = fx.producer.seekTo(50);
			// D11: seekTo full-reset closes the current decoder and awaits
			// `createDecoder` (which itself awaits `isConfigSupported`) before
			// `waitForTarget` sets `firstFrameReady`. Give microtasks a chance
			// to reach that point.
			await tick();
			await tick();
			expect(fx.producer.firstFrameReady).not.toBeNull();
			const firstFrameAwaiter = fx.producer.firstFrameReady;

			fx.producer.dispose();
			// Both promises resolve — no leak, no hang.
			await Promise.all([seekPromise, firstFrameAwaiter]);
			// After the full-reset path, the original `fx.decoders[0]` was
			// closed and replaced. dispose closes the replacement — the
			// current entry in `FakeVideoDecoder.instances`.
			expect(FakeVideoDecoder.instances.at(-1)?.state).toBe("closed");
		});

		test("dispose cancels a decoder configuration that is still pending", async () => {
			const fx = await build({ isDualTrack: false });
			const { promise: configProbe, resolve: releaseProbe } =
				Promise.withResolvers<void>();
			FakeVideoDecoder.configSupportGate = configProbe;

			const seekPromise = fx.producer.seekTo(50);
			await tick();
			await tick();
			fx.producer.dispose();
			releaseProbe();
			await seekPromise;

			expect(FakeVideoDecoder.instances).toHaveLength(1);
		});
	});

	describe("fatal decoder errors", () => {
		test("notifies onFatalDecoderError once when the decoder dies unrecoverably", async () => {
			const calls: string[] = [];
			const backend = new MockPairedDemuxerBackend({
				frameCount: 10,
				isDualTrack: false,
			});
			const producer = new PairedProducer(
				asBackend(backend),
				{ ...dummyConfig },
				null,
				30,
				undefined,
				false,
				(err) => calls.push(String(err)),
			);
			await producer.init();
			// Simulate device loss: the decoder invokes its error callback.
			const decoder = FakeVideoDecoder.instances.at(-1);
			if (!decoder) throw new Error("decoder not created");
			decoder.errorCb(new DOMException("Decoding error.", "EncodingError"));
			expect(calls).toHaveLength(1);
			// Second error must not re-notify after dispose.
			producer.dispose();
			decoder.errorCb(new DOMException("Decoding error.", "EncodingError"));
			expect(calls).toHaveLength(1);
		});
	});

	describe("global decode-budget sharing (VRAM fairness)", () => {
		test("registering a second pipeline halves the fair cap of the first", () => {
			const idA = "test-budget-a";
			const idB = "test-budget-b";
			const capA1 = registerPipeline(idA, 4_500_000);
			const capB = registerPipeline(idB, 4_500_000);
			// Equal per-frame cost -> equal split of the budget.
			expect(capB).toBeLessThan(capA1);
			expect(capB).toBe(Math.floor(capA1 / 2));
			// The registered id reads its live share (shrink without re-register).
			expect(pipelineShareFor(idA)).toBe(capB);
			expect(pipelineShareFor(idB)).toBe(capB);
			unregisterPipeline(idA);
			unregisterPipeline(idB);
		});

		test("dispose unregisters and restores sibling share", () => {
			const idA = "test-budget-share-a";
			const idB = "test-budget-share-b";
			const fullShare = registerPipeline(idA, 4_500_000);
			const halved = registerPipeline(idB, 4_500_000);
			// Shrinking is observable through the live share of the survivor.
			expect(halved).toBeLessThan(fullShare);
			expect(pipelineShareFor(idA)).toBe(halved);
			unregisterPipeline(idB);
			// Releasing the sibling returns the survivor to its full share.
			expect(pipelineShareFor(idA)).toBe(fullShare);
			unregisterPipeline(idA);
		});
	});

	describe("decoder acceleration degradation (GPU-less sessions)", () => {
		test("degrades prefer-hardware to no-preference when hardware probe rejects", async () => {
			// GPU-less sessions (RDP/headless): isConfigSupported returns false
			// for prefer-hardware but software decode remains available.
			const origProbe =
				FakeVideoDecoder.isConfigSupported.bind(FakeVideoDecoder);
			FakeVideoDecoder.isConfigSupported = async (
				config: VideoDecoderConfig,
			) => {
				if (config.hardwareAcceleration === "prefer-hardware")
					return { supported: false } as VideoDecoderSupport;
				return origProbe(config);
			};
			try {
				const fx = await build({
					isDualTrack: false,
					codec: "avc1.640033",
					hardwareAcceleration: "prefer-hardware",
				});
				const configured = FakeVideoDecoder.configureCalls.at(-1);
				expect(configured?.hardwareAcceleration).toBe("no-preference");
				fx.producer.dispose();
			} finally {
				FakeVideoDecoder.isConfigSupported = origProbe;
			}
		});

		test("throws listing tried modes when every acceleration mode is rejected", async () => {
			const origProbe =
				FakeVideoDecoder.isConfigSupported.bind(FakeVideoDecoder);
			FakeVideoDecoder.isConfigSupported = async () =>
				({ supported: false }) as VideoDecoderSupport;
			try {
				const fx = await build({
					isDualTrack: false,
					codec: "avc1.640033",
					hardwareAcceleration: "prefer-hardware",
				});
				fx.producer.dispose();
				throw new Error("expected init to reject");
			} catch (err) {
				expect((err as Error).message).toContain("Codec not supported");
				expect((err as Error).message).toContain("prefer-hardware");
				expect((err as Error).message).toContain("prefer-software");
			} finally {
				FakeVideoDecoder.isConfigSupported = origProbe;
			}
		});
	});

	describe("dual-track mode", () => {
		test("frames pair via staging when arriving separately", async () => {
			const fx = await build({ isDualTrack: true });
			expect(fx.decoders.length).toBe(2);

			// Frame 0 from track0 first — sits in staging alone.
			fx.decoders[0].emitOutput(0);
			expect(fx.producer.buffered).toBe(0);
			expect(fx.producer.getSnapshot().stagingSize).toBe(1);

			// Mate from track1 arrives — pair commits.
			fx.decoders[1].emitOutput(0);
			expect(fx.producer.buffered).toBe(1);
			expect(fx.producer.getSnapshot().stagingSize).toBe(0);
			const head = fx.producer.peek();
			expect(head).not.toBeNull();
			expect(head?.sampleIndex).toBe(0);
			expect(head?.frame1).not.toBeNull();

			fx.producer.dispose();
		});

		test("mates arriving out of order still pair by sampleIndex", async () => {
			const fx = await build({ isDualTrack: true });

			// Track0 pushes frames 0, 1; track1 pushes frame 1 first, then 0.
			fx.decoders[0].emitOutput(0);
			fx.decoders[0].emitOutput(33333);
			expect(fx.producer.getSnapshot().stagingSize).toBe(2);

			// Frame 1 mate arrives before frame 0 mate — pairs anyway.
			fx.decoders[1].emitOutput(33333);
			expect(fx.producer.buffered).toBe(1);
			expect(fx.producer.headIndex).toBe(1);

			fx.decoders[1].emitOutput(0);
			expect(fx.producer.buffered).toBe(2);

			fx.producer.dispose();
		});

		test("staging retains a full pending window when one decoder runs ahead", async () => {
			const fx = await build({ isDualTrack: true });
			for (let i = 0; i <= 30; i++)
				fx.decoders[0].emitOutput((i * 1_000_000) / 30);

			expect(fx.producer.getSnapshot().stagingSize).toBe(31);
			fx.decoders[1].emitOutput(0);
			expect(fx.producer.peek()?.sampleIndex).toBe(0);

			fx.producer.dispose();
		});

		test("flushes delayed output on both tracks at EOS", async () => {
			const fx = await build({ isDualTrack: true, frameCount: 3 });
			FakeVideoDecoder.delayOutputs = true;
			for (let i = 0; i < 3; i++) {
				fx.backend.pendingChunks0.push(chunk(i));
				fx.backend.pendingChunks1.push(chunk(i));
			}
			fx.producer.pump();
			for (let i = 0; i < 10 && !fx.producer.getSnapshot().eos; i++) {
				await tick();
			}
			expect(fx.producer.getSnapshot().eos).toBe(true);
			expect(fx.producer.advanceTo(2 / 30)).toBe(true);
			expect(fx.producer.peekCurrent()?.frame1).not.toBeNull();
			fx.producer.dispose();
		});

		test("dispose closes both decoders", async () => {
			const fx = await build({ isDualTrack: true });
			fx.producer.dispose();
			expect(fx.decoders[0].state).toBe("closed");
			expect(fx.decoders[1].state).toBe("closed");
		});

		test("pending tail frames still pair after both packet iterators reach EOS", async () => {
			const fx = await build({ isDualTrack: true });
			fx.backend.pendingChunks0.push(chunk(10));
			fx.backend.pendingChunks1.push(chunk(10));

			const sampledPromise = fx.producer.sampleAt(10 / 30);
			await waitFor(() => fx.producer.getSnapshot().eos);
			expect(fx.producer.getSnapshot().eos).toBe(true);
			expect(fx.producer.isFeedEos).toBe(false);
			const [front, rear] = FakeVideoDecoder.instances.slice(-2);
			front.emitOutput((10 * 1_000_000) / 30);
			expect(fx.producer.isFeedEos).toBe(false);
			rear.emitOutput((10 * 1_000_000) / 30);
			const sampled = await sampledPromise;

			expect(fx.producer.isFeedEos).toBe(true);
			expect(sampled?.sampleIndex).toBe(10);
			fx.producer.dispose();
		});
	});

	describe("seekTo — firstFrameReady lifecycle (D1 fix)", () => {
		test("full path success resolves firstFrameReady and ignores late old-decoder output", async () => {
			const fx = await build({ isDualTrack: false });
			const oldDecoder = fx.decoders[0];
			fx.backend.pendingChunks0.push(chunk(50));

			const seekPromise = fx.producer.seekTo(50);
			await waitFor(() => FakeVideoDecoder.instances.at(-1) !== oldDecoder);
			const decoder = FakeVideoDecoder.instances.at(-1);
			expect(decoder).not.toBe(oldDecoder);
			const late = oldDecoder.emitOutput(0);
			expect(late.closed).toBe(true);
			expect(fx.producer.buffered).toBe(0);

			decoder?.emitOutput((50 * 1_000_000) / 30);
			await seekPromise;

			expect(fx.producer.buffered).toBeGreaterThan(0);
			expect(fx.producer.firstFrameReady).toBeNull();

			fx.producer.dispose();
		});

		test("full path timeout still resolves firstFrameReady", async () => {
			const fx = await build({ isDualTrack: false });
			fx.backend.pendingChunks0.push(chunk(50));

			// Mock timeout by fast-forwarding: we grab firstFrameReady early
			// and let seekTo return by ourselves through dispose.
			const seekPromise = fx.producer.seekTo(50);
			await waitFor(() => fx.producer.firstFrameReady !== null);
			const firstFrame = fx.producer.firstFrameReady;
			expect(firstFrame).not.toBeNull();

			// Dispose without ever emitting frame 50. The finally block runs
			// clearFirstFrame(true) → firstFrame resolves.
			fx.producer.dispose();
			if (firstFrame !== null) await firstFrame;
			await seekPromise;
			// If we get here without hanging, the D1 fix worked.
			expect(true).toBe(true);
		});

		test("P0 fast-path forward within GOP does not reset the decoder", async () => {
			const fx = await build({ isDualTrack: false });
			const decoder = fx.decoders[0];

			// Seed FIFO with frames 0..5 and record decoder state before seek.
			for (let i = 0; i <= 5; i++) {
				decoder.emitOutput((i * 1_000_000) / 30);
			}
			expect(fx.producer.buffered).toBe(6);
			expect(fx.producer.getSnapshot().lastDecodedIndex).toBe(5);
			expect(decoder.state).toBe("configured");

			// Queue up chunks 6..10 so runFeed has data to pull.
			for (let i = 6; i <= 10; i++) fx.backend.pendingChunks0.push(chunk(i));

			// seek forward to 10 — same GOP as lastDecoded=5, so P0 fast-path
			// runs: no full reset, firstFrameReady is created and awaits the
			// target frame.
			const seekPromise = fx.producer.seekTo(10);
			await tick();
			expect(decoder.state).toBe("configured");
			expect(fx.producer.firstFrameReady).not.toBeNull();

			// Simulate hw decoder emitting frame 10.
			decoder.emitOutput((10 * 1_000_000) / 30);
			await seekPromise;

			expect(fx.producer.firstFrameReady).toBeNull();
			expect(fx.producer.getSnapshot().lastDecodedIndex).toBeGreaterThanOrEqual(
				10,
			);

			fx.producer.dispose();
		});
	});

	describe("commitPair edge triggers", () => {
		test("onFrameAvailable fires only on empty→has transitions", async () => {
			const fx = await build({ isDualTrack: false });
			expect(fx.onFrameAvailableCount()).toBe(0);

			fx.decoders[0].emitOutput(0);
			expect(fx.onFrameAvailableCount()).toBe(1);

			fx.decoders[0].emitOutput(33333);
			fx.decoders[0].emitOutput(66666);
			expect(fx.onFrameAvailableCount()).toBe(1);

			// Advance through the queued frames so the producer retains ownership of
			// the held frame and closes it during disposal.
			expect(fx.producer.advanceTo(2 / 30)).toBe(true);
			expect(fx.producer.buffered).toBe(0);

			// Next push should fire again.
			fx.decoders[0].emitOutput(100000);
			expect(fx.onFrameAvailableCount()).toBe(2);

			fx.producer.dispose();
		});
	});

	describe("backpressure (§4.6 F8a)", () => {
		test("runFeed stops feeding when pending hits targetDepth", async () => {
			const fx = await build({ isDualTrack: false });

			// Preload 20 chunks; targetDepth defaults to fifoTarget once we pump.
			for (let i = 0; i < 20; i++) fx.backend.pendingChunks0.push(chunk(i));
			// pump() with default depth = fifoTarget (bounded by fifoCap).
			fx.producer.pump();
			await tick();
			await tick();

			// Without emitting any frame output, decoder.decode count is
			// bounded by targetDepth — NOT the full 20 preloaded chunks.
			const snapshot = fx.producer.getSnapshot();
			expect(snapshot.pending0).toBeLessThanOrEqual(snapshot.fifoTarget);
			expect(fx.decoders[0].decodeCalls.length).toBeLessThanOrEqual(
				snapshot.fifoTarget,
			);

			fx.producer.dispose();
		});
	});

	describe("high-level pull API (F0.3)", () => {
		test("peeks a synchronized successor without advancing or consuming it", async () => {
			const fx = await build({ isDualTrack: true });
			fx.producer.setState("playing");
			fx.decoders[0].emitOutput(0);
			fx.decoders[1].emitOutput(0);
			expect(fx.producer.pullAtTime(0)?.sampleIndex).toBe(0);
			fx.decoders[0].emitOutput(33333);
			expect(fx.producer.peekNextPair(0)).toBeNull();
			fx.decoders[1].emitOutput(33333);
			const buffered = fx.producer.buffered;
			const successor = fx.producer.peekNextPair(0);
			expect(successor?.sampleIndex).toBe(1);
			expect(successor?.frame1?.timestamp).toBe(33333);
			expect(fx.producer.peekNextPair(1)).toBeNull();
			expect(fx.producer.buffered).toBe(buffered);
			expect(fx.producer.peekCurrent()?.sampleIndex).toBe(0);
			expect(fx.producer.pullAtTime(0.034)?.sampleIndex).toBe(1);
			fx.producer.dispose();
		});

		test("peekCurrent + pullAtTime install held pair on first commit", async () => {
			const fx = await build({ isDualTrack: false });
			fx.producer.setState("playing");
			// Before any commit, peekCurrent is null and pullAtTime returns null.
			expect(fx.producer.peekCurrent()).toBeNull();
			expect(fx.producer.pullAtTime(0)).toBeNull();

			fx.decoders[0].emitOutput(0);
			// Pull advances the head into heldPair and returns it.
			const pulled = fx.producer.pullAtTime(0);
			expect(pulled).not.toBeNull();
			expect(pulled?.sampleIndex).toBe(0);
			expect(fx.producer.peekCurrent()?.sampleIndex).toBe(0);
			// FIFO is drained; buffered goes back to 0 after the pull.
			expect(fx.producer.buffered).toBe(0);

			fx.producer.dispose();
		});

		test("pullAtTime returns held during wall-clock gate close", async () => {
			// fps=30 → gate window ~33ms. Two pulls back-to-back share the
			// same held pair because the gate is closed.
			const fx = await build({ isDualTrack: false });
			fx.producer.setState("playing");
			fx.decoders[0].emitOutput(0);
			fx.decoders[0].emitOutput(33333);
			const first = fx.producer.pullAtTime(0);
			const second = fx.producer.pullAtTime(0);
			expect(first?.sampleIndex).toBe(0);
			expect(second?.sampleIndex).toBe(0);

			fx.producer.dispose();
		});

		test("pullAtTime holds the last frame while a seek is in flight", async () => {
			const fx = await build({ isDualTrack: false });
			fx.producer.setState("playing");
			fx.decoders[0].emitOutput(0);
			expect(fx.producer.pullAtTime(0)?.sampleIndex).toBe(0);
			// Kick off a fresh seek to sample 90 — waitForTarget will hang
			// because we never emit sample 90 from the (recreated) decoder.
			// During that window pullAtTime must return the held pair (never
			// null), which is the property this test guards.
			const inFlight = fx.producer.seekTo(90);
			// D11: seekTo full-reset closes the current decoder and awaits
			// createDecoder before entering waitForTarget. Yield enough
			// microtasks that the seeking flag is set AND the new decoder
			// is wired.
			await tick();
			await tick();
			await tick();
			const pulled = fx.producer.pullAtTime(0);
			expect(pulled?.sampleIndex).toBe(0);
			// dispose resolves the seek so the awaiting promise doesn't leak.
			fx.producer.dispose();
			await inFlight;
		});

		test("advanceTo drains + installs when target is in FIFO", async () => {
			const fx = await build({ isDualTrack: false });
			fx.producer.setState("paused");
			for (let i = 0; i <= 4; i++) {
				fx.decoders[0].emitOutput((i * 1_000_000) / 30);
			}
			expect(fx.producer.buffered).toBe(5);

			const ok = fx.producer.advanceTo(3 / 30);
			expect(ok).toBe(true);
			expect(fx.producer.peekCurrent()?.sampleIndex).toBe(3);
			// Only frame 4 remains in the FIFO.
			expect(fx.producer.buffered).toBe(1);
			expect(fx.producer.headIndex).toBe(4);

			fx.producer.dispose();
		});

		test("advanceTo returns false when target is out of FIFO range", async () => {
			const fx = await build({ isDualTrack: false });
			fx.producer.setState("paused");
			fx.decoders[0].emitOutput(0);
			// Target 5 seconds in the future — not buffered.
			expect(fx.producer.advanceTo(5)).toBe(false);
			expect(fx.producer.peekCurrent()).toBeNull();

			fx.producer.dispose();
		});

		test("releaseBuffers keeps the held frame, closes look-ahead, and reanchors on the next seek", async () => {
			const fx = await build({ isDualTrack: false });
			const decoder = fx.decoders[0];
			const frames = [0, 1, 2, 3].map((index) =>
				decoder.emitOutput((index * 1_000_000) / 30),
			);
			expect(fx.producer.advanceTo(1 / 30)).toBe(true);
			const heldIndex = fx.producer.peekCurrent()?.sampleIndex;

			fx.producer.releaseBuffers();

			expect(heldIndex).toBe(1);
			expect(frames[1].closed).toBe(false);
			expect(decoder.state).toBe("closed");
			expect(frames[0].closed).toBe(true);
			expect(frames[2].closed).toBe(true);
			expect(frames[3].closed).toBe(true);
			expect(fx.producer.buffered).toBe(0);
			expect(fx.producer.needsReanchor(2 / 30)).toBe(true);

			const late = decoder.emitOutput((4 * 1_000_000) / 30);
			expect(late.closed).toBe(true);
			expect(fx.producer.buffered).toBe(0);

			fx.backend.pendingChunks0.push(chunk(2));
			const seek = fx.producer.seekTo(2);
			for (let i = 0; i < 10 && FakeVideoDecoder.instances.length === 1; i++) {
				await tick();
			}
			const resumedDecoder = FakeVideoDecoder.instances.at(-1);
			expect(resumedDecoder).not.toBe(decoder);
			resumedDecoder?.emitOutput((2 * 1_000_000) / 30);
			await seek;
			expect(fx.producer.buffered).toBeGreaterThan(0);
			expect(fx.producer.advanceTo(2 / 30)).toBe(true);
			expect(fx.producer.peekCurrent()?.sampleIndex).toBe(2);

			fx.producer.dispose();
			expect(frames[1].closed).toBe(true);
		});
		test("releaseBuffers drops look-ahead before the first held frame", async () => {
			const fx = await build({ isDualTrack: false });
			const prefetched = fx.decoders[0].emitOutput(0);
			expect(fx.producer.peekCurrent()).toBeNull();
			expect(fx.producer.buffered).toBe(1);

			fx.producer.releaseBuffers();

			expect(prefetched.closed).toBe(true);
			expect(fx.producer.buffered).toBe(0);
			expect(fx.producer.needsReanchor(0)).toBe(true);
			fx.producer.dispose();
		});

		test("releaseBuffers closes an unpaired dual-track staging frame", async () => {
			const fx = await build({ isDualTrack: true });
			const front = fx.decoders[0].emitOutput(0);
			const rear = fx.decoders[1]?.emitOutput(0);
			expect(fx.producer.advanceTo(0)).toBe(true);
			const held = fx.producer.peekCurrent();
			const unmatched = fx.decoders[0].emitOutput(1_000_000 / 30);
			expect(fx.producer.getSnapshot().stagingSize).toBe(1);

			fx.producer.releaseBuffers();

			expect(front.closed).toBe(false);
			expect(rear?.closed).toBe(false);
			expect(held?.sampleIndex).toBe(0);
			expect(unmatched.closed).toBe(true);
			expect(fx.producer.getSnapshot().stagingSize).toBe(0);
			expect(fx.producer.buffered).toBe(0);

			fx.producer.dispose();
		});

		test("sampleAt returns the exact requested presentation index", async () => {
			const fx = await build({ isDualTrack: false });
			for (let i = 0; i <= 4; i++) {
				fx.decoders[0].emitOutput((i * 1_000_000) / 30);
			}

			const sampled = await fx.producer.sampleAt(3 / 30);

			expect(sampled?.sampleIndex).toBe(3);
			fx.producer.dispose();
		});

		test("sampleAt returns a target consumed into the held frame after seeking", async () => {
			const fx = await build({ isDualTrack: false });
			fx.backend.pendingChunks0.push(chunk(10));
			const seekTo = fx.producer.seekTo.bind(fx.producer);
			fx.producer.seekTo = async (targetIndex, seekDepth) => {
				await seekTo(targetIndex, seekDepth);
				fx.producer.advanceTo(targetIndex / 30);
			};

			const sampledPromise = fx.producer.sampleAt(10 / 30);
			// Full-reset seek invalidates the original decoder callback.
			await waitFor(
				() =>
					FakeVideoDecoder.instances
						.at(-1)
						?.decodeCalls.some(({ chunk }) => chunk.sampleIndex === 10) ===
					true,
			);
			FakeVideoDecoder.instances.at(-1)?.emitOutput((10 * 1_000_000) / 30);
			const sampled = await sampledPromise;

			expect(sampled?.sampleIndex).toBe(10);
			fx.producer.dispose();
		});

		test("sampleAt keeps the decoder across a sequential GOP boundary", async () => {
			const fx = await build({ isDualTrack: false });
			fx.backend.pendingChunks0.push(chunk(29), chunk(30));

			const frame29Promise = fx.producer.sampleAt(29 / 30);
			await waitFor(
				() =>
					FakeVideoDecoder.instances
						.at(-1)
						?.decodeCalls.some(({ chunk }) => chunk.sampleIndex === 29) ===
					true,
			);
			FakeVideoDecoder.instances.at(-1)?.emitOutput((29 * 1_000_000) / 30);
			expect((await frame29Promise)?.sampleIndex).toBe(29);
			const decoderCount = FakeVideoDecoder.instances.length;

			const frame30Promise = fx.producer.sampleAt(30 / 30);
			await tick();
			FakeVideoDecoder.instances.at(-1)?.emitOutput((30 * 1_000_000) / 30);
			expect((await frame30Promise)?.sampleIndex).toBe(30);
			expect(FakeVideoDecoder.instances).toHaveLength(decoderCount);

			fx.producer.dispose();
		});

		test("full seek closes a blocked decode iterator before awaiting the feed loop", async () => {
			const fx = await build({ isDualTrack: false });
			const events: string[] = [];
			const { promise: blockedNext, resolve: releaseNext } =
				Promise.withResolvers<IteratorResult<FakeEncodedVideoChunk>>();
			let streamCount = 0;
			const blockedIterator = {
				next: () => blockedNext,
				return: () => {
					events.push("iterator:return");
					releaseNext({ done: true, value: undefined });
					return Promise.resolve({ done: true, value: undefined });
				},
				throw: (error?: unknown) => Promise.reject(error),
				[Symbol.asyncIterator]() {
					return this;
				},
			};
			fx.backend.streamFrom = () => {
				streamCount++;
				return streamCount === 1
					? (blockedIterator as unknown as AsyncGenerator<
							FakeEncodedVideoChunk,
							void,
							unknown
						>)
					: ((async function* () {
							yield chunk(72);
						})() as never);
			};
			await fx.producer.init();
			fx.producer.pump();
			await Promise.resolve();

			const seek = fx.producer.seekTo(72);
			for (let i = 0; i < 10; i++) await Promise.resolve();

			expect(events).toEqual(["iterator:return"]);
			const decoder = FakeVideoDecoder.instances.at(-1);
			decoder?.emitOutput((72 * 1_000_000) / 30);
			await seek;
			fx.producer.dispose();
		});

		test("concurrent seekTo calls serialize instead of interleaving", async () => {
			// The producer has one seekResolve/seekAwaitIndex/feed state
			// machine. The preview sync path and the exact/DAG async path can
			// both call seekTo; interleaved execution overwrote each other's
			// resolver/target and stranded seeks (observed as 8s timeouts with
			// "seek produced nothing" storms during timeline scrub).
			const fx = await build({ isDualTrack: false });
			// Instrument seekToOnce (boundary cast: private method) to record
			// entry/exit. Interleaving would show "b-enter" before "a-exit".
			const events: string[] = [];
			const producer = fx.producer as unknown as {
				seekToOnce: (idx: number, depth?: number) => Promise<void>;
			};
			const original = producer.seekToOnce.bind(producer);
			producer.seekToOnce = async (idx: number, depth?: number) => {
				events.push(`enter:${idx}`);
				await original(idx, depth);
				events.push(`exit:${idx}`);
			};
			const seekA = fx.producer.seekTo(10);
			const seekB = fx.producer.seekTo(20);
			await Promise.all([seekA, seekB]);
			// Serialized: each enter is followed by its own exit before the
			// next enter — interleaving would show enter:20 between
			// enter:10/exit:10.
			expect(events).toEqual(["enter:10", "exit:10", "enter:20", "exit:20"]);
			fx.producer.dispose();
		});

		test("new decoder skips leading delta chunks until a key frame", async () => {
			const fx = await build({ isDualTrack: false });
			fx.backend.pendingChunks0.push(chunk(49, "delta"), chunk(50, "key"));

			fx.producer.pump();
			for (let i = 0; i < 10; i++) await tick();
			expect(
				fx.decoders[0].decodeCalls.map(({ chunk }) => chunk.sampleIndex),
			).toEqual([50]);
			fx.producer.dispose();
		});
		test("P0 seek after cancelPendingDecode still feeds and completes", async () => {
			// Regression (observed in dev): service-level discontinuous
			// seeks call cancelPendingDecode(), which leaves abort = true
			// with no owner. A following in-GOP forward seek takes the P0
			// fast path, whose fresh feed exited immediately on `!abort`,
			// stalling the producer until the 8s seek timeout (feedLoopActive
			// false, pending 0, fifo 0). The P0 path must take ownership of
			// the abort flag before starting its feed.
			FakeVideoDecoder.clearInstances();
			const backend = new MockPairedDemuxerBackend({
				frameCount: 300,
				isDualTrack: false,
			});
			// One live gated stream serves both init and the post-cancel P0
			// feed (P0 reuses the existing iterator; the default mock
			// generator ends when its chunk queue empties and would report
			// done immediately).
			const { promise: gate, resolve: release61 } =
				Promise.withResolvers<void>();
			backend.streamFrom = (() =>
				(async function* () {
					await gate;
					yield chunk(61, "key");
					yield chunk(62);
				})() as unknown as AsyncGenerator<
					FakeEncodedVideoChunk,
					void,
					unknown
				>) as typeof backend.streamFrom;
			const producer = new PairedProducer(
				asBackend(backend),
				dummyConfig,
				null,
				30,
				() => {},
			);
			await producer.init();
			const decoder = FakeVideoDecoder.instances.at(-1);
			if (!decoder) throw new Error("decoder not created");
			// Decode position 60; a forward seek to 61 stays in-GOP (gop 30).
			decoder.emitOutput((60 * 1_000_000) / 30);
			expect(producer.getSnapshot().lastDecodedIndex).toBe(60);
			producer.cancelPendingDecode();
			const seek = producer.seekTo(61);
			// The P0 feed must survive the lingering abort flag and pull
			// chunks once the stream releases — decode being called at all
			// is the regression invariant (a dead feed never decodes).
			release61();
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(
				decoder.decodeCalls.map(({ chunk }) => chunk.sampleIndex),
			).toContain(61);
			// Deliver the decoded frame so the seek settles.
			decoder.emitOutput((61 * 1_000_000) / 30);
			await seek;
			expect(producer.getSnapshot().lastDecodedIndex).toBeGreaterThanOrEqual(
				61,
			);
			producer.dispose();
		});
		test("explicit cancellation suppresses a feed AbortError", async () => {
			const fx = await build({ isDualTrack: false });
			const abortError = new DOMException(
				"Aborted due to close()",
				"AbortError",
			);
			const blockedIterator = {
				next: () => Promise.reject(abortError),
				return: () => Promise.resolve({ done: true, value: undefined }),
				throw: (error?: unknown) => Promise.reject(error),
				[Symbol.asyncIterator]() {
					return this;
				},
			};
			fx.backend.streamFrom = () =>
				blockedIterator as unknown as AsyncGenerator<
					FakeEncodedVideoChunk,
					void,
					unknown
				>;
			await fx.producer.init();
			const originalError = console.error;
			const errors: unknown[][] = [];
			console.error = (...args: unknown[]) => errors.push(args);
			try {
				fx.producer.pump();
				fx.producer.cancelPendingDecode();
				await tick();
			} finally {
				console.error = originalError;
				fx.producer.dispose();
			}
			expect(errors).toEqual([]);
		});

		test("frameCoversTime is true for the held pair's window and false outside", async () => {
			const fx = await build({ isDualTrack: false });
			fx.producer.setState("playing");
			fx.decoders[0].emitOutput(0);
			fx.producer.pullAtTime(0);
			// fps=30 → frame duration ≈33.3ms. `frameCoversTime` uses the
			// fps-derived duration when VideoFrame.duration is null (mock case).
			expect(fx.producer.frameCoversTime(0)).toBe(true);
			expect(fx.producer.frameCoversTime(0.02)).toBe(true);
			expect(fx.producer.frameCoversTime(0.05)).toBe(false);

			fx.producer.dispose();
		});

		test("snapshot reflects state / outputCursor / hasHeldFrame", async () => {
			const fx = await build({ isDualTrack: false });
			expect(fx.producer.getSnapshot().state).toBe("paused");
			expect(fx.producer.getSnapshot().hasHeldFrame).toBe(false);
			expect(fx.producer.getSnapshot().outputCursor).toBe(0);

			fx.producer.setState("playing");
			fx.decoders[0].emitOutput(0);
			fx.producer.pullAtTime(0);
			const snap = fx.producer.getSnapshot();
			expect(snap.state).toBe("playing");
			expect(snap.hasHeldFrame).toBe(true);
			expect(snap.outputCursor).toBe(1);

			fx.producer.dispose();
		});

		test("feed stops submitting decode at MAX_INFLIGHT_DECODES", async () => {
			// Regression (observed in dev on 2880×2880 dual-track): the
			// backpressure gate counted pending decodes as FIFO-equivalent
			// room, letting seek submit up to fifoCap decode() calls with
			// zero outputs — ~2 GB of GPU output surfaces on large frames
			// wedged the D3D11 session (no error, pending frozen). In-flight
			// decodes must obey their own small cap; outputs landing re-arm
			// the feed via kickFeed.
			FakeVideoDecoder.clearInstances();
			const backend = new MockPairedDemuxerBackend({
				frameCount: 300,
				isDualTrack: false,
				gopSize: 4,
			});
			for (let i = 0; i < 200; i++) {
				backend.pendingChunks0.push(chunk(i, i === 0 ? "key" : "delta"));
			}
			const producer = new PairedProducer(
				asBackend(backend),
				dummyConfig,
				null,
				30,
				() => {},
			);
			await producer.init();
			const decoder = FakeVideoDecoder.instances.at(-1);
			if (!decoder) throw new Error("decoder not created");

			// Unlimited FIFO room, zero outputs: pending must never exceed
			// the in-flight cap even though the FIFO gate alone would allow
			// up to fifoCap submissions.
			producer.pump();
			for (let i = 0; i < 50; i++) await Promise.resolve();
			expect(decoder.decodeCalls.length).toBeLessThanOrEqual(8);

			// Drain one output; the feed may then submit more, still bounded.
			const firstIndex = decoder.decodeCalls[0]?.chunk.sampleIndex ?? 0;
			decoder.emitOutput((firstIndex * 1_000_000) / 30);
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(decoder.decodeCalls.length).toBeLessThanOrEqual(9);
			producer.dispose();
		});

		test("inflight cap leaves one packet beyond the GOP for first output", async () => {
			FakeVideoDecoder.clearInstances();
			const backend = new MockPairedDemuxerBackend({
				frameCount: 300,
				isDualTrack: false,
				gopSize: 10,
			});
			for (let i = 0; i < 200; i++) {
				backend.pendingChunks0.push(chunk(i, i === 0 ? "key" : "delta"));
			}
			const producer = new PairedProducer(
				asBackend(backend),
				dummyConfig,
				null,
				30,
				() => {},
			);
			await producer.init();
			const decoder = FakeVideoDecoder.instances.at(-1);
			if (!decoder) throw new Error("decoder not created");

			producer.pump();
			for (let i = 0; i < 50; i++) await Promise.resolve();
			expect(decoder.decodeCalls.length).toBeLessThanOrEqual(11);
			producer.dispose();
		});

		test("starts a new decoder stream at the clip source time", async () => {
			FakeVideoDecoder.clearInstances();
			const backend = new MockPairedDemuxerBackend({
				frameCount: 300,
				isDualTrack: false,
			});
			const producer = new PairedProducer(
				asBackend(backend),
				dummyConfig,
				null,
				30,
				() => {},
			);
			const initAt = producer.init.bind(producer) as (
				fromSecs: number,
			) => Promise<void>;
			await initAt(4);
			producer.pump();
			for (let i = 0; i < 5; i++) await Promise.resolve();

			expect(backend.streamFromCalls).toEqual([{ fromSecs: 4, trackIndex: 0 }]);
			producer.dispose();
		});

		test("dual-track sequential sampleAt with asymmetric track lead triggers zero fullResetSeek across GOP boundary", async () => {
			FakeVideoDecoder.clearInstances();
			const backend = new MockPairedDemuxerBackend({
				frameCount: 60,
				isDualTrack: true,
				gopSize: 8,
			});
			for (let i = 0; i < 20; i++) {
				const kind: EncodedVideoChunkType = i % 8 === 0 ? "key" : "delta";
				backend.pendingChunks0.push(chunk(i, kind));
				backend.pendingChunks1.push(chunk(i, kind));
			}
			const producer = new PairedProducer(
				asBackend(backend),
				dummyConfig,
				dummyConfig,
				30,
				() => {},
			);
			await producer.init(0);
			expect(FakeVideoDecoder.instances).toHaveLength(2);
			const [dec0, dec1] = FakeVideoDecoder.instances;
			let emitted0 = -1;
			let emitted1 = -1;

			for (let i = 0; i < 20; i++) {
				const samplePromise = producer.sampleAt(i / 30);
				await waitFor(
					() =>
						dec0.decodeCalls.some(({ chunk: c }) => c.sampleIndex === i) &&
						dec1.decodeCalls.some(({ chunk: c }) => c.sampleIndex === i),
				);
				if (i < 10) {
					// Track 0 runs up to 2 decoded frames ahead into staging before track 1 pairs i.
					const leadTarget0 = Math.min(
						i + 2,
						dec0.decodeCalls.at(-1)?.chunk.sampleIndex ?? i,
					);
					while (emitted0 < leadTarget0) {
						emitted0++;
						dec0.emitOutput((emitted0 * 1_000_000) / 30);
					}
					while (emitted1 < i) {
						emitted1++;
						dec1.emitOutput((emitted1 * 1_000_000) / 30);
					}
				} else {
					// Flip asymmetry: track 1 runs ahead into staging across the GOP boundary at 16.
					const leadTarget1 = Math.min(
						i + 2,
						dec1.decodeCalls.at(-1)?.chunk.sampleIndex ?? i,
					);
					while (emitted1 < leadTarget1) {
						emitted1++;
						dec1.emitOutput((emitted1 * 1_000_000) / 30);
					}
					while (emitted0 < i) {
						emitted0++;
						dec0.emitOutput((emitted0 * 1_000_000) / 30);
					}
				}
				const sampled = await samplePromise;
				expect(sampled?.sampleIndex).toBe(i);
				expect(sampled?.frame0).toBeDefined();
				expect(sampled?.frame1).not.toBeNull();
			}

			expect(FakeVideoDecoder.instances).toHaveLength(2);
			expect(backend.streamFromCalls).toEqual([
				{ fromSecs: 0, trackIndex: 0 },
				{ fromSecs: 0, trackIndex: 1 },
			]);
			producer.dispose();
		});

		test("forward P0 seek closes lagging-track pre-target frames instead of leaving orphan staging slots", async () => {
			const fx = await build({ isDualTrack: true });
			const [dec0, dec1] = fx.decoders;
			for (let i = 0; i <= 6; i++) {
				const kind: EncodedVideoChunkType = i === 0 ? "key" : "delta";
				fx.backend.pendingChunks0.push(chunk(i, kind));
				fx.backend.pendingChunks1.push(chunk(i, kind));
			}

			// Pair frame 0, then let track 0 run ahead with frames 1..3 in staging.
			dec0.emitOutput(0);
			dec1.emitOutput(0);
			const ahead0 = [1, 2, 3].map((idx) =>
				dec0.emitOutput((idx * 1_000_000) / 30),
			);
			expect(fx.producer.getSnapshot().stagingSize).toBe(3);

			const seekPromise = fx.producer.seekTo(5);
			await tick();
			for (const frame of ahead0) expect(frame.closed).toBe(true);

			// Lagging track 1 now emits pre-target frames 1..4 before target 5.
			const lagging1 = [1, 2, 3, 4].map((idx) =>
				dec1.emitOutput((idx * 1_000_000) / 30),
			);
			const pre4Front = dec0.emitOutput((4 * 1_000_000) / 30);
			for (const frame of lagging1) expect(frame.closed).toBe(true);
			expect(pre4Front.closed).toBe(true);
			expect(fx.producer.getSnapshot().stagingSize).toBe(0);

			dec0.emitOutput((5 * 1_000_000) / 30);
			dec1.emitOutput((5 * 1_000_000) / 30);
			await seekPromise;

			expect(FakeVideoDecoder.instances).toHaveLength(2);
			expect(fx.producer.getSnapshot().stagingSize).toBe(0);
			expect(fx.producer.peek()?.sampleIndex).toBe(5);
			fx.producer.dispose();
		});

		test("sequential sampleAt refills beyond the initial batch on buffered hits while one-shot sampleAt stays bounded", async () => {
			FakeVideoDecoder.clearInstances();
			const backend = new MockPairedDemuxerBackend({
				frameCount: 100,
				isDualTrack: false,
				gopSize: 10,
			});
			for (let i = 0; i < 40; i++) {
				backend.pendingChunks0.push(chunk(i, i % 10 === 0 ? "key" : "delta"));
			}
			const producer = new PairedProducer(
				asBackend(backend),
				dummyConfig,
				null,
				30,
				() => {},
			);
			await producer.init(0);
			const decoder = FakeVideoDecoder.instances[0];
			if (!decoder) throw new Error("expected initial decoder");

			// One-shot sampleAt(0): reuses init(0) decoder and stops feeding once the
			// seek settles under SCRUB_DEPTH = 1 (well below fifoTarget = 30).
			const firstPromise = producer.sampleAt(0);
			await waitFor(() => decoder.decodeCalls.length >= 8);
			for (const call of [...decoder.decodeCalls]) {
				decoder.emitOutput((call.chunk.sampleIndex * 1_000_000) / 30);
			}
			expect((await firstPromise)?.sampleIndex).toBe(0);
			for (const call of decoder.decodeCalls.slice(8)) {
				decoder.emitOutput((call.chunk.sampleIndex * 1_000_000) / 30);
			}
			await tick();
			await tick();
			const oneShotSubmitted = decoder.decodeCalls.length;
			expect(oneShotSubmitted).toBeLessThanOrEqual(11);
			expect(oneShotSubmitted).toBeLessThan(producer.getSnapshot().fifoTarget);
			expect(FakeVideoDecoder.instances).toHaveLength(1);

			// Sequential sampleAt(1): hits the FIFO buffer AND arms continuous pump(fifoTarget).
			const second = await producer.sampleAt(1 / 30);
			expect(second?.sampleIndex).toBe(1);
			await waitFor(() => decoder.decodeCalls.length > oneShotSubmitted);
			expect(decoder.decodeCalls.length).toBeGreaterThan(oneShotSubmitted);
			producer.dispose();
		});

		test("scrubSeek on an already-warm held frame keeps the decoder and look-ahead FIFO intact", async () => {
			const fx = await build({ isDualTrack: false });
			const decoder = fx.decoders[0];
			for (let i = 0; i <= 4; i++) {
				decoder.emitOutput((i * 1_000_000) / 30);
			}
			expect(fx.producer.advanceTo(1 / 30)).toBe(true);
			expect(fx.producer.buffered).toBe(3);

			const sought = await fx.producer.scrubSeek(1 / 30, 1);
			expect(sought?.sampleIndex).toBe(1);
			expect(FakeVideoDecoder.instances).toHaveLength(1);
			expect(fx.producer.buffered).toBe(3);
			expect(fx.producer.headIndex).toBe(2);
			fx.producer.dispose();
		});

		test("positive first-PTS sample 0 covers [0, ts+dur) without re-anchor or skipping frame 0", async () => {
			FakeVideoDecoder.clearInstances();
			const offsetUs = 33_333;
			const backend = new MockPairedDemuxerBackend({
				frameCount: 10,
				isDualTrack: false,
				gopSize: 10,
				firstPtsUs: offsetUs,
			});
			for (let i = 0; i < 6; i++) {
				backend.pendingChunks0.push(chunk(i, i === 0 ? "key" : "delta"));
			}
			const producer = new PairedProducer(
				asBackend(backend),
				dummyConfig,
				null,
				30,
				() => {},
			);
			await producer.init(0);
			const decoder = FakeVideoDecoder.instances[0];
			if (!decoder) throw new Error("expected decoder");
			for (let i = 0; i < 4; i++) {
				decoder.emitOutput(offsetUs + Math.round((i * 1_000_000) / 30));
			}
			const first = producer.pullAtTime(0);
			expect(first?.sampleIndex).toBe(0);
			expect(producer.frameCoversTime(0)).toBe(true);
			expect(producer.frameCoversTime(0.016)).toBe(true);
			expect(producer.needsReanchor(0)).toBe(false);
			expect(producer.needsReanchor(0.016)).toBe(false);
			// Pulling at t=0.016 must keep holding sample 0 rather than dequeuing sample 1.
			const stillFirst = producer.pullAtTime(0.016);
			expect(stillFirst?.sampleIndex).toBe(0);
			expect(producer.headIndex).toBe(1);
			producer.dispose();
		});

		test("sub-tolerance backward clock jitter holds current frame instead of dequeuing N+1", async () => {
			const fx = await build({ isDualTrack: false });
			const decoder = fx.decoders[0];
			for (let i = 0; i <= 5; i++) {
				decoder.emitOutput(Math.round((i * 1_000_000) / 30));
			}
			expect(fx.producer.advanceTo(2 / 30)).toBe(true);
			expect(fx.producer.peekCurrent()?.sampleIndex).toBe(2);
			expect(fx.producer.headIndex).toBe(3);

			// 2ms backward jitter (within BACKWARD_JUMP_TOLERANCE_US = 5ms) must keep
			// sample 2 held rather than prematurely dequeuing sample 3.
			const jittered = fx.producer.pullAtTime(2 / 30 - 0.002);
			expect(jittered?.sampleIndex).toBe(2);
			expect(fx.producer.peekCurrent()?.sampleIndex).toBe(2);
			expect(fx.producer.headIndex).toBe(3);
			fx.producer.dispose();
		});
	});
});
