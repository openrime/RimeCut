import { registerProresDecoder } from "@mediabunny/prores";
import {
	Decoder,
	Frame,
	PIXEL_FORMATS,
	type FilledFrame,
	type PixelFormat,
} from "turbores";
type ProresFourCc = "apco" | "apcs" | "apcn" | "apch" | "ap4h" | "ap4x";

export function isProresCodec(codec: string): codec is ProresFourCc {
	return ["apco", "apcs", "apcn", "apch", "ap4h", "ap4x"].includes(codec);
}

export function supportsProresDimensions(
	width: number,
	height: number,
): boolean {
	return (
		Number.isInteger(width) &&
		Number.isInteger(height) &&
		width > 0 &&
		height > 0 &&
		width * height <= 16384 * 16384
	);
}

let registered = false;
let videoFrameFormats: PixelFormat[] | null = null;

function supportedVideoFrameFormats(): PixelFormat[] {
	if (videoFrameFormats !== null) return videoFrameFormats;
	const formats: PixelFormat[] = [];
	for (const format of PIXEL_FORMATS) {
		try {
			const frame = new VideoFrame(new Uint8Array(32), {
				format: format as VideoPixelFormat,
				codedWidth: 2,
				codedHeight: 2,
				timestamp: 0,
			});
			frame.close();
			formats.push(format);
		} catch {
			// Keep only formats this runtime can wrap in a WebCodecs VideoFrame.
		}
	}
	videoFrameFormats = formats;
	return formats;
}
/** Registers the canonical Mediabunny/TurboRes decoder once in this JS realm. */
export function ensureProresDecoder(): void {
	if (registered) return;
	registerProresDecoder();
	registered = true;
}

export type CodecVideoDecoder = Pick<
	VideoDecoder,
	| "configure"
	| "decode"
	| "flush"
	| "reset"
	| "close"
	| "state"
	| "decodeQueueSize"
>;

/** WebCodecs-shaped adapter keeps TurboRes inside the existing bounded preview FIFO. */
class TurboResVideoDecoder implements CodecVideoDecoder {
	state: CodecState = "unconfigured";
	decodeQueueSize = 0;
	private config: VideoDecoderConfig | null = null;
	private decoder: Decoder | null = null;
	private frames: Frame[] = [];
	private generation = 0;
	private work: Promise<void> = Promise.resolve();

	constructor(private readonly init: VideoDecoderInit) {}
	configure(config: VideoDecoderConfig): void {
		if (this.state === "closed")
			throw new DOMException("Decoder is closed", "InvalidStateError");
		if (!isProresCodec(config.codec))
			throw new DOMException("Unsupported ProRes profile", "NotSupportedError");
		this.reset();
		this.config = { ...config };
		this.state = "configured";
		const generation = this.generation;
		this.work = Decoder.create({
			proresFourCc: config.codec,
			useSharedMemory: Decoder.canUseSharedMemory(),
			...(typeof VideoFrame === "undefined"
				? {}
				: { allowedOutputFormats: supportedVideoFrameFormats() }),
		})
			.then((decoder) => {
				if (decoder instanceof Error) throw decoder;
				if (generation !== this.generation) {
					return decoder.close();
				}
				this.decoder = decoder;
			})
			.catch((cause: unknown) => {
				if (generation !== this.generation) return;
				this.state = "closed";
				this.init.error(new DOMException(String(cause), "NotSupportedError"));
				throw cause;
			});
	}
	decode(chunk: EncodedVideoChunk): void {
		if (this.state !== "configured" || !this.config)
			throw new DOMException("Decoder is not configured", "InvalidStateError");
		const generation = this.generation;
		const config = this.config;
		const bytes = new Uint8Array(chunk.byteLength);
		chunk.copyTo(bytes);
		this.decodeQueueSize++;
		this.work = this.work
			.then(async () => {
				if (generation !== this.generation || this.state !== "configured")
					return;
				const decoder = this.decoder;
				if (!decoder)
					throw new Error("TurboRes decoder initialization did not complete");
				const frame = this.frames.pop() ?? new Frame();
				const result = await decoder.decode(bytes, frame);
				if (generation !== this.generation) {
					frame.clear();
					return;
				}
				if (result instanceof Error) {
					frame.clear();
					throw result;
				}
				let videoFrame: VideoFrame | null = null;
				try {
					if (
						(config.codedWidth && config.codedWidth !== result.codedWidth) ||
						(config.codedHeight && config.codedHeight !== result.codedHeight)
					) {
						throw new Error(
							"ProRes dimensions differ from the decoder configuration",
						);
					}
					videoFrame = new VideoFrame(result.frameData, {
						format: result.pixelFormat as VideoPixelFormat,
						codedWidth: result.codedWidth,
						codedHeight: result.codedHeight,
						visibleRect: {
							x: 0,
							y: 0,
							width: result.visibleWidth,
							height: result.visibleHeight,
						},
						timestamp: chunk.timestamp,
						...(chunk.duration === null ? {} : { duration: chunk.duration }),
						colorSpace: {
							primaries:
								config.colorSpace?.primaries ??
								(result.colorPrimariesString as
									| VideoColorPrimaries
									| undefined),
							matrix:
								config.colorSpace?.matrix ??
								(result.colorMatrixString as
									| VideoMatrixCoefficients
									| undefined),
							transfer:
								config.colorSpace?.transfer ??
								(result.colorTransferString as
									| VideoTransferCharacteristics
									| undefined),
							fullRange: config.colorSpace?.fullRange ?? result.colorRangeFull,
						},
					});
					this.init.output(videoFrame);
					videoFrame = null;
					this.frames.push(frame);
				} catch (cause) {
					videoFrame?.close();
					frame.clear();
					throw cause;
				}
			})
			.catch((cause: unknown) => {
				if (generation !== this.generation) return;
				if (this.state !== "closed") {
					this.close();
					this.init.error(new DOMException(String(cause), "EncodingError"));
				}
				throw cause;
			})
			.finally(() => {
				if (generation === this.generation)
					this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
			});
		void this.work.catch(() => {});
	}
	flush(): Promise<void> {
		if (this.state !== "configured")
			return Promise.reject(
				new DOMException("Decoder is not configured", "InvalidStateError"),
			);
		return this.work;
	}
	reset(): void {
		if (this.state === "closed")
			throw new DOMException("Decoder is closed", "InvalidStateError");
		this.generation++;
		this.state = "unconfigured";
		this.decodeQueueSize = 0;
		this.config = null;
		const decoder = this.decoder;
		this.decoder = null;
		this.frames.splice(0).forEach((frame) => {
			frame.clear();
		});
		if (decoder) void decoder.close();
	}
	close(): void {
		if (this.state === "closed") return;
		this.reset();
		this.state = "closed";
	}
}

export function createVideoDecoder(
	config: VideoDecoderConfig,
	init: VideoDecoderInit,
): CodecVideoDecoder {
	return isProresCodec(config.codec)
		? new TurboResVideoDecoder(init)
		: new VideoDecoder(init);
}

export async function probeVideoDecoderConfig(
	config: VideoDecoderConfig,
): Promise<VideoDecoderSupport> {
	if (isProresCodec(config.codec))
		return {
			supported: supportsProresDimensions(
				config.codedWidth ?? 0,
				config.codedHeight ?? 0,
			),
			config,
		};
	return VideoDecoder.isConfigSupported(config);
}

export type { FilledFrame };
