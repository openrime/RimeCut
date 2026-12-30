import EventEmitter from "eventemitter3";

import {
	Output,
	Mp4OutputFormat,
	StreamTarget,
	type StreamTargetChunk,
	CanvasSource,
	VideoSample,
	VideoSampleSource,
	AudioSample,
	AudioSampleSource,
} from "mediabunny";
import type { FrameRate } from "rimecut-wasm";
import type { ExportAudioSource } from "@/lib/headless/export-audio";
import type { ExportFormat, ExportQuality } from "@/lib/export";
import { EXPORT_FORMAT_VALUES } from "@/lib/export";
import type { StreamingExportOutput } from "@/lib/export/streaming-output";
import type { ExportSaveTarget } from "@/lib/export/save-target";
import {
	buildExportVideoEncoderConfig,
	getExportVideoCodec,
} from "@/lib/export/encoder";
import { EXPORT_AUDIO_BITRATE } from "@/lib/export/bitrate";
import type { PreparedSceneFrame } from "./scene-frame-adapter";
import { CanvasRenderer } from "./canvas-renderer";
import { compositorHost } from "./compositor/compositor-host";

export interface RustExportActionController {
	nextActionJson(): string;
	acknowledgeJson(acknowledgementJson: string): string;
	requestCancel(): string;
	snapshotJson(): string;
}
declare const __TAURI_PLATFORM__: string | undefined;

const USE_WINDOWS_EXPORT_COMPOSITOR_LOCK =
	typeof __TAURI_PLATFORM__ !== "undefined" && __TAURI_PLATFORM__ === "windows";

/**
 * Mediabunny accumulates stream writes into fixed-size chunks before flushing
 * them to the target; this bounds muxer memory usage to a few of these.
 */
const STREAM_TARGET_CHUNK_SIZE = 16 * 1024 * 1024;

export const SUPPORTED_EXPORT_FORMATS: readonly ExportFormat[] =
	EXPORT_FORMAT_VALUES;

type ExportParams = {
	width: number;
	height: number;
	fps: FrameRate;
	format: ExportFormat;
	quality: ExportQuality;
	shouldIncludeAudio?: boolean;
	/** Host audio executes exact Rust-scheduled windows; PCM may arrive from the page. */
	audioSource?: ExportAudioSource;
	positionScale?: number;
	/** Pre-picked user save destination; consumed by host exporters. */
	saveTarget?: ExportSaveTarget | null;
	/** Destination the muxed bytes are streamed into, chunk by chunk. */
	target: WritableStream<StreamTargetChunk>;
	/** Caller-visible handle to the streamed destination. */
	output: StreamingExportOutput;
	readonly prepareFrame: (timeTicks: number) => Promise<PreparedSceneFrame>;
	/** Retire borrowed source frames only after composition and encoding finish. */
	readonly afterFrame?: () => Promise<void>;
	readonly finalizeOutput?: () => Promise<void>;
};

export async function resolveEncoderSize({
	width,
	height,
}: {
	width: number;
	height: number;
	format: ExportFormat;
}): Promise<{ width: number; height: number }> {
	return {
		width: Math.floor(width / 2) * 2,
		height: Math.floor(height / 2) * 2,
	};
}

export type SceneExporterEvents = {
	progress: [progress: number];
	complete: [output: StreamingExportOutput];
	error: [error: Error];
	cancelled: [];
};

export class SceneExporter extends EventEmitter<SceneExporterEvents> {
	private renderer!: CanvasRenderer;
	private params: ExportParams;
	private format: ExportFormat;
	private quality: ExportQuality;
	private shouldIncludeAudio: boolean;

	private isCancelled = false;

	constructor(params: ExportParams) {
		super();
		this.params = params;
		this.format = params.format;
		this.quality = params.quality;
		this.shouldIncludeAudio = params.shouldIncludeAudio ?? false;
	}

	cancel(): void {
		this.isCancelled = true;
	}

	private async resolveAudioCodec(sampleRate: number): Promise<"aac" | "opus"> {
		if (typeof AudioEncoder === "undefined") return "opus";
		const { supported } = await AudioEncoder.isConfigSupported({
			codec: "mp4a.40.2",
			sampleRate,
			numberOfChannels: 2,
			bitrate: 192000,
		});
		return supported ? "aac" : "opus";
	}

