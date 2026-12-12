import type {
	StabilizerCorrectionOptions,
	StabilizerService,
} from "@rimecut/api";
import { getActiveGyroMethodCatalog } from "./method-catalog";
import {
	getGyroPoseSession,
	getRollingShutterCorrections,
	getStabilizationCorrection,
	prepareBasicStabilization,
	prepareGyroFrame,
} from "./runtime";
import { resolveGyroProviders, getGyroSessionProviders } from "./pose-sessions";
import { notifyStabilizationUpdated } from "./runtime-services";
import { sampleSourcePose } from "./source-pose-samples";

export const stabilizerService: StabilizerService = {
	sampleSourcePose,
	supportsWorkerPreview: () =>
		resolveGyroProviders().fusion.supportsWorkerPreview?.() ?? true,
	prepare(assetId, mediaAsset, params) {
		return params
			? prepareBasicStabilization(assetId, mediaAsset, {
					...params,
					"gyro.enabled": true,
				})
			: prepareThumbnailSession(assetId, mediaAsset);
	},
	getSourceOrientation(assetId, timestampUs, options) {
		const session = getGyroPoseSession(assetId);
		const providers = getGyroSessionProviders(assetId);
		if (!session || !providers) return undefined;
		return providers.fusion.getSourceOrientation?.(session, timestampUs, {
			readoutTimeMs: options.readoutTimeMs,
		});
	},
	getCorrection(
		assetId,
		timestampUs,
		options: StabilizerCorrectionOptions,
	): [number, number, number, number] | undefined {
		if (!getGyroPoseSession(assetId)) return undefined;
		queueFramePreparation(assetId, timestampUs);
		return getStabilizationCorrection(assetId, timestampUs, options);
	},
	getRollingShutterCorrections(assetId, timestampUs, options) {
		queueFramePreparation(assetId, timestampUs);
		return getRollingShutterCorrections(assetId, timestampUs, options);
	},
};

function queueFramePreparation(assetId: string, timestampUs: number): void {
	void prepareGyroFrame(assetId, timestampUs)
		.then((updated) => {
			if (updated) notifyStabilizationUpdated();
		})
		.catch((error: unknown) => {
			console.warn("[gyro-stabilizer] Frame preparation failed:", error);
		});
}

async function prepareThumbnailSession(
	assetId: string,
	mediaAsset: Readonly<Record<string, unknown>>,
): Promise<void> {
	const catalog = getActiveGyroMethodCatalog(mediaAsset);
	if (catalog.modes.length === 0 || catalog.fusion.length === 0) return;
	if (getGyroPoseSession(assetId)) return;
	const params: Record<string, unknown> = {
		"gyro.enabled": true,
		"gyro.mode": catalog.defaults.mode,
	};
	await prepareBasicStabilization(assetId, mediaAsset, params);
}
