import type {
	CapabilityMap as _CapabilityMap,
	SourceOrientationFrame,
} from "@rimecut/api";
type _CapabilityMapAnchor = _CapabilityMap;
/**
 * `@rimecut/gyro-contract` — capability contracts for gyro stabilization
 * (docs/rimecut-refactor.md §5.1, §6.3, §14.1.4). Owned by neither the
 * framework nor a provider so that `plugin-gyro-stabilizer` and every
 * `provider-gyro-*` package depend on this crate only, keeping the
 * workspace graph free of framework ↔ provider cycles.
 *
 * Phase 0.3 splits gyro stabilization into two orthogonal,
 * independently-declarable capabilities:
 *
 *   - `compute.gyro.fusion/v1` — ingest raw IMU (and/or quaternion) samples
 *     for an asset and integrate them into an internal pose sequence.
 *   - `compute.gyro.filter/v1` — smooth an already-integrated pose sequence
 *     using a chosen filter method.
 *
 * A single package MAY provide both capabilities (as `provider-gyro` does
 * through the built-in wasm engine) but its manifest MUST list each entry
 * separately. Consumers correlate a fusion result with a filter run by the
 * shared `assetId` — Phase 0 does not yet introduce a cross-provider
 * handle. The rendered correction is still fetched via the existing
 * existing `StabilizerService` in `@rimecut/api`, which internally
 * reaches into the same wasm engine after fusion + filter have prepared
 * the state.
 *
 * Phase 0 keeps the plugin id `gyro-stabilizer`; provider entries use the
 * reverse-DNS id `org.rimecut.gyro` reserved for the initial `provider-gyro`
 * extraction (docs §14.2.3).
 */
export type GyroProcessingMode = "offline" | "online" | "semi-online";

export interface GyroFusionMethodDescriptor {
	readonly id: string;
	readonly label: string;
	readonly wasmMethod: number;
	readonly modes: readonly GyroProcessingMode[];
	readonly gravityAssist: boolean;
	readonly gravityAssistModes?: readonly GyroProcessingMode[];
}

export interface GyroSmoothingMethodDescriptor {
	readonly fixedViewMethod?: string;
	/** Provider-selected retained-view ratios for this asset, in UI order. */
	readonly fixedViewFraming?: {
		readonly defaultFov: number;
		readonly presets: readonly number[];
	};
	readonly id: string;
	readonly label: string;
	readonly wasmMethod: number;
	readonly modes: readonly GyroProcessingMode[];
	readonly controls?: readonly (
		| "perAxis"
		| "horizon"
		| "fixed"
		| "liveviewLimits"
	)[];
	readonly scope: "all" | "flat" | "panorama";
}

export interface GyroMethodCatalog {
	readonly modes: readonly GyroProcessingMode[];
	readonly fusion: readonly GyroFusionMethodDescriptor[];
	readonly smoothing: readonly GyroSmoothingMethodDescriptor[];
	readonly defaults: {
		readonly mode: GyroProcessingMode;
		readonly fusion: string;
		readonly smoothing: string;
		readonly panoramaSmoothing: string;
		readonly byMode?: Readonly<
			Partial<
				Record<
					GyroProcessingMode,
					{
						readonly fusion: string;
						readonly smoothing: string;
						readonly panoramaSmoothing: string;
					}
				>
			>
		>;
	};
	/** Optional provider hook to specialize the catalog for a media asset. */
	readonly resolveForAsset?: (
		asset: Readonly<Record<string, unknown>>,
	) => GyroMethodCatalog;
	/** Optional provider hook to customize selection resolution. */
	readonly resolveSelection?: (
		catalog: GyroMethodCatalog,
		input: GyroMethodSelectionInput,
	) => GyroMethodSelection;
	/** Optional provider hook to customize selection transitions. */
	readonly transitionSelection?: (
		input: GyroMethodTransitionInput,
	) => GyroMethodTransitionResult;
}

export const PUBLIC_GYRO_METHOD_CATALOG: GyroMethodCatalog = {
	modes: ["offline"],
	fusion: [
		{
			id: "gyro",
			label: "plugin.gyro-stabilizer.fusion.gyro",
			wasmMethod: 1,
			modes: ["offline"],
			gravityAssist: false,
		},
	],
	smoothing: [
		{
			id: "frameIir",
			label: "plugin.gyro-stabilizer.smoothing.frame_iir",
			wasmMethod: 10,
			modes: ["offline"],
			scope: "all",
		},
		{
			id: "fixed",
			controls: ["fixed"],
			label: "plugin.gyro-stabilizer.smoothing.fixed",
			wasmMethod: 3,
			modes: ["offline"],
			scope: "all",
		},
	],
	defaults: {
		mode: "offline",
		fusion: "gyro",
		smoothing: "frameIir",
		panoramaSmoothing: "frameIir",
	},
};

