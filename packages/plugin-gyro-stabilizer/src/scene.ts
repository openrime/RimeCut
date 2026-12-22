import type {
	GyroPoseSession,
	GyroStabilizerRuntimeParams,
} from "@rimecut/gyro-contract";
import type {
	FrameReadoutDirection,
	GyroMetadata,
} from "@rimecut/gyro-engine-wasm";
import { packStabilizerParams } from "@rimecut/gyro-engine-wasm";
import { STABILIZER_SHADER_ID } from "./stabilizer-shader";
import {
	getActiveGyroMethodCatalog,
	resolveAvailableGyroSelection,
} from "./method-catalog";
import {
	getGyroPoseSession,
	getGyroSessionProviders,
	onGyroSessionReset,
	type GyroProviderPair,
} from "./pose-sessions";
import { prepareBasicStabilization, prepareGyroFrame } from "./runtime";
import { notifyStabilizationUpdated } from "./runtime-services";

const pendingInits = new Set<string>();

const paramFingerprints = new Map<string, string>();
const inFlightParamUpdates = new Map<
	string,
	{
		readonly session: GyroPoseSession;
		readonly fingerprint: string;
		readonly generation: number;
		readonly promise: Promise<void>;
	}
>();
const paramUpdateGenerations = new Map<string, number>();
const frameCache = new Map<
	string,
	{ ts: number; pass: Array<Record<string, unknown>> }
>();

function clearGyroSceneCache(assetId?: string): void {
	if (assetId === undefined) {
		pendingInits.clear();
		paramFingerprints.clear();
		inFlightParamUpdates.clear();
		paramUpdateGenerations.clear();
		frameCache.clear();
		return;
	}
	pendingInits.delete(assetId);
	paramFingerprints.delete(assetId);
	inFlightParamUpdates.delete(assetId);
	paramUpdateGenerations.set(
		assetId,
		(paramUpdateGenerations.get(assetId) ?? 0) + 1,
	);
	frameCache.delete(assetId);
}

let subscribedSessionReset = false;
function ensureSessionResetSubscription(): void {
	if (subscribedSessionReset) return;
	subscribedSessionReset = true;
	onGyroSessionReset(clearGyroSceneCache);
}

export function markGyroParamsApplied(
	assetId: string,
	params: GyroStabilizerRuntimeParams,
): void {
	ensureSessionResetSubscription();
	paramFingerprints.set(assetId, runtimeParamFingerprint(params));
	frameCache.delete(assetId);
}

export function hasAppliedGyroParams(
	assetId: string,
	params: GyroStabilizerRuntimeParams,
): boolean {
	return paramFingerprints.get(assetId) === runtimeParamFingerprint(params);
}

export function applyGyroSessionParams(
	assetId: string,
	session: GyroPoseSession,
	providers: GyroProviderPair,
	params: GyroStabilizerRuntimeParams,
	isPanoramic: boolean,
): void | Promise<void> {
	ensureSessionResetSubscription();
	const fingerprint = runtimeParamFingerprint(params);
	if (paramFingerprints.get(assetId) === fingerprint) return;
	const inFlight = inFlightParamUpdates.get(assetId);
	if (inFlight?.session === session && inFlight.fingerprint === fingerprint) {
		return inFlight.promise;
	}
	const generation = (paramUpdateGenerations.get(assetId) ?? 0) + 1;
	paramUpdateGenerations.set(assetId, generation);
	frameCache.delete(assetId);
	let result: void | Promise<void>;
	try {
		result = providers.fusion.updateParams(session, params, isPanoramic);
	} catch (error) {
		if (paramUpdateGenerations.get(assetId) === generation) {
			paramFingerprints.delete(assetId);
		}
		throw error;
	}
	if (!(result instanceof Promise)) {
		if (
			paramUpdateGenerations.get(assetId) === generation &&
			getGyroPoseSession(assetId) === session
		) {
			paramFingerprints.set(assetId, fingerprint);
			frameCache.delete(assetId);
		}
		return;
	}
	// invalidated while awaiting -> allow subsequent renders to retry.
	paramFingerprints.delete(assetId);
	const tracked = result
		.then(() => {
			if (
				paramUpdateGenerations.get(assetId) === generation &&
				getGyroPoseSession(assetId) === session
			) {
				paramFingerprints.set(assetId, fingerprint);
				frameCache.delete(assetId);
			}
		})
		.finally(() => {
			if (inFlightParamUpdates.get(assetId)?.generation === generation) {
				inFlightParamUpdates.delete(assetId);
			}
		});
	inFlightParamUpdates.set(assetId, {
		session,
		fingerprint,
		generation,
		promise: tracked,
	});
	return tracked;
}

