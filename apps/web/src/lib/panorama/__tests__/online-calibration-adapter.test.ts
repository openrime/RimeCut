import { beforeEach, describe, expect, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";
import type {
	CalibrationFramePair,
	CalibrationSamplePlan,
	OnlineCalibrationRequest,
	OnlineCalibrationResult,
	SampledCalibrationSolver,
} from "@rimecut/panorama-contract";
import {
	buildCalibrationSourceIndex,
	type CalibrationDecodeBackends,
	type CalibrationDecodeInput,
	type CalibrationPacketSink,
	type CalibrationSampleSink,
	type CalibrationVideoSample,
	createSampledCalibrationAdapter,
	mediaTicksFromMicroseconds,
	validateCalibrationSamplePlan,
} from "../online-calibration-adapter";

interface FakeTrack {
	readonly ptsUs: readonly number[];
	readonly decodedPtsOffsetUs?: number;
	canDecode(): Promise<boolean>;
}

const fake = {
	tracks: [] as FakeTrack[],
	inputDisposals: 0,
	iteratorReturns: 0,
	sampleCloses: 0,
	frameCloses: 0,
};

class FakeInput implements CalibrationDecodeInput<FakeTrack> {
	constructor(readonly options: { source: unknown; formats: unknown }) {
		void options;
	}
	async getVideoTracks(): Promise<FakeTrack[]> {
		return fake.tracks;
	}
	dispose(): void {
		fake.inputDisposals += 1;
	}
}

class FakeEncodedPacketSink implements CalibrationPacketSink {
	constructor(private readonly track: FakeTrack) {}
	async *packets() {
		for (const ptsUs of this.track.ptsUs) {
			yield {
				microsecondTimestamp: Math.trunc(ptsUs),
				timestamp: ptsUs / 1_000_000,
			};
		}
	}
}

class FakeVideoSampleSink implements CalibrationSampleSink {
	constructor(private readonly track: FakeTrack) {}
	async *samples(
		startTimestamp = 0,
		endTimestamp = Number.POSITIVE_INFINITY,
	): AsyncGenerator<CalibrationVideoSample, void, unknown> {
		try {
			for (const ptsUs of [...this.track.ptsUs].sort((a, b) => a - b)) {
				if (
					ptsUs / 1_000_000 < startTimestamp ||
					ptsUs / 1_000_000 >= endTimestamp
				)
					continue;
				const microsecondTimestamp =
					Math.trunc(ptsUs) + (this.track.decodedPtsOffsetUs ?? 0);
				yield {
					microsecondTimestamp,
					toVideoFrame: (): VideoFrame => {
						// Bun has no WebCodecs; the adapter only closes the borrowed frame.
						const frame = {
							close: () => {
								fake.frameCloses += 1;
							},
						};
						return frame as unknown as VideoFrame;
					},
					draw: () => {},
					close: () => {
						fake.sampleCloses += 1;
					},
				};
			}
		} finally {
			fake.iteratorReturns += 1;
		}
	}
}

const decodeBackends: CalibrationDecodeBackends<FakeTrack> = {
	createInput: (options) => new FakeInput(options),
	createPacketSink: (track) => new FakeEncodedPacketSink(track),
	createSampleSink: (track) => new FakeVideoSampleSink(track),
};

const source: MediaSource = {
	kind: "file",
	file: new File(["source"], "dual.mp4"),
};

const request: OnlineCalibrationRequest = {
	version: 1,
	traceId: "trace",
	projectId: "project",
	mediaId: "media",
	elementId: "element",
	timelineTime: 0,
	sourceTime: 0,
	original: {
		projectionModel: "mei",
		primary: {
			fx: 1,
			fy: 1,
			cx: 0,
			cy: 0,
			xi: 0,
			radialDistortion: [],
			tangentialDistortion: [],
			calibWidth: 1,
			calibHeight: 1,
		},
		secondary: {
			fx: 1,
			fy: 1,
			cx: 0,
			cy: 0,
			xi: 0,
			radialDistortion: [],
			tangentialDistortion: [],
			calibWidth: 1,
			calibHeight: 1,
		},
		secondaryToPrimaryQ: [1, 0, 0, 0],
	},
	current: {
		projectionModel: "mei",
		primary: {
			fx: 1,
			fy: 1,
			cx: 0,
			cy: 0,
			xi: 0,
			radialDistortion: [],
			tangentialDistortion: [],
			calibWidth: 1,
			calibHeight: 1,
		},
		secondary: {
			fx: 1,
			fy: 1,
			cx: 0,
			cy: 0,
			xi: 0,
			radialDistortion: [],
			tangentialDistortion: [],
			calibWidth: 1,
			calibHeight: 1,
		},
		secondaryToPrimaryQ: [1, 0, 0, 0],
	},
};

const result: OnlineCalibrationResult = {
	version: 1,
	algorithmId: "test/v1",
	calibration: request.original,
};

const plan: CalibrationSamplePlan = {
	sourceTimes: [120_000, 240_000],
	frames: [
		{ sourceIndex: 1, rearSourceTime: 120_000 },
		{ sourceIndex: 2, rearSourceTime: 240_000 },
	],
};

function solver(
	consume: (pair: CalibrationFramePair, signal: AbortSignal) => Promise<void>,
	samplePlan: CalibrationSamplePlan = plan,
): SampledCalibrationSolver & {
	disposed: boolean;
	pairs: CalibrationFramePair[];
} {
	const state = {
		disposed: false,
		pairs: [] as CalibrationFramePair[],
		plan: () => samplePlan,
		consume: async (pair: CalibrationFramePair, signal: AbortSignal) => {
			state.pairs.push(pair);
			await consume(pair, signal);
		},
		finish: async () => result,
		dispose: () => {
			state.disposed = true;
		},
	};
	return state;
}

function tracks(
	front: readonly number[],
	rear: readonly number[],
	decodedPtsOffsetUs: readonly [number, number] = [0, 0],
): void {
	fake.tracks = [
		{
			ptsUs: front,
			decodedPtsOffsetUs: decodedPtsOffsetUs[0],
			canDecode: async () => true,
		},
		{
			ptsUs: rear,
			decodedPtsOffsetUs: decodedPtsOffsetUs[1],
			canDecode: async () => true,
		},
	];
}

beforeEach(() => {
	fake.tracks = [];
	fake.inputDisposals = 0;
	fake.iteratorReturns = 0;
	fake.sampleCloses = 0;
	fake.frameCloses = 0;
});

describe("calibration source PTS mapping", () => {
	test("maps microseconds to media ticks without using decode order", () => {
		expect(mediaTicksFromMicroseconds(0)).toBe(0);
		expect(mediaTicksFromMicroseconds(1_000_000)).toBe(120_000);
		expect(mediaTicksFromMicroseconds(33_333)).toBe(4_000);
		expect(mediaTicksFromMicroseconds(-1_000_000)).toBe(-120_000);
		expect(() => mediaTicksFromMicroseconds(Number.NaN)).toThrow();
		const index = buildCalibrationSourceIndex(
			[2_000_000, 0, 1_000_000],
			[1_000_000, 0, 2_000_000],
		);
		expect(index).toEqual({
			front: [0, 120_000, 240_000],
			rear: [0, 120_000, 240_000],
		});
		expect(() => buildCalibrationSourceIndex([0, 0], [0])).toThrow();
		expect(() => buildCalibrationSourceIndex([], [0])).toThrow();
	});

	test("rejects plans whose frame indices or rear PTS are outside the index", () => {
		const index = buildCalibrationSourceIndex(
			[0, 1_000_000, 2_000_000],
			[0, 1_000_000, 2_000_000],
		);
		expect(() => validateCalibrationSamplePlan(plan, index)).not.toThrow();
		expect(() =>
			validateCalibrationSamplePlan(
				{
					sourceTimes: [120_000],
					frames: [{ sourceIndex: 2, rearSourceTime: 120_000 }],
				},
				index,
			),
		).toThrow("[source-index]");
		expect(() =>
			validateCalibrationSamplePlan(
				{
					sourceTimes: [120_000],
					frames: [{ sourceIndex: 1, rearSourceTime: 240_000 }],
				},
				index,
			),
		).toThrow("same presentation index");
		expect(() =>
			validateCalibrationSamplePlan(
				{
					sourceTimes: [120_000],
					frames: [{ sourceIndex: 1, rearSourceTime: 360_000 }],
				},
				index,
			),
		).toThrow("[source-index]");
		expect(() =>
			validateCalibrationSamplePlan(
				{ sourceTimes: [120_000], size: { width: 0, height: 10 } },
				index,
			),
		).toThrow("Invalid calibration sampling plan");
	});
});

describe("sampled calibration adapter lifecycle", () => {
	test("uses presentation indices when packet metadata arrives in B-frame decode order", async () => {
		tracks([2_000_000, 0, 1_000_000], [1_000_000, 2_000_000, 0]);
		const state = solver(async () => {});
		await createSampledCalibrationAdapter(
			source,
			() => state,
			decodeBackends,
		).run(request, {
			signal: new AbortController().signal,
			onProgress: () => {},
		});
		expect(
			state.pairs.map((pair) => [
				pair.sourceIndex,
				pair.frontPts,
				pair.rearPts,
			]),
		).toEqual([
			[1, 120_000, 120_000],
			[2, 240_000, 240_000],
		]);
	});

	test("keeps the same presentation index when tick rounding crosses a frame boundary", async () => {
		// Real 300 kHz container timestamps: rounding the front target to
		// 120 kHz requests 3.33us before it, which used to return its predecessor.
		const front = [150290101, 150300101, 150310101].map(
			(pts) => (pts * 1_000_000) / 300_000,
		);
		const rear = front.map((pts) => pts + (163 * 1_000_000) / 300_000);
		tracks(front, rear);
		const index = buildCalibrationSourceIndex(
			front.map(Math.trunc),
			rear.map(Math.trunc),
		);
		const state = solver(async () => {}, {
			sourceTimes: [index.front[1]],
			frames: [{ sourceIndex: 1, rearSourceTime: index.rear[1] }],
		});
		await createSampledCalibrationAdapter(
			source,
			() => state,
			decodeBackends,
		).run(request, {
			signal: new AbortController().signal,
			onProgress: () => {},
		});
		expect(
			state.pairs.map((pair) => [
				pair.sourceIndex,
				pair.frontPts,
				pair.rearPts,
			]),
		).toEqual([[1, index.front[1], index.rear[1]]]);
	});

	test("consumes matching PTS pairs and disposes every decoder/sample", async () => {
		tracks([0, 1_000_000, 2_000_000], [0, 1_000_000, 2_000_000]);
		const state = solver(async () => {});
		const adapter = createSampledCalibrationAdapter(
			source,
			() => state,
			decodeBackends,
		);
		const produced = await adapter.run(request, {
			signal: new AbortController().signal,
			onProgress: () => {},
		});
		expect(produced).toBe(result);
		expect(state.pairs.map((pair) => [pair.frontPts, pair.rearPts])).toEqual([
			[120_000, 120_000],
			[240_000, 240_000],
		]);
		expect(state.disposed).toBe(true);
		expect(fake.inputDisposals).toBe(2);
		expect(fake.iteratorReturns).toBe(2);
		// Two pairs × (front sample + rear sample) and their borrowed frames.
		expect(fake.sampleCloses).toBe(4);
		expect(fake.frameCloses).toBe(4);
	});

	test("forwards decoded PTS when they differ slightly from planned timestamps", async () => {
		tracks([0, 1_000_000, 2_000_000], [0, 1_000_000, 2_000_000], [8, 8]);
		const state = solver(async () => {});
		const adapter = createSampledCalibrationAdapter(
			source,
			() => state,
			decodeBackends,
		);

		await adapter.run(request, {
			signal: new AbortController().signal,
			onProgress: () => {},
		});

		expect(state.pairs.map((pair) => [pair.frontPts, pair.rearPts])).toEqual([
			[120_001, 120_001],
			[240_001, 240_001],
		]);
	});

	test("a consume failure closes the current pair, the prefetched pair and the solver", async () => {
		tracks([0, 1_000_000, 2_000_000], [0, 1_000_000, 2_000_000]);
		const state = solver(async () => {
			throw new Error("consume failed");
		});
		const adapter = createSampledCalibrationAdapter(
			source,
			() => state,
			decodeBackends,
		);
		await expect(
			adapter.run(request, {
				signal: new AbortController().signal,
				onProgress: () => {},
			}),
		).rejects.toThrow("consume failed");
		expect(state.disposed).toBe(true);
		expect(fake.inputDisposals).toBe(2);
		expect(fake.iteratorReturns).toBe(2);
		// Current pair frames plus the already-prefetched next pair's samples.
		expect(fake.sampleCloses).toBe(4);
		expect(fake.frameCloses).toBe(2);
	});

	test("abort disposes inputs, the prefetched samples and the solver", async () => {
		tracks([0, 1_000_000, 2_000_000], [0, 1_000_000, 2_000_000]);
		const started = Promise.withResolvers<void>();
		const abort = new AbortController();
		const state = solver(async (_pair, signal) => {
			started.resolve();
			await new Promise<void>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				});
			});
		});
		const adapter = createSampledCalibrationAdapter(
			source,
			() => state,
			decodeBackends,
		);
		const run = adapter.run(request, {
			signal: abort.signal,
			onProgress: () => {},
		});
		await started.promise;
		abort.abort();
		await expect(run).rejects.toThrow("aborted");
		expect(state.disposed).toBe(true);
		expect(fake.inputDisposals).toBe(2);
		expect(fake.iteratorReturns).toBe(2);
		// Current pair plus the prefetched next pair are closed.
		expect(fake.sampleCloses).toBe(4);
		expect(fake.frameCloses).toBe(2);
	});
});
