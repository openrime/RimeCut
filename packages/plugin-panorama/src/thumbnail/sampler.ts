import type {
	AssetThumbnailFrame,
	AssetThumbnailPlan,
	AssetThumbnailPlanContext,
	AssetThumbnailSampleContext,
} from "@rimecut/api";
import {
	getOriginalPanoramaCalibration,
	pickPanoramaThumbnailFrameCount,
	type PanoramaCalibration,
} from "@rimecut/panorama-contract";
import { downsampleToSquare } from "./downsample";
import { panoramaFallbackSample } from "./sampler-fallback";
import {
	checkpoint,
	openThumbnailSource,
	pickSampleTime,
} from "./sample-utils";
import { getStabilizationTargetBasis } from "../scene";
import { resolvePanoramicMetadata } from "../detection";
import { getStitchBaseProvider } from "../stitch-providers";

/** Dual-lens thumbnails reuse the registered compositor provider and owned sources. */

export async function panoramaPlan(
	ctx: AssetThumbnailPlanContext,
): Promise<AssetThumbnailPlan> {
	const source = await openThumbnailSource(ctx);
	try {
		await checkpoint(ctx);
		const canStitch =
			source.trackCount >= 2 &&
			!!ctx.context.renderIndependent &&
			!!getStitchBaseProvider();
		if (source.trackCount >= 2 && !canStitch) {
			throw new Error(
				"[plugin-panorama] dual-lens thumbnails require a registered stitch provider and independent compositor",
			);
		}
		return {
			frameCount: pickPanoramaThumbnailFrameCount(ctx.targetFrameCount),
			frameWidthPx: ctx.frameHeight * (canStitch ? 2 : 1),
			frameAspectRatio: canStitch ? 2 : 1,
			sourceDurationSec: source.durationSec,
		};
	} finally {
		await source.close();
	}
}

export async function* panoramaSample(
	ctx: AssetThumbnailSampleContext,
): AsyncIterable<AssetThumbnailFrame> {
	await checkpoint(ctx);
	await ctx.context.prepareStabilization?.(String(ctx.asset.id), ctx.asset);
	await checkpoint(ctx);
	if (ctx.plan.frameAspectRatio !== 2) {
		yield* panoramaFallbackSample(ctx);
		return;
	}
	yield* sampleWithStitch(ctx);
}

export function getDecodedSampleTime(sample: { timestamp: number }): number {
	if (!Number.isFinite(sample.timestamp))
		throw new Error("[plugin-panorama] decoded thumbnail PTS is missing");
	return sample.timestamp;
}

/** Timeline thumbnails represent the source media, regardless of online edits. */
export function calibrationFor(
	asset: AssetThumbnailSampleContext["asset"],
): PanoramaCalibration | undefined {
	const provider = getStitchBaseProvider();
	if (!provider) return undefined;
	const pano = resolvePanoramicMetadata(asset);
	return provider.createCalibration({
		sourceDevice: pano?.sourceDevice,
		dualLens: getOriginalPanoramaCalibration(asset),
	});
}