function runtimeParamFingerprint(params: GyroStabilizerRuntimeParams): string {
	return `${params.mode}|${params.fusionMethod}|${params.gravityAssist}|${params.smoothingMethod}|${params.smoothness}|${params.perAxis}|${params.smoothnessPitch}|${params.smoothnessYaw}|${params.smoothnessRoll}|${params.horizonLock}|${params.horizonRoll}|${params.fixedRoll}|${params.fixedPitch}|${params.fixedYaw}|${params.fov}|${params.fixedView}|${params.framingPreview}|${params.lensCorrectionAmount}|${params.rollingShutterEnabled}|${params.frameReadoutTime}|${params.frameReadoutDirection}|${params.syncOffset}|${params.syncDriftPpm}|${params.dumpDebug}|${params.liveviewLimitPitch}|${params.liveviewLimitYaw}|${params.liveviewLimitRoll}|${params.panoramic}|${params.width}|${params.height}|${params.fps}|${params.duration}`;
}

export function gyroParamFingerprint(
	params: Record<string, unknown>,
	mediaAsset: Record<string, unknown>,
): string {
	return runtimeParamFingerprint(buildParams(params, mediaAsset));
}

export function buildParams(
	params: Record<string, unknown>,
	mediaAsset: Record<string, unknown>,
): GyroStabilizerRuntimeParams {
	const gyro = mediaAsset.gyro as GyroMetadata | undefined;
	const catalog = getActiveGyroMethodCatalog(mediaAsset);
	const requestedMode = params["gyro.mode"] ?? catalog.defaults.mode;
	const causal = requestedMode === "online" || requestedMode === "semi-online";
	const selection = resolveAvailableGyroSelection(
		{
			mode: requestedMode,
			fusion: causal
				? params["gyro.onlineFusionMethod"]
				: params["gyro.fusionMethod"],
			smoothing: causal
				? params["gyro.onlineSmoothingMethod"]
				: params["gyro.smoothingMethod"],
			panoramic: !!mediaAsset.panoramic,
		},
		mediaAsset,
	);
	const fusion = catalog.fusion.find(
		(method) => method.id === selection.fusion,
	);
	const smoothing = catalog.smoothing.find(
		(method) => method.id === selection.smoothing,
	);
	if (!fusion || !smoothing) {
		throw new Error("gyro provider catalog defaults are invalid");
	}
	const fixedView =
		selection.mode === "offline" &&
		!mediaAsset.panoramic &&
		params["gyro.fixedView"] === true &&
		gyro?.lensProfile &&
		smoothing.fixedViewMethod
			? catalog.smoothing.find(
					(method) =>
						method.id === smoothing.fixedViewMethod &&
						method.modes.includes("offline"),
				)
			: undefined;
	const smoothness =
		(causal
			? (params["gyro.onlineSmoothness"] as number | undefined)
			: (params["gyro.smoothness"] as number | undefined)) ?? 1.0;
	const configuredReadoutTime =
		(params["gyro.frameReadoutTime"] as number) ?? -1;
	const frameReadoutTime =
		configuredReadoutTime >= 0
			? configuredReadoutTime
			: (gyro?.frameReadoutTime ?? 0);
	const configuredDirection = params["gyro.frameReadoutDirection"] as
		| FrameReadoutDirection
		| "auto"
		| undefined;
	const frameReadoutDirection: FrameReadoutDirection =
		configuredDirection && configuredDirection !== "auto"
			? configuredDirection
			: (gyro?.frameReadoutDirection ?? "top-to-bottom");
	return {
		mode: selection.mode,
		fusionMethod: fusion.wasmMethod,
		gravityAssist:
			fusion.gravityAssist &&
			((causal
				? (params["gyro.onlineGravityAssist"] as boolean | undefined)
				: (params["gyro.gravityAssist"] as boolean | undefined)) ??
				true),
		smoothingMethod: (fixedView ?? smoothing).wasmMethod,
		fixedView: Boolean(fixedView),
		framingPreview: !causal && params["gyro.framingPreview"] === true,
		panoramic: !!mediaAsset.panoramic,
		smoothness,
		perAxis: (params["gyro.perAxis"] as boolean) ?? false,
		smoothnessPitch: (params["gyro.smoothnessPitch"] as number) ?? 0.5,
		smoothnessYaw: (params["gyro.smoothnessYaw"] as number) ?? 0.5,
		smoothnessRoll: (params["gyro.smoothnessRoll"] as number) ?? 0.5,
		horizonLock:
			(causal
				? (params["gyro.onlineHorizonLock"] as number | undefined)
				: (params["gyro.horizonLock"] as number | undefined)) ?? 100,
		horizonRoll:
			(causal
				? (params["gyro.onlineHorizonRoll"] as number | undefined)
				: (params["gyro.horizonRoll"] as number | undefined)) ?? 0,
		fixedRoll: (params["gyro.fixedRoll"] as number) ?? 0,
		fixedPitch: (params["gyro.fixedPitch"] as number) ?? 0,
		fixedYaw: (params["gyro.fixedYaw"] as number) ?? 0,
		fov: (params["gyro.fov"] as number) ?? 1.0,
		lensCorrectionAmount:
			(params["gyro.lensCorrectionAmount"] as number | undefined) ??
			(fixedView ? 0 : 1),
		width: mediaAsset.width as number,
		height: mediaAsset.height as number,
		fps: (mediaAsset.fps as number) ?? 30,
		duration: mediaAsset.duration as number,
		rollingShutterEnabled:
			(params["gyro.rollingShutterEnabled"] as boolean) ?? frameReadoutTime > 0,
		frameReadoutTime,
		frameReadoutDirection,
		syncOffset:
			(causal
				? (params["gyro.onlineSyncOffset"] as number | undefined)
				: (params["gyro.syncOffset"] as number | undefined)) ??
			gyro?.defaultSyncOffsetMs ??
			0,
		syncDriftPpm: causal
			? 0
			: (params["gyro.syncDriftPpm"] as number | undefined),
		dumpDebug: (params["gyro.dumpDebug"] as boolean) ?? false,
		liveviewLimitPitch: (params["gyro.liveviewLimitPitch"] as number) ?? 5,
		liveviewLimitYaw: (params["gyro.liveviewLimitYaw"] as number) ?? 5,
		liveviewLimitRoll: (params["gyro.liveviewLimitRoll"] as number) ?? 3,
	};
}