export interface GyroMethodSelectionInput {
	readonly mode?: unknown;
	readonly fusion?: unknown;
	readonly smoothing?: unknown;
	readonly panoramic: boolean;
}

export interface GyroMethodSelection {
	readonly mode: GyroProcessingMode;
	readonly fusion: string;
	readonly smoothing: string;
}

export interface GyroMethodTransitionInput {
	readonly currentFusion: string;
	readonly currentSmoothing: string;
	readonly targetField: "fusion" | "smoothing";
	readonly nextValue: string;
	readonly defaultFusion: string;
	readonly defaultSmoothing: string;
}

export interface GyroMethodTransitionResult {
	readonly fusion: string;
	readonly smoothing: string;
}

/**
 * Pure atomic selection state machine.
 * Delegates to provider transition hook when available; falls back to single-field update.
 */
export function transitionGyroMethodSelection(
	input: GyroMethodTransitionInput,
	catalog?: GyroMethodCatalog,
): GyroMethodTransitionResult {
	if (catalog?.transitionSelection) {
		return catalog.transitionSelection(input);
	}
	if (input.targetField === "fusion") {
		return {
			fusion: input.nextValue,
			smoothing: input.currentSmoothing,
		};
	}
	return {
		fusion: input.currentFusion,
		smoothing: input.nextValue,
	};
}

export function findGyroFusionMethod(
	catalog: GyroMethodCatalog,
	id: unknown,
): GyroFusionMethodDescriptor | undefined {
	return typeof id === "string"
		? catalog.fusion.find((method) => method.id === id)
		: undefined;
}

export function findGyroSmoothingMethod(
	catalog: GyroMethodCatalog,
	id: unknown,
): GyroSmoothingMethodDescriptor | undefined {
	return typeof id === "string"
		? catalog.smoothing.find((method) => method.id === id)
		: undefined;
}

export function resolveGyroMethodSelection(
	catalog: GyroMethodCatalog,
	input: GyroMethodSelectionInput,
): GyroMethodSelection {
	if (catalog.resolveSelection) {
		return catalog.resolveSelection(catalog, input);
	}
	const requestedMode =
		typeof input.mode === "string" &&
		catalog.modes.includes(input.mode as GyroProcessingMode)
			? (input.mode as GyroProcessingMode)
			: catalog.defaults.mode;

	const fusionMethods = catalog.fusion.filter((method) =>
		method.modes.includes(requestedMode),
	);
	const smoothingMethods = catalog.smoothing.filter(
		(method) =>
			method.modes.includes(requestedMode) &&
			(method.scope === "all" ||
				(input.panoramic
					? method.scope === "panorama"
					: method.scope === "flat")),
	);

	const fusion = fusionMethods.find((method) => method.id === input.fusion);
	const smoothing = smoothingMethods.find(
		(method) => method.id === input.smoothing,
	);
	const modeDefaults = catalog.defaults.byMode?.[requestedMode];
	const defaultFusionId = modeDefaults?.fusion ?? catalog.defaults.fusion;
	const defaultSmoothingId = input.panoramic
		? (modeDefaults?.panoramaSmoothing ?? catalog.defaults.panoramaSmoothing)
		: (modeDefaults?.smoothing ?? catalog.defaults.smoothing);
	return {
		mode: requestedMode,
		fusion:
			fusion?.id ??
			fusionMethods.find((method) => method.id === defaultFusionId)?.id ??
			fusionMethods[0]?.id ??
			defaultFusionId,
		smoothing:
			smoothing?.id ??
			smoothingMethods.find((method) => method.id === defaultSmoothingId)?.id ??
			smoothingMethods[0]?.id ??
			defaultSmoothingId,
	};
}

