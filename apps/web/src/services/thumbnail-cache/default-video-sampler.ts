import { ALL_FORMATS, Input } from "mediabunny";
import { KeyframeDecoder } from "@rimecut/provider-web-codec/keyframe-decoder";
import type { VideoSample } from "mediabunny";
import type {
	AssetThumbnailFrame,
	AssetThumbnailPlan,
	AssetThumbnailPlanContext,
	AssetThumbnailSampleContext,
	AssetThumbnailSampler,
	AssetThumbnailVideoSource,
} from "@rimecut/api";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";

/** Worker filmstrip sampler for ordinary and already-equirectangular video. */
export function buildDefaultVideoSampler(): AssetThumbnailSampler {
	return { claims: () => true, plan: buildPlan, sample: buildSampleIterable };
}

async function buildPlan(
	ctx: AssetThumbnailPlanContext,
): Promise<AssetThumbnailPlan> {
	await checkpoint(ctx);
	const asset = ctx.asset as {
		panoramic?: { projection?: string };
		width?: number;
		height?: number;
		duration?: number;
	};
	// Cell geometry follows persisted axes, not the currently selected decoder.
	const rotation = ctx.asset.rotation;
	const quarterTurn =
		ctx.asset.dimensionSpace === "coded" &&
		!asset.panoramic &&
		(rotation === 90 || rotation === 270);
	const frameAspectRatio = pickCellAspectRatio({
		panoramicProjection: asset.panoramic?.projection,
		assetWidth: quarterTurn ? asset.height : asset.width,
		assetHeight: quarterTurn ? asset.width : asset.height,
	});
	let sourceDurationSec = asset.duration;
	if (
		ctx.context.openVideoSource ||
		typeof sourceDurationSec !== "number" ||
		!Number.isFinite(sourceDurationSec) ||
		sourceDurationSec <= 0
	) {
		const source = await openSource(ctx);
		try {
			sourceDurationSec = source.durationSec;
		} finally {
			await source.close();
		}
	}
	await checkpoint(ctx);
	return {
		frameCount: Math.max(1, Math.floor(ctx.targetFrameCount)),
		frameWidthPx: Math.max(1, Math.round(ctx.frameHeight * frameAspectRatio)),
		frameAspectRatio,
		sourceDurationSec,
	};
}

async function openSource(
	ctx: AssetThumbnailPlanContext,
): Promise<AssetThumbnailVideoSource> {
	await checkpoint(ctx);
	if (ctx.context.openVideoSource)
		return ctx.context.openVideoSource(ctx.source);
	const input = new Input({
		source: mediaInputSourceAdapter.create(ctx.source),
		formats: ALL_FORMATS,
	});
	try {
		const track = await input.getPrimaryVideoTrack();
		await checkpoint(ctx);
		if (!track || !(await track.canDecode())) {
			throw new Error(
				`[thumbnail-cache] "${ctx.asset.name ?? "asset"}" has no Web-decodable video track`,
			);
		}
		await checkpoint(ctx);
		const durationSec =
			typeof ctx.asset.duration === "number" &&
			Number.isFinite(ctx.asset.duration) &&
			ctx.asset.duration > 0
				? ctx.asset.duration
				: await input.computeDuration();
		// MP4 edit lists / composition offsets can place the first frame after
		// zero. getSample(0) then returns null even for a decodable track.
		const firstTimestamp = Math.max(0, await track.getFirstTimestamp());
		const decoder = await KeyframeDecoder.tryCreate(track);
		if (!decoder)
			throw new Error("[thumbnail-cache] keyframe decoder is unavailable");
		return {
			durationSec,
			trackCount: 1,
			getSample: (_trackIndex, timeSecs) =>
				decoder.sampleAt(Math.max(firstTimestamp, timeSecs)),
			close() {
				decoder.dispose();
				input.dispose();
			},
		};
	} catch (error) {
		input.dispose();
		throw error;
	}
}

async function* buildSampleIterable(
	ctx: AssetThumbnailSampleContext,
): AsyncIterable<AssetThumbnailFrame> {
	const source = await openSource(ctx);
	const rotation = nativeRotation(ctx);
	try {
		const { frameCount, sourceDurationSec } = ctx.plan;
		const indices =
			ctx.sampleIndices ?? Array.from({ length: frameCount }, (_, i) => i);
		for (const i of indices) {
			await checkpoint(ctx);
			const timeSecs = pickSampleTime({
				index: i,
				count: frameCount,
				durationSec: sourceDurationSec,
			});
			const sample = await source.getSample(0, timeSecs);
			if (!sample) continue;
			let closed = false;
			let release: (() => void) | undefined;
			const close = () => {
				if (closed) return;
				closed = true;
				try {
					sample.close();
				} finally {
					release?.();
				}
			};
			try {
				// Native sources already reserve their IPC payload and small canvas.
				if (
					!ctx.context.openVideoSource &&
					ctx.context.reservePixelBytes &&
					"allocationSize" in sample
				) {
					const decoded = sample as VideoSample;
					release = ctx.context.reservePixelBytes(
						decoded.format
							? decoded.allocationSize()
							: decoded.codedWidth * decoded.codedHeight * 4,
						"decoded-frame",
					);
				}
				await checkpoint(ctx);
				yield {
					frameIndex: i,
					paint: (drawCtx, dx, dy, width, height) => {
						if (!rotation) {
							sample.draw(drawCtx, dx, dy, width, height);
							return;
						}
						drawCtx.save();
						try {
							drawCtx.translate(dx + width / 2, dy + height / 2);
							drawCtx.rotate((rotation * Math.PI) / 180);
							const quarterTurn = rotation === 90 || rotation === 270;
							const w = quarterTurn ? height : width;
							const h = quarterTurn ? width : height;
							sample.draw(drawCtx, -w / 2, -h / 2, w, h);
						} finally {
							drawCtx.restore();
						}
					},
					close,
				};
			} finally {
				close();
			}
		}
	} finally {
		await source.close();
	}
}

/** Equirectangular content retains its 2:1 display aspect. */
export function pickCellAspectRatio({
	panoramicProjection,
	assetWidth,
	assetHeight,
}: {
	panoramicProjection: string | undefined;
	assetWidth: number | undefined;
	assetHeight: number | undefined;
}): number {
	if (panoramicProjection === "equirectangular") return 2;
	if (
		typeof assetWidth === "number" &&
		typeof assetHeight === "number" &&
		Number.isFinite(assetWidth) &&
		Number.isFinite(assetHeight) &&
		assetWidth > 0 &&
		assetHeight > 0
	) {
		return assetWidth / assetHeight;
	}
	return 16 / 9;
}

/** Half-cell midpoint, capped before codec post-roll. */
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
	return Math.min(
		(durationSec / count) * (index + 0.5),
		Math.max(0, durationSec - 0.05),
	);
}

async function checkpoint(ctx: AssetThumbnailPlanContext): Promise<void> {
	ctx.signal.throwIfAborted();
	await ctx.context.yieldToPreview?.();
	ctx.signal.throwIfAborted();
}

/** Only Windows MF native thumbnails have a verified coded-pixel contract. */
function nativeRotation(ctx: AssetThumbnailPlanContext): number {
	if (
		getCurrentPlatform() !== "windows" ||
		!ctx.context.openVideoSource ||
		ctx.asset.panoramic
	)
		return 0;
	const rotation = ctx.asset.rotation;
	return rotation === 90 || rotation === 180 || rotation === 270 ? rotation : 0;
}
