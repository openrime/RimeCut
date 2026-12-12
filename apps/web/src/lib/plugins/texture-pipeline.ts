// Analysis needs decoded source pixels even when Tauri previews native GPU textures.
import { VideoCache } from "../../services/video-cache/service";
import type {
	DecodedFrame,
	ExactFrameReader,
	DualTrackFrame,
	MediaSource,
	TexturePipelineService,
} from "@rimecut/api";
import { videoCache } from "@/services/video-cache/service";
import { probeVideoFrameTimesUs } from "@/lib/media/mediabunny";

type CachedFrame = DecodedFrame;

type RearFrame = DecodedFrame;

export interface TextureVideoCache {
	getCurrentFrame(mediaId: string, instanceKey?: string): CachedFrame | null;
	getDualFrameAtSync(args: {
		mediaId: string;
		time: number;
		instanceKey?: string;
	}): RearFrame | null;
	getExactFrameAt(args: {
		mediaId: string;
		source: MediaSource;
		time: number;
		videoTrack?: 0 | 1;
		instanceKey?: string;
	}): Promise<CachedFrame | null>;
}

export class VideoCacheTexturePipeline implements TexturePipelineService {
	constructor(private readonly cache: TextureVideoCache) {}

	probeFrameTimesUs(
		source: MediaSource,
		signal?: AbortSignal,
	): Promise<readonly number[]> {
		return probeVideoFrameTimesUs(source, undefined, signal);
	}

	openExactFrameReader(
		mediaId: string,
		source: MediaSource,
		videoTrack?: 0 | 1,
	): ExactFrameReader {
		return VideoCache.openExactFrameReader(mediaId, source, videoTrack);
	}

	getDualTrackFrame(
		mediaId: string,
		timeSeconds: number,
		instanceKey?: string,
	): DualTrackFrame | null {
		const rear = this.cache.getDualFrameAtSync({
			mediaId,
			time: timeSeconds,
			instanceKey,
		});
		const primary =
			this.cache.getCurrentFrame(mediaId, instanceKey) ?? undefined;
		if (!primary && !rear) return null;
		return {
			primary,
			rear: rear ?? undefined,
		};
	}

	async getExactFrame({
		mediaId,
		source,
		timeSeconds,
		videoTrack = 0,
		instanceKey,
	}: {
		readonly mediaId: string;
		readonly source: MediaSource;
		readonly timeSeconds: number;
		readonly videoTrack?: 0 | 1;
		readonly instanceKey?: string;
	}): Promise<DecodedFrame | null> {
		return this.cache.getExactFrameAt({
			mediaId,
			source,
			time: timeSeconds,
			videoTrack,
			instanceKey,
		});
	}
}

export const webTexturePipeline = new VideoCacheTexturePipeline(videoCache);

export function setWebDecodeBackendEpoch(epoch: number): void {
	videoCache.setDecodeBackendEpoch(epoch);
}
