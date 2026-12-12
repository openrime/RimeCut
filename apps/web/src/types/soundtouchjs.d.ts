declare module "soundtouchjs" {
	export interface SoundTouchSource {
		extract(target: Float32Array, frames: number, position: number): number;
	}
	export class SoundTouch {
		tempo: number;
		pitch: number;
		stretch: { setParameters(sampleRate: number): void };
	}
	export class SimpleFilter {
		constructor(source: SoundTouchSource, pipe: SoundTouch);
		extract(target: Float32Array, frames: number): number;
	}
	export class PitchShifter {
		constructor(
			context: BaseAudioContext,
			buffer: AudioBuffer,
			bufferSize: number,
			onEnd?: () => void,
		);
		tempo: number;
		pitch: number;
		connect(destination: AudioNode): void;
		off(): void;
	}
}
