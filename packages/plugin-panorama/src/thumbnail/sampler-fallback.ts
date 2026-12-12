import type {
	AssetThumbnailFrame,
	AssetThumbnailSampleContext,
} from "@rimecut/api";
import {
	checkpoint,
	openThumbnailSource,
	pickSampleTime,
} from "./sample-utils";

/** A real single-lens sample for sources which have no second lens. */
export async function* panoramaFallbackSample(
	ctx: AssetThumbnailSampleContext,
): AsyncIterable<AssetThumbnailFrame> {
	const source = await openThumbnailSource(ctx);
	try {
		const indices =
			ctx.sampleIndices ??
			Array.from({ length: ctx.plan.frameCount }, (_, i) => i);
		for (const i of indices) {
			await checkpoint(ctx);
			const sample = await source.getSample(
				0,
				pickSampleTime({
					index: i,
					count: ctx.plan.frameCount,
					durationSec: ctx.plan.sourceDurationSec,
				}),
			);
			if (!sample) continue;
			let closed = false;
			const close = () => {
				if (closed) return;
				closed = true;
				sample.close();
			};
			try {
				await checkpoint(ctx);
				yield {
					frameIndex: i,
					paint: (drawCtx, dx, dy, width, height) =>
						sample.draw(drawCtx, dx, dy, width, height),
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
