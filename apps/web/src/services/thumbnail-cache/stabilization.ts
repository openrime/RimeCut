import type {
	AssetThumbnailSamplerContext,
	StabilizerService,
} from "@rimecut/api";

type ThumbnailCorrectionRequest = Parameters<
	NonNullable<AssetThumbnailSamplerContext["getStabilizationCorrection"]>
>[0];

export function getThumbnailStabilizationCorrection(
	service: StabilizerService,
	{
		assetId,
		timestampUs,
		sourceDevice,
		targetBasis,
	}: ThumbnailCorrectionRequest,
): readonly [number, number, number, number] | undefined {
	return service.getCorrection(assetId, timestampUs, {
		readoutTimeMs: 0,
		sourceDevice,
		targetBasis,
	});
}