	async export({
		controller,
	}: {
		controller: RustExportActionController;
	}): Promise<StreamingExportOutput | null> {
		this.renderer = new CanvasRenderer({
			width: this.params.width,
			height: this.params.height,
			fps: this.params.fps,
		});
		this.renderer.positionScale = this.params.positionScale ?? 1;

		let ownsCompositor = false;
		try {
			const output = new Output({
				format: new Mp4OutputFormat(),
				target: new StreamTarget(this.params.target, {
					chunked: true,
					chunkSize: STREAM_TARGET_CHUNK_SIZE,
				}),
			});
			if (USE_WINDOWS_EXPORT_COMPOSITOR_LOCK) {
				await this.renderer.beginExport();
				ownsCompositor = true;
			}
			const useExportSurface = USE_WINDOWS_EXPORT_COMPOSITOR_LOCK;
			if (useExportSurface && !this.renderer.supportsExportSurface()) {
				throw new Error(
					"Windows export requires the export-only WebGPU surface",
				);
			}

			const codec = getExportVideoCodec(this.format);
			const encoderConfig = buildExportVideoEncoderConfig({
				format: this.format,
				quality: this.quality,
				width: this.params.width,
				height: this.params.height,
				fps: this.params.fps,
			});
			const videoEncodingConfig = {
				codec,
				bitrate: encoderConfig.bitrate ?? 1,
				fullCodecString: encoderConfig.codec,
				hardwareAcceleration: "prefer-hardware" as const,
			};
			if (!useExportSurface)
				compositorHost.ensureInitialized({
					width: this.params.width,
					height: this.params.height,
				});
			const videoSource = useExportSurface
				? new VideoSampleSource(videoEncodingConfig)
				: new CanvasSource(
						compositorHost.getSurfaceCanvas(),
						videoEncodingConfig,
					);
			// NOTE: `frameRate` intentionally omitted. Mediabunny forwards it
			// into the VideoEncoderConfig, and Chromium then treats it as a
			// real-time capability requirement (rejecting e.g. 4K60 HEVC on
			// hardware that can encode it offline but not at 60 fps). Playback
			// timing comes from per-sample timestamps, which we set below.
			output.addVideoTrack(videoSource);

			let audioSource: AudioSampleSource | null = null;
			const audioInput = this.params.audioSource;
			if (this.shouldIncludeAudio) {
				const sampleRate = audioInput?.sampleRate;
				if (!sampleRate)
					throw new Error("Scheduled audio requires a host audio source");
				const audioCodec = await this.resolveAudioCodec(sampleRate);
				audioSource = new AudioSampleSource({
					codec: audioCodec,
					bitrate: EXPORT_AUDIO_BITRATE,
				});
				output.addAudioTrack(audioSource);
			}

			let terminalOutput: StreamingExportOutput | null = null;
			for (;;) {
				if (this.isCancelled) controller.requestCancel();
				const action = JSON.parse(controller.nextActionJson()) as {
					kind: string;
					actionId?: number;
					index?: number;
					ticks?: number;
					ptsUs?: number;
					durationUs?: number;
					startSample?: number;
					sampleCount?: number;
					sampleRate?: number;
					result?: { status: string; error?: { message?: string } };
				};
				if (action.kind === "complete") {
					if (action.result?.status === "succeeded") {
						terminalOutput = this.params.output;
						this.emit("complete", terminalOutput);
						return terminalOutput;
					}
					if (action.result?.status === "cancelled") this.emit("cancelled");
					else
						this.emit(
							"error",
							new Error(action.result?.error?.message ?? "Rust export failed"),
						);
					return null;
				}
				const actionId = action.actionId;
				if (actionId === undefined)
					throw new Error("Rust export action omitted action id");
				try {
					switch (action.kind) {
						case "initialize":
							await output.start();
							break;
						case "frame": {
							if (
								action.ticks === undefined ||
								action.ptsUs === undefined ||
								action.durationUs === undefined
							)
								throw new Error("Rust frame action omitted timing");
							const prepared = await this.params.prepareFrame(action.ticks);
							try {
								const timestamp = action.ptsUs / 1_000_000;
								const duration = action.durationUs / 1_000_000;
								if (useExportSurface) {
									const lease =
										await this.renderer.renderPreparedExport(prepared);
									let sample: VideoSample | null = null;
									try {
										sample = new VideoSample(lease.canvas, {
											timestamp,
											duration,
										});
										await (videoSource as VideoSampleSource).add(sample);
									} finally {
										sample?.close();
										lease.release();
									}
								} else {
									await this.renderer.renderPrepared(prepared, undefined, {
										awaitPresented: true,
									});
									await (videoSource as CanvasSource).add(timestamp, duration);
								}
							} finally {
								// One frame per Rust action: its nested snapshots are
								// dead once this frame is encoded (or the action fails).
								try {
									prepared.release();
								} finally {
									await this.params.afterFrame?.();
								}
							}
							break;
						}
						case "audioWindow": {
							if (!audioSource)
								throw new Error(
									"Rust scheduled audio but no audio encoder is attached",
								);
							if (
								action.startSample === undefined ||
								action.sampleCount === undefined ||
								action.sampleRate === undefined ||
								action.ptsUs === undefined
							)
								throw new Error(
									"Rust audio action omitted sample range, rate or PTS",
								);
							const buffer = await audioInput?.renderSamples(
								action.startSample,
								action.sampleCount,
							);
							if (!buffer || buffer.sampleRate !== action.sampleRate)
								throw new Error(
									"Host audio rate does not match the Rust scheduled sample interval",
								);
							const sample = new AudioSample({
								data: buffer.samples,
								format: "f32-planar",
								numberOfChannels: buffer.numberOfChannels,
								sampleRate: buffer.sampleRate,
								timestamp: action.ptsUs / 1_000_000,
							});
							try {
								await audioSource.add(sample);
							} finally {
								sample.close();
							}
							break;
						}
						case "finalize":
							videoSource.close();
							audioSource?.close();
							await output.finalize();
							await this.params.finalizeOutput?.();
							break;
						case "drain":
							await output.cancel();
							await this.params.output.discard();
							break;
						default:
							throw new Error(`Unknown Rust export action: ${action.kind}`);
					}
					controller.acknowledgeJson(
						JSON.stringify({
							actionId,
							bytesWritten:
								action.kind === "finalize"
									? this.params.output.byteLength()
									: 0,
						}),
					);
					const snapshot = JSON.parse(controller.snapshotJson()) as {
						completedMicroseconds: number;
						totalMicroseconds: number;
					};
					this.emit(
						"progress",
						snapshot.totalMicroseconds > 0
							? snapshot.completedMicroseconds / snapshot.totalMicroseconds
							: 0,
					);
				} catch (error) {
					controller.acknowledgeJson(
						JSON.stringify({
							actionId,
							error: error instanceof Error ? error.message : String(error),
						}),
					);
				}
			}
		} finally {
			if (ownsCompositor) this.renderer.endExport();
			this.renderer.dispose();
		}
	}
}
