import { PitchShifter, SimpleFilter, SoundTouch } from "soundtouchjs";
import { clampRetimeRate, shouldMaintainPitch } from "@/lib/retime/rate";
import type { CurveRetimeConfig, RetimeConfig } from "@/lib/timeline";
import {
	getClipTimeAtSourceTime,
	getSourceTimeAtClipTime,
	getSourceTimesAtClipTimes,
} from "./resolve";
import { TICKS_PER_SECOND } from "@/lib/wasm";

const RATE_EPSILON = 1e-6;

function sampleLinear({
	channelData,
	position,
}: {
	channelData: Float32Array;
	position: number;
}): number {
	if (position <= 0) {
		return channelData[0] ?? 0;
	}
	const lower = Math.floor(position);
	const upper = Math.min(channelData.length - 1, lower + 1);
	if (lower >= channelData.length) {
		return 0;
	}
	const fraction = position - lower;
	return channelData[lower] * (1 - fraction) + channelData[upper] * fraction;
}

function buildResampledBuffer({
	audioContext,
	sourceBuffer,
	trimStart,
	clipDuration,
	targetSampleRate,
	retime,
	clipStart,
	sourceBufferStart,
}: {
	audioContext: Pick<BaseAudioContext, "sampleRate" | "createBuffer">;
	sourceBuffer: AudioBuffer;
	trimStart: number;
	clipDuration: number;
	targetSampleRate: number;
	retime?: RetimeConfig;
	clipStart: number;
	sourceBufferStart: number;
}): AudioBuffer {
	const outputLength = Math.max(1, Math.ceil(clipDuration * targetSampleRate));
	const numChannels = Math.max(1, Math.min(2, sourceBuffer.numberOfChannels));
	const outputBuffer = audioContext.createBuffer(
		numChannels,
		outputLength,
		targetSampleRate,
	);
	const blockSize = 4096;
	const clipTimes = new Float64Array(blockSize);
	for (let start = 0; start < outputLength; start += blockSize) {
		const count = Math.min(blockSize, outputLength - start);
		for (let i = 0; i < count; i++)
			clipTimes[i] = clipStart + (start + i) / targetSampleRate;
		const sourceOffsets = getSourceTimesAtClipTimes({
			clipTimes: clipTimes.subarray(0, count),
			retime,
			sourceStart: trimStart,
			timeScale: TICKS_PER_SECOND,
		});
		for (let channel = 0; channel < numChannels; channel++) {
			const sourceData = sourceBuffer.getChannelData(channel);
			const outputData = outputBuffer.getChannelData(channel);
			for (let i = 0; i < count; i++) {
				outputData[start + i] = sampleLinear({
					channelData: sourceData,
					position:
						(trimStart + sourceOffsets[i] - sourceBufferStart) *
						sourceBuffer.sampleRate,
				});
			}
		}
	}
	return outputBuffer;
}

