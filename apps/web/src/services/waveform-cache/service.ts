"use client";

import { createAudioContext } from "@/lib/media/audio";
import type { MediaSource } from "@rimecut/api";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import {
	buildSourceWaveformSummary,
	type SourceWaveformSummary,
} from "@/lib/media/waveform-summary";

type GetSourceWaveformSummaryArgs = { sourceKey: string } & (
	| { audioBuffer: AudioBuffer }
	| { source: MediaSource }
	| { audioUrl: string }
);

export class WaveformCache {
	private summaries = new Map<string, Promise<SourceWaveformSummary>>();

	getSourceSummary(
		args: GetSourceWaveformSummaryArgs,
	): Promise<SourceWaveformSummary> {
		const { sourceKey } = args;
		const existing = this.summaries.get(sourceKey);
		if (existing) {
			return existing;
		}

		const promise = this.buildSummary(args).catch((error) => {
			this.summaries.delete(sourceKey);
			throw error;
		});

		this.summaries.set(sourceKey, promise);
		return promise;
	}

	clearSource({ sourceKey }: { sourceKey: string }): void {
		this.summaries.delete(sourceKey);
	}

	clearAll(): void {
		this.summaries.clear();
	}

	private async buildSummary(
		args: GetSourceWaveformSummaryArgs,
	): Promise<SourceWaveformSummary> {
		const { sourceKey } = args;
		if ("audioBuffer" in args) {
			return buildSourceWaveformSummary({
				sourceKey,
				buffer: args.audioBuffer,
			});
		}

		let arrayBuffer: ArrayBuffer;
		if ("source" in args) {
			const blob = await mediaInputSourceAdapter.readBlob(args.source);
			arrayBuffer = await blob.arrayBuffer();
		} else {
			const response = await fetch(args.audioUrl);
			if (!response.ok) {
				throw new Error(`Failed to fetch waveform source: ${response.status}`);
			}
			arrayBuffer = await response.arrayBuffer();
		}

		const audioContext = createAudioContext();
		try {
			const buffer = await audioContext.decodeAudioData(arrayBuffer.slice(0));
			return buildSourceWaveformSummary({ sourceKey, buffer });
		} finally {
			void audioContext.close();
		}
	}
}

export const waveformCache = new WaveformCache();