/**
 * Input to a fusion provider.
 *
 * Sample data is not passed inline — providers fetch it from a bound store
 * keyed by `assetId` (the built-in provider reads from
 * `@rimecut/media-telemetry`). `sourceInfo` is an opaque metadata blob whose
 * shape is negotiated between the framework and its provider set; the
 * built-in provider expects the local `GyroMetadata` shape from
 * `@rimecut/gyro-engine-wasm` (hasImu, hasQuaternions, calibration,
 * orientation, etc.). Tightening `sourceInfo` into a versioned schema is a
 * follow-up once at least two Rust implementations exist
 * (docs/rimecut-refactor.md §4.4.5).
 */
export interface GyroFusionInput {
	readonly assetId: string;
	readonly sourceInfo: Readonly<Record<string, unknown>>;
}

/** Numeric fusion selector from the active provider's method catalog. */
export interface GyroFusionOptions {
	readonly method: number;
	readonly gravityAssist: boolean;
}

/**
 * Provider-owned pose session handle returned by `integrate()`.
 *
 * The handle is opaque to the framework: it identifies one integrated pose
 * sequence for one asset and carries every read surface the framework needs
 * after integration (correction quaternion, rolling-shutter corrections,
 * 2D frame transform, parameter re-integration, sync estimation). Providers
 * MUST NOT keep process-global mutable state keyed by `assetId`; session
 * lifetime is caller-scoped: the framework owns
 * `integrate → use → release` and a session that has been released is dead.
 *
 * Consumers treat the payload as `unknown`; only the provider that created
 * a session may interpret it.
 */
export interface GyroPoseSession {
	/** Identifies the (assetId, integrate call) that produced this session. */
	readonly id: string;
	readonly assetId: string;
	/** Source quaternion basis; absent when the producer's frame is unknown. */
	readonly sourceFrame?: SourceOrientationFrame;
	/** Provider-owned payload. Opaque to the framework. */
	readonly payload: unknown;
}

/**
 * Corrected camera orientation for one frame, as a quaternion `[w, x, y, z]`.
 * `undefined` when the provider has no smoothed pose at that timestamp.
 */
export type GyroCorrectionQuaternion = readonly [
	number,
	number,
	number,
	number,
];

/** Options shared by correction and rolling-shutter reads. */
export interface GyroCorrectionOptions {
	readonly readoutTimeMs: number;
	/** Rolling-shutter exposure time at the frame, in milliseconds. */
	readonly exposureTimeMs?: number;
	/** Basis re-conjugation for device-specific sensor mounting. */
	readonly targetBasis?: readonly [number, number, number, number];
}

export interface GyroRollingShutterOptions extends GyroCorrectionOptions {
	readonly direction: number;
	readonly sampleCount: number;
	/** Output pose used by every source-row correction. Defaults to `smoothed`. */
	readonly target?: "smoothed" | "frame-center";
}

/**
 * Provider-packed stabilizer parameters. The framework translates its
 * project-level `gyro.*` element params into this numeric form through the
 * provider's method catalog; providers document their own packing
 * convention.
 */
export interface GyroStabilizerRuntimeParams {
	readonly mode: GyroProcessingMode;
	readonly fusionMethod: number;
	readonly gravityAssist: boolean;
	readonly smoothingMethod: number;
	readonly panoramic?: boolean;
	readonly smoothness: number;
	readonly perAxis: boolean;
	readonly smoothnessPitch: number;
	readonly smoothnessYaw: number;
	readonly smoothnessRoll: number;
	readonly horizonLock: number;
	readonly horizonRoll: number;
	readonly fixedRoll: number;
	readonly fixedPitch: number;
	readonly fixedYaw: number;
	readonly fov: number;
	readonly lensCorrectionAmount: number;
	readonly fixedView?: boolean;
	readonly framingPreview?: boolean;
	readonly width: number;
	readonly height: number;
	readonly fps: number;
	readonly duration: number;
	readonly rollingShutterEnabled: boolean;
	readonly frameReadoutTime: number;
	readonly frameReadoutDirection:
		| "top-to-bottom"
		| "bottom-to-top"
		| "left-to-right"
		| "right-to-left";
	readonly syncOffset: number;
	readonly syncDriftPpm?: number;
	readonly dumpDebug?: boolean;
	readonly liveviewLimitPitch: number;
	readonly liveviewLimitYaw: number;
	readonly liveviewLimitRoll: number;
}

/**
 * `compute.gyro.fusion/v1` — integrate raw sensor samples into a pose
 * sequence owned by the provider. `integrate()` returns a session handle;
 * the same options re-integrated in place is a new integrate call that
 * returns a session over the same provider state. Callers MUST release the
 * session through `release()` when the asset leaves the session scope.
 */
