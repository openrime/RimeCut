import {
	ALL_FORMATS,
	EncodedPacketSink,
	Input,
	VideoSampleSink,
} from "mediabunny";
import type { InputOptions, InputVideoTrack } from "mediabunny";
import type { MediaSource } from "@rimecut/api";
import type {
	CalibrationSamplePlan,
	CalibrationSourceIndex,
	OnlineCalibrationAdapter,
	SampledCalibrationSolver,
} from "@rimecut/panorama-contract";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import {
	type PresentationFrameMeta,
	samplesAtPresentationIndices,
} from "@/services/video-cache/presentation-index";
import { isOnlineCalibrationDebugEnabled } from "./online-calibration-debug";

const TICKS_PER_SECOND = 120_000;

/** Convert a decoded sample timestamp to media ticks (120 kHz). */
export function mediaTicksFromMicroseconds(microseconds: number): number {
	if (!Number.isFinite(microseconds))
		throw new Error(
			`[source-index] Invalid presentation timestamp: ${String(microseconds)}`,
		);
	return Math.round((microseconds * TICKS_PER_SECOND) / 1_000_000);
}

/**
 * Build a presentation-ordered source index in media ticks. Decode order is
 * never used as an index: B-frames arrive out of order, so the packet stream
 * is sorted and duplicate PTS are rejected instead of silently collapsed.
 */
export function buildCalibrationSourceIndex(
	frontPtsUs: readonly number[],
	rearPtsUs: readonly number[],
): CalibrationSourceIndex {
	const toTicks = (values: readonly number[]) => {
		const ticks = values.map(mediaTicksFromMicroseconds).sort((a, b) => a - b);
		for (let index = 1; index < ticks.length; index++) {
			if (ticks[index] === ticks[index - 1])
				throw new Error(
					"[source-index] Duplicate presentation timestamps are ambiguous",
				);
		}
		if (ticks.length === 0)
			throw new Error("[source-index] Empty presentation timestamp index");
		return ticks;
	};
	return { front: toTicks(frontPtsUs), rear: toTicks(rearPtsUs) };
}

/** Validate a solver plan against the exact source index it was built from. */
export function validateCalibrationSamplePlan(
	plan: CalibrationSamplePlan,
	index: CalibrationSourceIndex,
): void {
	if (
		plan.sourceTimes.length === 0 ||
		plan.sourceTimes.some(
			(sourceTime) => !Number.isFinite(sourceTime) || sourceTime < 0,
		)
	)
		throw new Error("Invalid calibration sampling plan");
	if (plan.frames && plan.frames.length !== plan.sourceTimes.length)
		throw new Error("Invalid calibration sampling plan");
	if (
		plan.size &&
		(!Number.isInteger(plan.size.width) ||
			plan.size.width <= 0 ||
			!Number.isInteger(plan.size.height) ||
			plan.size.height <= 0)
	)
		throw new Error("Invalid calibration sampling plan");
	if (!plan.frames) return;
	for (let frameIndex = 0; frameIndex < plan.frames.length; frameIndex++) {
		const frame = plan.frames[frameIndex];
		if (
			!Number.isInteger(frame.sourceIndex) ||
			frame.sourceIndex < 0 ||
			frame.sourceIndex >= index.front.length ||
			frame.sourceIndex >= index.rear.length ||
			index.front[frame.sourceIndex] !== plan.sourceTimes[frameIndex] ||
			index.rear[frame.sourceIndex] !== frame.rearSourceTime
		)
			throw new Error(
				"[source-index] Sampling plan must pair the same presentation index",
			);
	}
}

/** Minimal decoded-sample surface; satisfied by mediabunny's `VideoSample`. */
export interface CalibrationVideoSample {
	readonly microsecondTimestamp: number;
	toVideoFrame(): VideoFrame;
	draw(
		context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
		dx: number,
		dy: number,
		dWidth?: number,
		dHeight?: number,
	): void;
	close(): void;
}

/** Minimal track surface; satisfied by mediabunny's `InputVideoTrack`. */
export interface CalibrationVideoTrack {
	canDecode(): Promise<boolean>;
}

/** Minimal packet surface; satisfied by mediabunny's `EncodedPacket`. */
export interface CalibrationVideoPacket {
	readonly microsecondTimestamp: number;
	readonly timestamp: number;
}

