import {
	EncodedPacketSink,
	type EncodedPacket,
	type InputVideoTrack,
	VideoSample,
} from "mediabunny";
import {
	createVideoDecoder,
	ensureProresDecoder,
	isProresCodec,
} from "./prores";
import type { CodecVideoDecoder } from "./prores";

/**
 * Independent filmstrip decoder. Submits only the sync packet at/before the
 * requested source time (or the first sync packet before the track starts).
 * Callers own returned samples and must serialize calls, then dispose the reader.
 */
export class KeyframeDecoder {
	private decoder: CodecVideoDecoder | null = null;
	private pending: { frame: VideoFrame | null; error: Error | null } | null =
		null;
	private disposed = false;

	private constructor(
		private readonly sink: EncodedPacketSink,
		private readonly config: VideoDecoderConfig,
		private readonly rotation: 0 | 90 | 180 | 270,
		private readonly flip: boolean,
	) {}

	/**
	 * Best-effort constructor. Returns `null` if the runtime lacks
	 * WebCodecs (Bun tests, no-decoder browsers) or the track has no
	 * usable decoder config.
	 */
	static async tryCreate(
		track: InputVideoTrack,
	): Promise<KeyframeDecoder | null> {
		const config = await track.getDecoderConfig();
		if (!config) return null;
		if (!isProresCodec(config.codec) && typeof VideoDecoder === "undefined")
			return null;
		if (isProresCodec(config.codec)) ensureProresDecoder();
		const sink = new EncodedPacketSink(track);
		return new KeyframeDecoder(
			sink,
			config,
			await track.getRotation(),
			await track.getFlip(),
		);
	}

	/**
	 * Decode the keyframe at or before `timeSec`. Returns null when no
	 * keyframe exists before that timestamp (source too short) or when
	 * the underlying decoder errored. The caller owns the returned pixels.
	 */
	async sampleAt(timeSec: number): Promise<VideoSample | null> {
		if (this.disposed) return null;

		const keyPacket =
			(await this.sink.getKeyPacket(timeSec)) ??
			(await this.sink.getFirstKeyPacket());
		if (this.disposed || !keyPacket) return null;

		const frame = await this.decodeOne(keyPacket);
		if (!frame) return null;
		if (this.disposed) {
			frame.close();
			return null;
		}

		return new VideoSample(frame, {
			timestamp: frame.timestamp / 1_000_000,
			duration: keyPacket.duration,
			rotation: this.rotation,
			flip: this.flip,
		});
	}

	private async decodeOne(packet: EncodedPacket): Promise<VideoFrame | null> {
		if (this.pending) {
			throw new Error(
				"[keyframe-decoder] concurrent sampleAt — await between calls",
			);
		}

		const decoder = this.getOrInitDecoder();
		if (!decoder) return null;

		const pending = {
			frame: null as VideoFrame | null,
			error: null as Error | null,
		};
		this.pending = pending;

		try {
			decoder.decode(packet.toEncodedVideoChunk());
			// `decoder.flush()` is what forces the single-in-flight chunk
			// out through the `output` callback. Without it a keyframe on
			// its own would sit indefinitely inside the decoder waiting
			// for reference-frame companions (there are none — but the
			// decoder doesn't know that).
			await decoder.flush();
			if (pending.error) throw pending.error;
			const frame = pending.frame;
			pending.frame = null;
			return frame;
		} catch (err) {
			// Kill & rebuild the decoder — a decode error leaves it in a
			// closed state per WebCodecs spec.
			this.disposeDecoder();
			throw err instanceof Error ? err : new Error(String(err));
		} finally {
			pending.frame?.close();
			this.pending = null;
		}
	}

	private getOrInitDecoder(): CodecVideoDecoder | null {
		if (this.decoder) return this.decoder;
		try {
			this.decoder = createVideoDecoder(this.config, {
				output: (frame) => {
					const p = this.pending;
					if (!p) {
						// Late frame with no waiter — recycle immediately
						// rather than leak the underlying GPU texture.
						frame.close();
						return;
					}
					if (p.frame) frame.close();
					else p.frame = frame;
				},
				error: (err) => {
					const p = this.pending;
					if (p) p.error = err instanceof Error ? err : new Error(String(err));
				},
			});
			this.decoder.configure(this.config);
			return this.decoder;
		} catch (err) {
			console.warn("[keyframe-decoder] init failed:", err);
			this.disposeDecoder();
			return null;
		}
	}

	private disposeDecoder(): void {
		if (!this.decoder) return;
		try {
			if (this.decoder.state !== "closed") this.decoder.close();
		} catch {
			// closed twice on some browsers when the decoder errored
		}
		this.decoder = null;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.pending?.frame?.close();
		if (this.pending) this.pending.frame = null;
		this.disposeDecoder();
	}
}