export interface GyroFusionProvider {
	readonly supportedMethods: readonly number[];
	readonly methodCatalog: GyroMethodCatalog;
	/** Whether equivalent provider behavior is available in preview Workers. */
	readonly supportsWorkerPreview?: () => boolean;
	integrate(
		input: GyroFusionInput,
		options: GyroFusionOptions,
	): Promise<GyroPoseSession>;
	/**
	 * Re-run integration on an existing session with new fusion options.
	 * Provider-owned; the session stays live.
	 */
	reintegrate(session: GyroPoseSession, options: GyroFusionOptions): void;
	/** Producer-frame body-to-reference quaternion, sampled at the same capture centre as corrections. See session.sourceFrame. */
	getSourceOrientation?(
		session: GyroPoseSession,
		timestampUs: number,
		options: GyroCorrectionOptions,
	): GyroCorrectionQuaternion | undefined;
	/** Corrected camera orientation for one frame. */
	getCorrection(
		session: GyroPoseSession,
		timestampUs: number,
		options: GyroCorrectionOptions,
	): GyroCorrectionQuaternion | undefined;
	/** Rolling-shutter per-row corrections. */
	getRollingShutterCorrections(
		session: GyroPoseSession,
		timestampUs: number,
		options: GyroRollingShutterOptions,
	): readonly number[] | undefined;
	/**
	 * Packed 2D pre-transform pass data for one frame (non-panoramic video):
	 * the provider returns its engine's packed frame transform; the framework
	 * hands it to its stabilizer shader. `undefined` when the provider has no
	 * transform (panoramic media never runs this).
	 */
	getFrameTransform(
		session: GyroPoseSession,
		timestampUs: number,
	): readonly number[] | undefined;
	/** Apply re-integration/smoothing/transform decisions to the session. */
	updateParams(
		session: GyroPoseSession,
		params: GyroStabilizerRuntimeParams,
		panoramic: boolean,
	): void | Promise<void>;
	/** Prepare provider-owned causal state for one source-local frame timestamp. */
	prepareFrame?(
		session: GyroPoseSession,
		timestampUs: number,
	): Promise<boolean>;
	/** IMU time origin relative to video time zero, in microseconds. */
	getTimeOriginUs?(session: GyroPoseSession): number | undefined;
	/** Disposes exactly this session and its provider-owned state. */
	release(session: GyroPoseSession): void;
}

/** Filter selector and parameters packed according to the active provider's catalog. */
export interface GyroFilterOptions {
	readonly method: number;
	readonly params: Float64Array;
}

/**
 * `compute.gyro.filter/v1` — smooth an already-integrated pose sequence.
 * The session MUST have been produced by the fusion provider resolved in
 * the same ProviderSet; consumers ensure this via the ProviderSet resolver
 * (docs §5.1 Provider 组合约束). Passing a session from another provider is
 * a contract violation.
 */
export interface GyroFilterProvider {
	readonly supportedMethods: readonly number[];
	readonly methodCatalog: GyroMethodCatalog;
	smooth(session: GyroPoseSession, options: GyroFilterOptions): Promise<void>;
}

export type GyroFovResult =
	| {
			readonly status: "applied";
			readonly fov: number;
			readonly missingFrames?: number;
	  }
	| { readonly status: "missing_timing" | "no_fit" | "no_smoothing" };

export interface GyroFovProvider {
	/** Estimate a single safe FOV for the current offline planar pose method. */
	estimate(
		input: GyroFusionInput & {
			readonly params: GyroStabilizerRuntimeParams;
			readonly timeRangeUs: readonly [number, number];
			readonly fusion: GyroFusionProvider;
			readonly frameTimes: () => Promise<readonly number[]>;
			readonly signal: AbortSignal;
		},
	): Promise<GyroFovResult>;
}

declare module "@rimecut/api" {
	interface CapabilityMap {
		"compute.gyro.fusion/v1": GyroFusionProvider;
		"compute.gyro.filter/v1": GyroFilterProvider;
		"compute.gyro.fov/v1": GyroFovProvider;
	}
}

export type {
	GyroSyncInput,
	GyroSyncProvider,
	StabilizerReadoutResult,
	StabilizerSyncResult,
	SyncCostPoint,
	SyncCurvePoint,
} from "./sync";