/** Minimal packet-stream surface; satisfied by mediabunny's `EncodedPacketSink`. */
export interface CalibrationPacketSink {
	packets(
		startPacket?: undefined,
		endPacket?: undefined,
		options?: { metadataOnly?: boolean },
	): AsyncGenerator<CalibrationVideoPacket, void, unknown>;
}

/** Minimal sample-stream surface; satisfied by mediabunny's `VideoSampleSink`. */
export interface CalibrationSampleSink {
	samples(
		startTimestamp?: number,
		endTimestamp?: number,
	): AsyncGenerator<CalibrationVideoSample, void, unknown>;
}

/** Minimal isolated decode input; satisfied by mediabunny's `Input`. */
export interface CalibrationDecodeInput<TTrack extends CalibrationVideoTrack> {
	getVideoTracks(): Promise<TTrack[]>;
	dispose(): void;
}

/**
 * Decoder construction seam. Production always uses the real mediabunny classes;
 * tests inject fakes so no module-registry mock can leak into sibling suites.
 */
export interface CalibrationDecodeBackends<
	TTrack extends CalibrationVideoTrack,
> {
	createInput(options: InputOptions): CalibrationDecodeInput<TTrack>;
	createPacketSink(track: TTrack): CalibrationPacketSink;
	createSampleSink(track: TTrack): CalibrationSampleSink;
}

/** Production decode backends backed by the real mediabunny implementation. */
export const mediabunnyDecodeBackends: CalibrationDecodeBackends<InputVideoTrack> =
	{
		createInput: (options) => new Input(options),
		createPacketSink: (track) => new EncodedPacketSink(track),
		createSampleSink: (track) => new VideoSampleSink(track),
	};

function asFrame(
	sample: CalibrationVideoSample,
	size: CalibrationSamplePlan["size"],
): VideoFrame {
	if (!size) return sample.toVideoFrame();
	const canvas = new OffscreenCanvas(size.width, size.height);
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Calibration sample canvas unavailable");
	sample.draw(context, 0, 0, size.width, size.height);
	return new VideoFrame(canvas, { timestamp: sample.microsecondTimestamp });
}

