import type { WindowedAudioMixer as AudioMixer } from "@/lib/media/windowed-audio-mixer";
import type { MediaAsset } from "@/lib/media/types";
import type { SceneTracks } from "@/lib/timeline";

export interface ExportAudioSamples {
	readonly samples: Float32Array<ArrayBuffer>;
	readonly numberOfChannels: number;
	readonly sampleRate: number;
}

export interface ExportAudioSource {
	readonly sampleRate: number;
	renderSamples(
		startSample: number,
		sampleCount: number,
	): Promise<ExportAudioSamples>;
	dispose(): Promise<void>;
}

export interface ExportAudioInput {
	readonly jobId: string;
	readonly tracks: SceneTracks;
	readonly mediaAssets: readonly MediaAsset[];
	readonly sampleRate: number;
}

export type ExportAudioFactory = (
	input: ExportAudioInput,
) => Promise<ExportAudioSource>;

/** Web Audio runs on the page; the Rust job still owns every sample interval. */
export const createPageExportAudioSource: ExportAudioFactory = async (
	input,
) => {
	const [{ createAudioContext }, { WindowedAudioMixer }] = await Promise.all([
		import("@/lib/media/audio"),
		import("@/lib/media/windowed-audio-mixer"),
	]);
	const context = createAudioContext({ sampleRate: input.sampleRate });
	let mixer: AudioMixer | null;
	try {
		mixer = await WindowedAudioMixer.create({
			tracks: input.tracks,
			mediaAssets: [...input.mediaAssets],
			sampleRate: input.sampleRate,
			audioContext: context,
		});
	} catch (error) {
		await context.close();
		throw error;
	}
	let disposal: Promise<void> | null = null;
	return {
		sampleRate: input.sampleRate,
		async renderSamples(startSample, sampleCount) {
			if (disposal) throw new Error("Export audio source is disposed");
			const buffer = mixer
				? await mixer.renderSamples(startSample, sampleCount)
				: context.createBuffer(2, sampleCount, input.sampleRate);
			// One bounded planar copy is the explicit page/Worker IPC boundary.
			// The bridge transfers ownership of this array instead of cloning PCM.
			const samples = new Float32Array(buffer.length * buffer.numberOfChannels);
			for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
				buffer.copyFromChannel(
					samples.subarray(
						channel * buffer.length,
						(channel + 1) * buffer.length,
					),
					channel,
				);
			}
			return {
				samples,
				numberOfChannels: buffer.numberOfChannels,
				sampleRate: buffer.sampleRate,
			};
		},
		dispose() {
			if (!disposal) {
				mixer?.dispose();
				disposal = context.close();
			}
			return disposal;
		},
	};
};