function buildCurvePitchPreservedBuffer({
	audioContext,
	sourceBuffer,
	trimStart,
	clipDuration,
	clipStart,
	sourceBufferStart,
	retime,
}: {
	audioContext: Pick<BaseAudioContext, "sampleRate" | "createBuffer">;
	sourceBuffer: AudioBuffer;
	trimStart: number;
	clipDuration: number;
	clipStart: number;
	sourceBufferStart: number;
	retime: CurveRetimeConfig;
}): AudioBuffer {
	const sampleRate = audioContext.sampleRate;
	const length = Math.max(1, Math.ceil(clipDuration * sampleRate));
	const channels = Math.min(2, sourceBuffer.numberOfChannels);
	const output = audioContext.createBuffer(channels, length, sampleRate);
	const weights = new Float32Array(length);
	const overlap = Math.round(0.02 * sampleRate);
	const warmup = Math.round(0.2 * sampleRate);
	const boundaries = [0, length];
	for (const point of retime.points) {
		const time = getClipTimeAtSourceTime({
			sourceTime: point.sourceTime / TICKS_PER_SECOND - trimStart,
			sourceStart: trimStart,
			retime,
			timeScale: TICKS_PER_SECOND,
		});
		const sample = Math.round((time - clipStart) * sampleRate);
		if (sample > 0 && sample < length) boundaries.push(sample);
	}
	boundaries.sort((a, b) => a - b);
	const left = sourceBuffer.getChannelData(0);
	const right = sourceBuffer.getChannelData(Math.min(1, channels - 1));
	const interleaved = new Float32Array(4096 * 2);
	for (let boundary = 0; boundary + 1 < boundaries.length; boundary++) {
		for (let start = boundaries[boundary]; start < boundaries[boundary + 1]; ) {
			let end = Math.min(
				boundaries[boundary + 1],
				start + Math.round(0.25 * sampleRate),
			);
			const sourceA =
				trimStart +
				getSourceTimeAtClipTime({
					clipTime: clipStart + start / sampleRate,
					retime,
					sourceStart: trimStart,
					timeScale: TICKS_PER_SECOND,
				});
			let sourceB =
				trimStart +
				getSourceTimeAtClipTime({
					clipTime: clipStart + end / sampleRate,
					retime,
					sourceStart: trimStart,
					timeScale: TICKS_PER_SECOND,
				});
			// Bound source-position error of each constant-tempo approximation.
			while (end - start > 256) {
				const middle = (start + end) / 2;
				const sourceMiddle =
					trimStart +
					getSourceTimeAtClipTime({
						clipTime: clipStart + middle / sampleRate,
						retime,
						sourceStart: trimStart,
						timeScale: TICKS_PER_SECOND,
					});
				if (Math.abs(sourceMiddle - (sourceA + sourceB) / 2) <= 0.002) break;
				end = Math.floor(middle);
				sourceB = sourceMiddle;
			}
			const rate = ((sourceB - sourceA) * sampleRate) / (end - start);
			const stretch = new SoundTouch();
			stretch.tempo = rate;
			stretch.pitch = 1;
			stretch.stretch.setParameters(sampleRate);
			const renderStart = Math.max(0, start - overlap);
			const renderEnd = Math.min(length, end + overlap);
			const sourceOrigin =
				sourceA - ((start - renderStart + warmup) / sampleRate) * rate;
			const filter = new SimpleFilter(
				{
					extract(target, frames, position) {
						for (let i = 0; i < frames; i++) {
							const index =
								(sourceOrigin -
									sourceBufferStart +
									(position + i) / sampleRate) *
								sourceBuffer.sampleRate;
							target[i * 2] =
								index < 0
									? 0
									: sampleLinear({ channelData: left, position: index });
							target[i * 2 + 1] =
								index < 0
									? 0
									: sampleLinear({ channelData: right, position: index });
						}
						return frames;
					},
				},
				stretch,
			);
			const total = warmup + renderEnd - renderStart;
			for (let done = 0; done < total; ) {
				const count = filter.extract(interleaved, Math.min(4096, total - done));
				if (count === 0)
					throw new Error("SoundTouch produced no samples for a speed segment");
				for (let i = 0; i < count; i++) {
					const index = renderStart + done + i - warmup;
					if (index < renderStart || index >= renderEnd) continue;
					let weight = 1;
					if (start > 0 && index < start + overlap)
						weight = (index - renderStart) / (start + overlap - renderStart);
					if (end < length && index >= end - overlap)
						weight = Math.min(
							weight,
							(renderEnd - index) / (renderEnd - end + overlap),
						);
					for (let channel = 0; channel < channels; channel++)
						output.getChannelData(channel)[index] +=
							interleaved[i * 2 + channel] * weight;
					weights[index] += weight;
				}
				done += count;
			}
			start = end;
		}
	}
	for (let channel = 0; channel < channels; channel++) {
		const samples = output.getChannelData(channel);
		for (let index = 0; index < length; index++) {
			if (weights[index] > 0) samples[index] /= weights[index];
		}
	}
	return output;
}

