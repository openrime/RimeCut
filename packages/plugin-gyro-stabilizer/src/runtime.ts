import type {
	RollingShutterCorrectionOptions,
	StabilizerCorrectionOptions,
} from "@rimecut/api/plugin";
import type { GyroStabilizerRuntimeParams } from "@rimecut/gyro-contract";
import type { RimeCutFeatureModule } from "@rimecut/api";
import { stabilizerService } from "./stabilizer-service";
import { setGyroFeatureServices } from "./runtime-services";
import { getActiveGyroMethodCatalog } from "./method-catalog";
import {
	getGyroPoseSession,
	getGyroSessionProviders,
	releaseAllGyroSessions,
	releaseGyroSession,
	resolveGyroProviders,
	prepareGyroPoseSession,
} from "./pose-sessions";
import {
	applyGyroSessionParams,
	buildParams,
	hasAppliedGyroParams,
	markGyroParamsApplied,
} from "./scene";
import {
	STABILIZER_SHADER_ID,
	STABILIZER_WGSL_SOURCE,
} from "./stabilizer-shader";

export type StabilizationQuaternion = [number, number, number, number];

export { getGyroPoseSession, releaseGyroSession, releaseAllGyroSessions };
export { sampleSourcePose } from "./source-pose-samples";

// The Worker must initialize the same module instance used by frame preparation.
const workerFeature: RimeCutFeatureModule = {
	id: "gyro-stabilizer",
	name: "Gyro Stabilizer",
	init: setGyroFeatureServices,
	getProviders: () => [
		{
			providerId: "org.rimecut.gyro-stabilizer",
			capability: "feature.video.stabilization/v1",
			implementation: stabilizerService,
			source: "manifest",
		},
	],
	getHandlers: () => [],
};

export default workerFeature;

const pendingFramePreparations = new Map<string, Promise<boolean>>();

export { setGyroSessionProviders } from "./pose-sessions";
export type { GyroProviderPair } from "./pose-sessions";

export { buildParams, buildStabilizationPass } from "./scene";
export function getStabilizerShaders() {
	return [
		{
			id: STABILIZER_SHADER_ID,
			wgslSource: STABILIZER_WGSL_SOURCE,
			requiresStorage: true,
		},
	];
}

/**
 * Prepare (or re-prepare) stabilization for one asset through the provider
 * session path: create the pose session on first sight, then apply the
 * element's gyro parameters through `fusion.updateParams`.
 * `sourceAssetId` addresses telemetry storage when `assetId` is an independent
 * consumer/session namespace. Provider sessions remain independently owned.
 */
export async function prepareBasicStabilization(
	assetId: string,
	mediaAsset: Readonly<Record<string, unknown>>,
	params: Readonly<Record<string, unknown>>,
	options: { readonly sourceAssetId?: string } = {},
): Promise<void> {
	if (params["gyro.enabled"] !== true) return;
	const providers = resolveGyroProviders();
	const catalog = getActiveGyroMethodCatalog(mediaAsset);
	if (catalog.modes.length === 0 || catalog.fusion.length === 0) return;

	// Resolve the pair first: project provider locks can flip the resolver
	// away from the pair whose catalog was activated at feature init, and
	// buildParams derives its method defaults from the active catalog.
	const stabilizerParams = buildParams(
		params as Record<string, unknown>,
		mediaAsset as Record<string, unknown>,
	);

	const isPanoramic = !!mediaAsset.panoramic;
	let initializedWithParams = false;
	await prepareGyroPoseSession(
		assetId,
		providers,
		async () => {
			const created = await providers.fusion.integrate(
				{
					assetId: options.sourceAssetId ?? assetId,
					sourceInfo: mediaAsset.gyro as Readonly<Record<string, unknown>>,
				},
				{
					method: stabilizerParams.fusionMethod,
					gravityAssist: stabilizerParams.gravityAssist,
				},
			);
			try {
				await providers.fusion.updateParams(
					created,
					stabilizerParams,
					isPanoramic,
				);
				initializedWithParams = true;
				return created;
			} catch (error) {
				providers.fusion.release(created);
				throw error;
			}
		},
		() => {
			markGyroParamsApplied(assetId, stabilizerParams);
		},
	);
	const session = getGyroPoseSession(assetId);
	const sessionProviders = getGyroSessionProviders(assetId);
	if (
		!session ||
		sessionProviders?.fusion !== providers.fusion ||
		sessionProviders.filter !== providers.filter
	)
		return;
	if (initializedWithParams) {
		return;
	}
	if (!hasAppliedGyroParams(assetId, stabilizerParams)) {
		await applyGyroSessionParams(
			assetId,
			session,
			sessionProviders,
			stabilizerParams,
			isPanoramic,
		);
	}
}

