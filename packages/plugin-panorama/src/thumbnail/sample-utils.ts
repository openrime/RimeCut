import { ALL_FORMATS, Input } from "mediabunny";
import type {
	AssetThumbnailPlanContext,
	AssetThumbnailVideoSource,
} from "@rimecut/api";
import { KeyframeDecoder } from "@rimecut/provider-web-codec/keyframe-decoder";
import { mediaInputSourceAdapter } from "../media-input-source";

/**
 * Sample time (seconds) for the `i`-th cell in a strip of `count` cells
 * over a clip of `durationSec` seconds. Half-cell mid-point, capped 50 ms
 * before the end so codec post-roll padding never wins.
 *
 * Duplicated from `apps/web/src/services/thumbnail-cache/default-video-sampler.ts`
 * on purpose — this file lives across the open-source boundary, and
 * pulling a helper across it costs more than the seven lines it saves.
 */
export function pickSampleTime({
	index,
	count,
	durationSec,
}: {
	index: number;
	count: number;
	durationSec: number;
}): number {
	if (count <= 1 || durationSec <= 0) return 0;
	const sliceWidth = durationSec / count;
	const mid = sliceWidth * (index + 0.5);
	const guard = Math.max(0, durationSec - 0.05);
	return Math.min(mid, guard);
}

/**
 * Resolve a source duration. Prefers the pre-computed `asset.duration`
 * (set by `processMediaAssets` at import time — cheap read) and only
 * falls back to opening the file when it's unavailable or malformed.
 *
 * Callers pass in an already-opened `Input` for the fallback path so
 * we don't open the same file twice inside `plan()`.
 */
export async function resolveDurationSec({
	assetDuration,
	inputForFallback,
}: {
	assetDuration: unknown;
	inputForFallback: Input;
}): Promise<number> {
	if (
		typeof assetDuration === "number" &&
		Number.isFinite(assetDuration) &&
		assetDuration > 0
	) {
		return assetDuration;
	}
	return inputForFallback.computeDuration();
}

/** Throws `AbortError` if the signal has fired. */
export function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) {
		throw new DOMException("[plugin-panorama-thumbnail] aborted", "AbortError");
	}
}

export async function checkpoint(
	ctx: AssetThumbnailPlanContext,
): Promise<void> {
	throwIfAborted(ctx.signal);
	await ctx.context.yieldToPreview?.();
	throwIfAborted(ctx.signal);
}

/** Every iterator owns this source; no preview decoder or mutable frame is borrowed. */
export async function openThumbnailSource(
	ctx: AssetThumbnailPlanContext,
): Promise<AssetThumbnailVideoSource> {
	await checkpoint(ctx);
	if (ctx.context.openVideoSource)
		return ctx.context.openVideoSource(ctx.source);
	const input = new Input({
		source: mediaInputSourceAdapter.create(ctx.source),
		formats: ALL_FORMATS,
	});
	const decoders = new Map<number, KeyframeDecoder>();
	try {
		const tracks = await input.getVideoTracks();
		await checkpoint(ctx);
		if (tracks.length === 0)
			throw new Error(
				`[plugin-panorama] no video track in "${ctx.asset.name ?? "asset"}"`,
			);
		const durationSec = await resolveDurationSec({
			assetDuration: ctx.asset.duration,
			inputForFallback: input,
		});
		await checkpoint(ctx);
		return {
			durationSec,
			trackCount: tracks.length,
			async getSample(trackIndex, timeSecs) {
				await checkpoint(ctx);
				let reader = decoders.get(trackIndex);
				if (!reader) {
					const track = tracks[trackIndex];
					if (!track || !(await track.canDecode()))
						throw new Error(
							`[plugin-panorama] track ${trackIndex} is not Web-decodable`,
						);
					await checkpoint(ctx);
					const decoder = await KeyframeDecoder.tryCreate(track);
					if (!decoder)
						throw new Error(
							"[plugin-panorama] keyframe decoder is unavailable",
						);
					reader = decoder;
					decoders.set(trackIndex, reader);
				}
				await checkpoint(ctx);
				const sample = await reader.sampleAt(timeSecs);
				if (!sample || !ctx.context.reservePixelBytes) return sample;
				try {
					const release = ctx.context.reservePixelBytes(
						sample.format
							? sample.allocationSize()
							: sample.codedWidth * sample.codedHeight * 4,
						"decoded-frame",
					);
					return {
						timestamp: sample.timestamp,
						draw: (canvas, x, y, width, height) =>
							sample.draw(canvas, x, y, width, height),
						close() {
							try {
								sample.close();
							} finally {
								release();
							}
						},
					};
				} catch (error) {
					sample.close();
					throw error;
				}
			},
			close() {
				for (const decoder of decoders.values()) decoder.dispose();
				decoders.clear();
				input.dispose();
			},
		};
	} catch (error) {
		input.dispose();
		throw error;
	}
}