export async function renderCalibratedThumbnail({
	ctx,
	front,
	rear,
	timeSecs,
	calibration,
	rearTimeSecs = timeSecs,
}: {
	ctx: AssetThumbnailSampleContext;
	front: OffscreenCanvas;
	rear: OffscreenCanvas;
	timeSecs: number;
	calibration: PanoramaCalibration | undefined;
	rearTimeSecs?: number;
}): Promise<CanvasImageSource | null> {
	const provider = getStitchBaseProvider();
	const render = ctx.context.renderIndependent;
	if (!provider || !render || !calibration) return null;
	await checkpoint(ctx);
	await ctx.context.prepareStabilization?.(
		String(ctx.asset.id),
		ctx.asset,
		Math.round(timeSecs * 1_000_000),
	);
	await checkpoint(ctx);
	const pano = resolvePanoramicMetadata(ctx.asset);
	let correction: readonly [number, number, number, number] | undefined;
	try {
		correction = ctx.context.getStabilizationCorrection?.({
			assetId: String(ctx.asset.id),
			timestampUs: Math.round(timeSecs * 1_000_000),
			sourceDevice: pano?.sourceDevice,
			targetBasis: getStabilizationTargetBasis(
				pano?.sourceDevice,
				getOriginalPanoramaCalibration(ctx.asset),
			),
		});
	} catch (error) {
		console.debug(
			"[plugin-panorama] thumbnail stabilization correction unavailable; rendering uncorrected stitch:",
			error,
		);
	}
	const width = ctx.plan.frameWidthPx;
	const height = ctx.frameHeight;
	const frontId = "thumbnail-front";
	const rearId = "thumbnail-rear";
	const result = provider.buildRenderFrame({
		instanceKey: `thumbnail:${String(ctx.asset.id)}`,
		localTime: timeSecs * 120_000,
		elementLocalTime: timeSecs * 120_000,
		sourceTextureId: frontId,
		sourcePtsUs: Math.round(timeSecs * 1_000_000),
		sourceWidth: front.width,
		sourceHeight: front.height,
		outputWidth: width,
		outputHeight: height,
		auxTextureId: rearId,
		auxTextureSource: rear,
		auxTextureWidth: rear.width,
		auxTextureHeight: rear.height,
		rearPtsUs: Math.round(rearTimeSecs * 1_000_000),
		projection: {
			mode: "erp",
			fov: 360,
			distortion: 0,
			pan: 0,
			tilt: 0,
			roll: 0,
			stabilizationQuaternion: correction ? [...correction] : undefined,
		},
		requestedStitchMode: "direct",
		calibration,
		stabilizationQuaternion: correction ? [...correction] : undefined,
		needsStitch: true,
		hasSecondaryFrame: true,
		debugStitchOnly: false,
	});
	await checkpoint(ctx);
	return render({
		frame: {
			width,
			height,
			clear: { color: [0, 0, 0, 1] },
			time: timeSecs,
			items: [
				{
					type: "layer",
					textureId: frontId,
					transform: {
						centerX: width / 2,
						centerY: height / 2,
						width,
						height,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					effectPassGroups: [],
					mask: null,
					preTransformPasses: result.passes.map((pass) => ({
						shader: pass.shader,
						uniforms: {},
						packedParams: pass.packedParams,
						bindings: {
							calibration: {
								type: "f32_storage" as const,
								data: pass.packedCalibration,
							},
						},
						auxTextureId: pass.auxTextureId,
					})),
				},
			],
		},
		textures: [
			{
				kind: "external",
				id: frontId,
				source: front,
				width: front.width,
				height: front.height,
				contentHash: String(timeSecs),
			},
			{
				kind: "external",
				id: rearId,
				source: rear,
				width: rear.width,
				height: rear.height,
				contentHash: String(rearTimeSecs),
			},
		],
	});
}

async function* sampleWithStitch(
	ctx: AssetThumbnailSampleContext,
): AsyncIterable<AssetThumbnailFrame> {
	const source = await openThumbnailSource(ctx);
	let small0: OffscreenCanvas | undefined;
	let small1: OffscreenCanvas | undefined;
	let releaseInputs: (() => void) | undefined;
	try {
		if (source.trackCount < 2)
			throw new Error(
				"[plugin-panorama] secondary lens disappeared while sampling",
			);
		const calibration = calibrationFor(ctx.asset);
		if (!calibration)
			throw new Error(
				"[plugin-panorama] thumbnail calibration provider unavailable",
			);
		const inputSquare = 512;
		releaseInputs = ctx.context.reservePixelBytes?.(
			2 * inputSquare * inputSquare * 4,
		);
		small0 = new OffscreenCanvas(inputSquare, inputSquare);
		small1 = new OffscreenCanvas(inputSquare, inputSquare);
		const indices =
			ctx.sampleIndices ??
			Array.from({ length: ctx.plan.frameCount }, (_, i) => i);
		for (const i of indices) {
			await checkpoint(ctx);
			const t = pickSampleTime({
				index: i,
				count: ctx.plan.frameCount,
				durationSec: ctx.plan.sourceDurationSec,
			});
			let thumbnail: CanvasImageSource | null = null;
			let closed = false;
			const close = () => {
				if (closed) return;
				closed = true;
				if (
					thumbnail &&
					"close" in thumbnail &&
					typeof thumbnail.close === "function"
				)
					thumbnail.close();
			};
			try {
				// Complete and release the full-size front frame before acquiring rear.
				const timeSecs = await downsampleLens(0, small0);
				await checkpoint(ctx);
				const rearTimeSecs = await downsampleLens(1, small1);
				thumbnail = await renderCalibratedThumbnail({
					ctx,
					front: small0,
					rear: small1,
					timeSecs,
					calibration,
					rearTimeSecs,
				});
				await checkpoint(ctx);
				if (!thumbnail)
					throw new Error(
						"[plugin-panorama] independent thumbnail compositor returned no pixels",
					);
				const image = thumbnail;
				yield {
					frameIndex: i,
					paint: (drawCtx, dx, dy, width, height) =>
						drawCtx.drawImage(image, dx, dy, width, height),
					close,
				};
			} finally {
				close();
			}

			async function downsampleLens(track: number, canvas: OffscreenCanvas) {
				const sample = await source.getSample(track, t);
				if (!sample)
					throw new Error(`[plugin-panorama] missing lens frame at ${t}s`);
				try {
					await checkpoint(ctx);
					downsampleToSquare({ sample, size: inputSquare, canvas });
					return getDecodedSampleTime(sample);
				} finally {
					sample.close();
				}
			}
		}
	} finally {
		try {
			await source.close();
		} finally {
			for (const canvas of [small0, small1]) {
				if (!canvas) continue;
				canvas.width = 0;
				canvas.height = 0;
			}
			releaseInputs?.();
		}
	}
}