async function buildPitchPreservedBuffer({
	sourceBuffer,
	trimStart,
	clipDuration,
	rate,
	targetSampleRate,
}: {
	sourceBuffer: AudioBuffer;
	trimStart: number;
	clipDuration: number;
	rate: number;
	targetSampleRate: number;
}): Promise<AudioBuffer> {
	const nativeSampleRate = sourceBuffer.sampleRate;
	const sourceDuration = clipDuration * rate;
	const startSample = Math.max(0, Math.floor(trimStart * nativeSampleRate));
	const numSourceSamples = Math.max(
		1,
		Math.ceil(sourceDuration * nativeSampleRate),
	);
	const available = Math.max(0, sourceBuffer.length - startSample);
	const actualSamples = Math.max(1, Math.min(numSourceSamples, available));
	const numChannels = Math.max(1, Math.min(2, sourceBuffer.numberOfChannels));

	// Resample to targetSampleRate first — soundtouchjs reads raw channel data
	// and does not respect the source buffer's native sample rate.
	const resampledLength = Math.max(
		1,
		Math.ceil(sourceDuration * targetSampleRate),
	);
	const resampleCtx = new OfflineAudioContext(
		numChannels,
		resampledLength,
		targetSampleRate,
	);
	const nativeBuffer = resampleCtx.createBuffer(
		numChannels,
		actualSamples,
		nativeSampleRate,
	);

	for (let ch = 0; ch < numChannels; ch++) {
		const src = sourceBuffer.getChannelData(
			Math.min(ch, sourceBuffer.numberOfChannels - 1),
		);
		nativeBuffer.copyToChannel(
			src.subarray(startSample, startSample + actualSamples),
			ch,
		);
	}

	const resampleSourceNode = resampleCtx.createBufferSource();
	resampleSourceNode.buffer = nativeBuffer;
	resampleSourceNode.connect(resampleCtx.destination);
	resampleSourceNode.start(0);
	const resampledBuffer = await resampleCtx.startRendering();

	const outputSamples = Math.max(1, Math.ceil(clipDuration * targetSampleRate));
	const stretchCtx = new OfflineAudioContext(
		numChannels,
		outputSamples,
		targetSampleRate,
	);
	const shifter = new PitchShifter(stretchCtx, resampledBuffer, 4096);
	shifter.tempo = rate;
	shifter.pitch = 1;
	shifter.connect(stretchCtx.destination);
	return stretchCtx.startRendering();
}

export async function renderRetimedBuffer({
	audioContext,
	sourceBuffer,
	trimStart,
	clipDuration,
	retime,
	maintainPitch = false,
	clipStart = 0,
	sourceBufferStart = 0,
}: {
	audioContext: Pick<BaseAudioContext, "sampleRate" | "createBuffer">;
	sourceBuffer: AudioBuffer;
	trimStart: number;
	clipDuration: number;
	retime?: RetimeConfig;
	maintainPitch?: boolean;
	clipStart?: number;
	sourceBufferStart?: number;
}): Promise<AudioBuffer> {
	const targetSampleRate = audioContext.sampleRate;
	if (retime?.mode === "curve" && maintainPitch) {
		return buildCurvePitchPreservedBuffer({
			audioContext,
			sourceBuffer,
			trimStart,
			clipDuration,
			clipStart,
			sourceBufferStart,
			retime,
		});
	}
	const rate = clampRetimeRate({
		rate: retime?.mode === "curve" ? 1 : (retime?.rate ?? 1),
	});
	const usePitchPreservation =
		shouldMaintainPitch({ rate, maintainPitch }) &&
		Math.abs(rate - 1) > RATE_EPSILON;

	if (usePitchPreservation) {
		return buildPitchPreservedBuffer({
			sourceBuffer,
			trimStart: trimStart + clipStart * rate - sourceBufferStart,
			clipDuration,
			rate,
			targetSampleRate,
		});
	}

	return buildResampledBuffer({
		audioContext,
		sourceBuffer,
		trimStart,
		clipDuration,
		targetSampleRate,
		retime,
		clipStart,
		sourceBufferStart,
	});
}