export async function prepareGyroFrame(
	assetId: string,
	timestampUs: number,
): Promise<boolean> {
	const existing = pendingFramePreparations.get(assetId);
	if (existing) {
		await existing;
		return false;
	}
	const session = getGyroPoseSession(assetId);
	const providers = getGyroSessionProviders(assetId);
	if (!session || !providers?.fusion.prepareFrame) return false;
	const preparation = providers.fusion.prepareFrame(session, timestampUs);
	pendingFramePreparations.set(assetId, preparation);
	try {
		return await preparation;
	} finally {
		if (pendingFramePreparations.get(assetId) === preparation) {
			pendingFramePreparations.delete(assetId);
		}
	}
}

/** Re-apply smoothing parameters through the filter provider. */
export async function smoothGyroSession(
	assetId: string,
	params: GyroStabilizerRuntimeParams,
): Promise<void> {
	const session = getGyroPoseSession(assetId);
	const providers = getGyroSessionProviders(assetId);
	if (!session || !providers) return;
	await providers.filter.smooth(session, {
		method: params.smoothingMethod,
		params: new Float64Array([params.smoothness]),
	});
}

function normalizeQuaternion(
	quaternion: readonly [number, number, number, number],
): StabilizationQuaternion {
	const norm = Math.hypot(
		quaternion[0],
		quaternion[1],
		quaternion[2],
		quaternion[3],
	);
	if (!Number.isFinite(norm) || norm === 0) {
		throw new Error("gyro-stabilizer: invalid quaternion basis");
	}
	return [
		quaternion[0] / norm,
		quaternion[1] / norm,
		quaternion[2] / norm,
		quaternion[3] / norm,
	];
}

function conjugateQuaternionBasis(
	quaternion: readonly [number, number, number, number],
	basis: readonly [number, number, number, number],
): StabilizationQuaternion {
	const multiply = (
		left: readonly [number, number, number, number],
		right: readonly [number, number, number, number],
	): StabilizationQuaternion => [
		left[0] * right[0] -
			left[1] * right[1] -
			left[2] * right[2] -
			left[3] * right[3],
		left[0] * right[1] +
			left[1] * right[0] +
			left[2] * right[3] -
			left[3] * right[2],
		left[0] * right[2] -
			left[1] * right[3] +
			left[2] * right[0] +
			left[3] * right[1],
		left[0] * right[3] +
			left[1] * right[2] -
			left[2] * right[1] +
			left[3] * right[0],
	];
	const normalizedBasis = normalizeQuaternion(basis);
	return normalizeQuaternion(
		multiply(multiply(normalizedBasis, quaternion), [
			normalizedBasis[0],
			-normalizedBasis[1],
			-normalizedBasis[2],
			-normalizedBasis[3],
		]),
	);
}

function resolveTargetBasis(
	options: StabilizerCorrectionOptions,
): readonly [number, number, number, number] | undefined {
	return (
		options.targetBasis ??
		(options.sourceDevice === "dji" ? ([0, 0, 1, 0] as const) : undefined)
	);
}

export function getStabilizationCorrection(
	assetId: string,
	timestampUs: number,
	options: StabilizerCorrectionOptions,
): StabilizationQuaternion | undefined {
	const session = getGyroPoseSession(assetId);
	const providers = getGyroSessionProviders(assetId);
	if (!session || !providers) return undefined;
	try {
		const quaternion = providers.fusion.getCorrection(session, timestampUs, {
			readoutTimeMs: options.readoutTimeMs,
		});
		if (!quaternion) return undefined;
		const targetBasis = resolveTargetBasis(options);
		return targetBasis
			? conjugateQuaternionBasis(quaternion, targetBasis)
			: [...quaternion];
	} catch {
		return undefined;
	}
}

export function getRollingShutterCorrections(
	assetId: string,
	timestampUs: number,
	options: RollingShutterCorrectionOptions,
): number[] | undefined {
	const session = getGyroPoseSession(assetId);
	const providers = getGyroSessionProviders(assetId);
	if (!session || !providers) return undefined;
	try {
		const values = providers.fusion.getRollingShutterCorrections(
			session,
			timestampUs,
			{
				readoutTimeMs: options.readoutTimeMs,
				direction: options.direction,
				sampleCount: options.sampleCount,
				target: options.target,
			},
		);
		if (!values || values.length < 4) return undefined;
		const targetBasis = resolveTargetBasis(options);
		if (!targetBasis) return [...values];
		const corrected: number[] = [];
		for (let index = 0; index + 3 < values.length; index += 4) {
			corrected.push(
				...conjugateQuaternionBasis(
					[
						values[index],
						values[index + 1],
						values[index + 2],
						values[index + 3],
					],
					targetBasis,
				),
			);
		}
		return corrected;
	} catch {
		return undefined;
	}
}