export function buildStabilizationPass(ctx: {
	params: Record<string, unknown>;
	mediaAsset: Record<string, unknown>;
}): Record<string, unknown> {
	const { params, mediaAsset } = ctx;

	const gyro = mediaAsset?.gyro as GyroMetadata | undefined;
	const catalog = getActiveGyroMethodCatalog(mediaAsset);
	if (!params["gyro.enabled"] || catalog.fusion.length === 0) {
		return {};
	}

	const assetId = mediaAsset?.id as string | undefined;
	if (!assetId || !gyro) return {};

	const isPanoramic = !!mediaAsset.panoramic;
	ensureSessionResetSubscription();
	const session = getGyroPoseSession(assetId);
	const providers = getGyroSessionProviders(assetId);

	// Session is created by `prepareBasicStabilization` (Worker + main share
	// this path); when the render pass runs before prepare completed, the
	// pass is empty for this frame and the next frame picks it up.
	if (session && providers) {
		const stabilizerParams = buildParams(params, mediaAsset);
		const fingerprint = runtimeParamFingerprint(stabilizerParams);
		if (paramFingerprints.get(assetId) !== fingerprint) {
			try {
				const update = applyGyroSessionParams(
					assetId,
					session,
					providers,
					stabilizerParams,
					isPanoramic,
				);
				if (update instanceof Promise) {
					void update
						.then(() => {
							notifyStabilizationUpdated();
						})
						.catch((error: unknown) => {
							console.warn("[gyro-stabilizer] Parameter update failed:", error);
						});
				}
			} catch (error) {
				console.warn("[gyro-stabilizer] Parameter update failed:", error);
			}
		}
	} else if (!pendingInits.has(assetId)) {
		// First frame after enable: schedule the async prepare so the next
		// frame has a live session (mirrors the legacy lazy-init contract).
		pendingInits.add(assetId);
		prepareBasicStabilization(assetId, mediaAsset, params)
			.then(notifyStabilizationUpdated)
			.catch((err: unknown) => {
				console.warn("[gyro-stabilizer] Engine init failed:", err);
			})
			.finally(() => pendingInits.delete(assetId));
	}

	if (isPanoramic) {
		// INVARIANT: panoramic video MUST NOT run compute_transforms().
		// Lens distortion is owned by the panorama plugin's forward projection.
		// The stabilizer only provides correction quaternions via getCorrection.
		return {};
	}

	return {
		preTransformPassResolver: ({
			localTime,
			sourcePtsUs,
		}: {
			localTime: number;
			sourcePtsUs?: number;
		}) => {
			const liveSession: GyroPoseSession | undefined =
				getGyroPoseSession(assetId);
			const liveProviders = getGyroSessionProviders(assetId);
			if (!liveSession || !liveProviders) return [];

			const TICKS_PER_SECOND = 120_000;
			const timestampUs = Math.round(
				sourcePtsUs ?? (localTime / TICKS_PER_SECOND) * 1_000_000,
			);
			void prepareGyroFrame(assetId, timestampUs)
				.then((updated) => {
					if (!updated) return;
					frameCache.delete(assetId);
					notifyStabilizationUpdated();
				})
				.catch((error: unknown) => {
					frameCache.delete(assetId);
					console.warn("[gyro-stabilizer] Frame preparation failed:", error);
				});

			const cached = frameCache.get(assetId);
			if (cached && cached.ts === timestampUs) {
				return cached.pass;
			}

			try {
				const frameData = liveProviders.fusion.getFrameTransform(
					liveSession,
					timestampUs,
				);
				if (!frameData || frameData.length < 25) return [];

				const packed = packStabilizerParams(frameData);
				const pass = [
					{
						shader: STABILIZER_SHADER_ID,
						uniforms: {},
						packedParams: packed,
						bindings: {
							matrices: {
								type: "f32_storage" as const,
								data: Array.from(frameData.slice(16)),
							},
						},
					},
				];
				frameCache.set(assetId, { ts: timestampUs, pass });
				return pass;
			} catch {
				return [];
			}
		},
	};
}
