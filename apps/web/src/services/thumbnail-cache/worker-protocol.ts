import type { AssetThumbnailPlan, MediaSource } from "@rimecut/api";
import type { MediaAsset } from "@/lib/media/types";

export const MAX_STRIP_ATLAS_DIMENSION_PX = 4096;

const DECODE_BACKEND_CAPABILITIES = new Set([
	"runtime.media.codec/v1",
	"runtime.gpu.device/v1",
]);

/** Switching decode/GPU providers keeps decoded 2D atlas pixels valid on Main. */
export function preservesThumbnailAtlasForCapability(
	capability: string,
): boolean {
	return DECODE_BACKEND_CAPABILITIES.has(capability);
}

/** Preserve cached atlases only when a provider command touches decode/GPU locks alone. */
export function preservesThumbnailAtlasForProviderCommand(
	command: Readonly<{
		readonly kind: string;
		readonly payload?: Readonly<Record<string, unknown>>;
	}>,
): boolean {
	if (
		command.kind === "project.set-provider" ||
		command.kind === "project.clear-provider"
	) {
		return (
			typeof command.payload?.capability === "string" &&
			preservesThumbnailAtlasForCapability(command.payload.capability)
		);
	}
	if (command.kind === "project.set-providers") {
		const providers = command.payload?.providers;
		if (
			typeof providers !== "object" ||
			providers === null ||
			Array.isArray(providers)
		)
			return false;
		const capabilities = Object.keys(providers);
		return (
			capabilities.length > 0 &&
			capabilities.every(preservesThumbnailAtlasForCapability)
		);
	}
	return false;
}

/** One horizontal atlas is bounded independently of source aspect or clip duration. */
export function boundThumbnailPlan(
	plan: AssetThumbnailPlan,
	frameHeight: number,
): AssetThumbnailPlan {
	if (
		!Number.isSafeInteger(frameHeight) ||
		frameHeight < 1 ||
		frameHeight > 512
	) {
		throw new Error(
			"[thumbnail-cache] frame height must be an integer from 1 to 512",
		);
	}
	if (
		!Number.isFinite(plan.frameWidthPx) ||
		plan.frameWidthPx < 1 ||
		plan.frameWidthPx > MAX_STRIP_ATLAS_DIMENSION_PX ||
		!Number.isFinite(plan.frameAspectRatio) ||
		plan.frameAspectRatio <= 0 ||
		!Number.isFinite(plan.frameCount) ||
		plan.frameCount < 1 ||
		!Number.isFinite(plan.sourceDurationSec) ||
		plan.sourceDurationSec < 0
	) {
		throw new Error(
			"[thumbnail-cache] sampler returned an invalid or oversized plan",
		);
	}
	const frameWidthPx = Math.ceil(plan.frameWidthPx);
	const frameCount = Math.min(
		Math.floor(plan.frameCount),
		Math.floor(MAX_STRIP_ATLAS_DIMENSION_PX / frameWidthPx),
		Math.floor((32 * 1024 * 1024) / (frameWidthPx * frameHeight * 4)),
	);
	return { ...plan, frameWidthPx, frameCount };
}

/** Data-only host/Worker thumbnail messages. Pixel ownership moves to the caller. */
export type ThumbnailWorkerEvent =
	| { readonly type: "plan"; readonly plan: AssetThumbnailPlan }
	| {
			readonly type: "frame";
			readonly frameIndex: number;
			readonly bitmap: ImageBitmap;
	  }
	| { readonly type: "complete" };

export interface ThumbnailWorkerRequest {
	readonly asset: MediaAsset;
	/** Original host source retained before asset.source is prepared for Web decoding. */
	readonly nativeSource?: MediaSource;
	/** Reuse the session-owned media metadata instead of cloning large telemetry again. */
	readonly useRegisteredMedia?: boolean;
	readonly targetFrameCount: number;
	readonly frameHeight: number;
	/** The viewer already owns the stitched image for sample zero. */
	readonly hasStitchedCover?: true;
	/** Valid only when the Worker reproduces the exact original sampling grid. */
	readonly resume?: {
		readonly plan: AssetThumbnailPlan;
		readonly missing: readonly number[];
	};
}

export function sameThumbnailPlan(
	a: AssetThumbnailPlan,
	b: AssetThumbnailPlan,
): boolean {
	return (
		a.frameCount === b.frameCount &&
		a.frameWidthPx === b.frameWidthPx &&
		a.frameAspectRatio === b.frameAspectRatio &&
		a.sourceDurationSec === b.sourceDurationSec
	);
}

export function canSeedStitchedCover(
	asset: MediaAsset,
	plan: AssetThumbnailPlan,
): boolean {
	return (
		asset.panoramic?.needsStitching === true && plan.frameAspectRatio === 2
	);
}

export function missingThumbnailIndices(
	request: ThumbnailWorkerRequest,
	plan: AssetThumbnailPlan,
): readonly number[] | undefined {
	const resume = request.resume;
	const covered =
		request.hasStitchedCover && canSeedStitchedCover(request.asset, plan);
	if (resume && sameThumbnailPlan(resume.plan, plan))
		return covered
			? resume.missing.filter((index) => index !== 0)
			: resume.missing;
	if (covered)
		return Array.from({ length: plan.frameCount - 1 }, (_, index) => index + 1);
	return undefined;
}