/** Isolated decode inputs do not seek or reuse the editor's playback decoders. */
export function createSampledCalibrationAdapter(
	source: MediaSource,
	createSolver: () => SampledCalibrationSolver,
	decodeBackends: CalibrationDecodeBackends<CalibrationVideoTrack> = mediabunnyDecodeBackends,
): OnlineCalibrationAdapter {
	return {
		async run(request, { signal, onProgress }) {
			const started = performance.now();
			let setupMs: number | undefined;
			let indexMs: number | undefined;
			let planMs: number | undefined;
			let finishMs: number | undefined;
			let completed = false;
			const decodeMs: number[] = [];
			const consumeMs: number[] = [];
			const inputs: CalibrationDecodeInput<CalibrationVideoTrack>[] = [];
			const sampleIterators: AsyncGenerator<
				CalibrationVideoSample,
				void,
				unknown
			>[] = [];
			let pendingSamples:
				| Promise<{
						samples: PromiseSettledResult<CalibrationVideoSample>[];
						elapsedMs: number;
				  }>
				| undefined;
			const solver = createSolver();
			const disposeInputs = () => {
				for (const input of inputs.splice(0)) input.dispose();
			};
			signal.addEventListener("abort", disposeInputs, { once: true });
			try {
				const setupStarted = performance.now();
				signal.throwIfAborted();
				for (let lens = 0; lens < 2; lens++)
					inputs.push(
						decodeBackends.createInput({
							source: mediaInputSourceAdapter.create(source),
							formats: ALL_FORMATS,
						}),
					);
				const tracks = await Promise.all(
					inputs.map((input) => input.getVideoTracks()),
				);
				signal.throwIfAborted();
				if (tracks.some((list) => list.length < 2))
					throw new Error("Dual video tracks required");
				const frontTrack = tracks[0][0];
				const rearTrack = tracks[1][1];
				if (!(await frontTrack.canDecode()) || !(await rearTrack.canDecode())) {
					throw new Error("Dual video tracks cannot be decoded");
				}
				const sinks = [
					decodeBackends.createSampleSink(frontTrack),
					decodeBackends.createSampleSink(rearTrack),
				];
				setupMs = performance.now() - setupStarted;
				const indexStarted = performance.now();
				const indexes = await Promise.all(
					[frontTrack, rearTrack].map(async (track) => {
						const metas: PresentationFrameMeta[] = [];
						for await (const packet of decodeBackends
							.createPacketSink(track)
							.packets(undefined, undefined, { metadataOnly: true })) {
							signal.throwIfAborted();
							if (!Number.isFinite(packet.timestamp))
								throw new Error("[source-index] Invalid packet PTS");
							metas.push({
								timestamp: packet.timestamp,
								tsUs: packet.microsecondTimestamp,
							});
						}
						return metas.sort((a, b) => a.tsUs - b.tsUs);
					}),
				);
				const index = buildCalibrationSourceIndex(
					indexes[0].map((meta) => meta.tsUs),
					indexes[1].map((meta) => meta.tsUs),
				);
				indexMs = performance.now() - indexStarted;
				signal.throwIfAborted();
				const planStarted = performance.now();
				const plan = solver.plan(request, index);
				validateCalibrationSamplePlan(plan, index);
				const sourceIndices = plan.sourceTimes.map(
					(time, i) =>
						plan.frames?.[i].sourceIndex ?? index.front.indexOf(time),
				);
				planMs = performance.now() - planStarted;
				for (const [lens, sink] of sinks.entries()) {
					// Like preview, decode continuously and identify the returned
					// frames by presentation index. Media ticks are solver metadata,
					// never timestamps for requesting decoded frames.
					sampleIterators.push(
						samplesAtPresentationIndices(
							sink,
							indexes[lens],
							sourceIndices,
							signal,
						),
					);
				}
				const startSamples = () => {
					const started = performance.now();
					return Promise.allSettled(
						sampleIterators.map(async (iterator) => {
							const result = await iterator.next();
							if (result.done)
								throw new Error(
									"Missing dual-lens sample at requested source time",
								);
							return result.value;
						}),
					).then((samples) => ({
						samples,
						elapsedMs: performance.now() - started,
					}));
				};
				for (let i = 0; i < plan.sourceTimes.length; i++) {
					signal.throwIfAborted();
					const requestedSourceTime = plan.sourceTimes[i];
					// One decoded pair is prefetched while the current pair is consumed.
					const decoded = await (pendingSamples ?? startSamples());
					pendingSamples = undefined;
					const { samples } = decoded;
					let front: VideoFrame | undefined;
					let rear: VideoFrame | undefined;
					try {
						signal.throwIfAborted();
						const a = samples[0];
						const b = samples[1];
						if (a.status === "rejected") throw a.reason;
						if (b.status === "rejected") throw b.reason;
						front = asFrame(a.value, plan.size);
						rear = asFrame(b.value, plan.size);
						const frontPts = mediaTicksFromMicroseconds(
							a.value.microsecondTimestamp,
						);
						const rearPts = mediaTicksFromMicroseconds(
							b.value.microsecondTimestamp,
						);
						// Preserve decoded PTS; the provider validates paired synchronization.
						decodeMs.push(decoded.elapsedMs);
						if (i + 1 < plan.sourceTimes.length)
							pendingSamples = startSamples();
						const consumeStarted = performance.now();
						await solver.consume(
							{
								requestedSourceTime,
								sourceIndex: sourceIndices[i],
								frontPts,
								rearPts,
								front,
								rear,
							},
							signal,
						);
						consumeMs.push(performance.now() - consumeStarted);
						signal.throwIfAborted();
						onProgress((i + 1) / plan.sourceTimes.length);
					} finally {
						front?.close();
						rear?.close();
						for (const sample of samples)
							if (sample.status === "fulfilled") sample.value.close();
					}
				}
				signal.throwIfAborted();
				const finishStarted = performance.now();
				const result = await solver.finish(request, signal);
				finishMs = performance.now() - finishStarted;
				completed = true;
				return result;
			} finally {
				if (!signal.aborted && isOnlineCalibrationDebugEnabled())
					console.info("[online-calibration] adapter-timing", {
						traceId: request.traceId,
						mediaId: request.mediaId,
						completed,
						pairs: consumeMs.length,
						decodingMode: "presentation-index-stream-v1",
						setupMs,
						indexMs,
						planMs,
						decodeMs,
						consumeMs,
						finishMs,
						totalMs: performance.now() - started,
					});
				signal.removeEventListener("abort", disposeInputs);
				try {
					await Promise.allSettled(
						sampleIterators.map((iterator) => iterator.return()),
					);
					disposeInputs();
					if (pendingSamples) {
						const { samples } = await pendingSamples;
						for (const sample of samples)
							if (sample.status === "fulfilled") sample.value.close();
					}
				} finally {
					await solver.dispose();
				}
			}
		},
	};
}
