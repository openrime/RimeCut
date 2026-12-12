import type {
	DualLensCalibration,
	PerLensCalibration,
} from "@rimecut/media-telemetry";
import type { MediaSource } from "@rimecut/api";

/** Capability used by an optional provider to expose online calibration execution. */
export const ONLINE_CALIBRATION_CAPABILITY =
	"compute.panorama.online-calibration/v1" as const;

/** Project media metadata. Original telemetry remains immutable. Times are media ticks. */
export interface OnlinePanoramaCalibration {
	readonly version: 1;
	readonly calibration: DualLensCalibration;
	readonly updatedAt: number;
	readonly sourceTime: number;
	readonly algorithmId: string;
}

export interface OnlineCalibrationRequest {
	readonly version: 1;
	/** Correlates timing summaries for one invocation; never persisted. */
	readonly traceId?: string;
	readonly projectId: string;
	readonly mediaId: string;
	readonly elementId: string;
	readonly timelineTime: number;
	readonly sourceTime: number;
	readonly original: DualLensCalibration;
	readonly current: DualLensCalibration;
}

export interface OnlineCalibrationResult {
	/** Diagnostic candidates must never be published. */
	readonly disposition?: "accepted" | "diagnostic";
	readonly diagnostics?: Readonly<Record<string, unknown>>;
	readonly version: 1;
	readonly algorithmId: string;
	readonly calibration: DualLensCalibration;
}

/** Adapter settles only after releasing resources and draining issued work, including on abort. */
export interface OnlineCalibrationAdapter {
	run(
		request: OnlineCalibrationRequest,
		context: { signal: AbortSignal; onProgress: (progress: number) => void },
	): Promise<OnlineCalibrationResult>;
}

/** Absolute source ticks; omit size to preserve the decoded lens dimensions. */
export interface CalibrationSamplePlan {
	readonly sourceTimes: readonly number[];
	readonly frames?: readonly {
		readonly sourceIndex: number;
		readonly rearSourceTime: number;
	}[];
	readonly size?: { readonly width: number; readonly height: number };
}

export interface CalibrationFramePair {
	readonly sourceIndex?: number;
	readonly frontPts?: number;
	readonly rearPts?: number;
	readonly requestedSourceTime: number;
	readonly front: VideoFrame;
	readonly rear: VideoFrame;
}

/** Frames are borrowed until consume settles; a solver must clone retained frames. */
export interface SampledCalibrationSolver {
	plan(
		request: OnlineCalibrationRequest,
		source: CalibrationSourceIndex,
	): CalibrationSamplePlan;
	consume(pair: CalibrationFramePair, signal: AbortSignal): Promise<void>;
	finish(
		request: OnlineCalibrationRequest,
		signal: AbortSignal,
	): Promise<OnlineCalibrationResult>;
	/** Stop submissions, release resources, and wait for already-issued work. */
	dispose(): void | Promise<void>;
}

/** Host context supplied when a provider creates an adapter for one media asset. */
export interface OnlineCalibrationProviderContext {
	readonly invokeNativeBinary?: (
		pluginId: string,
		command: string,
		payload: Uint8Array,
	) => Promise<Uint8Array>;
	readonly source: MediaSource;
	/** Host owns decode integration; providers supply only sampling and solver logic. */
	createSampledAdapter(
		createSolver: () => SampledCalibrationSolver,
	): OnlineCalibrationAdapter;
}

/** Sorted presentation timestamps in media ticks; never decode packet order. */
export interface CalibrationSourceIndex {
	readonly front: readonly number[];
	readonly rear: readonly number[];
}

/** Provider-owned online calibration algorithm and sampling resources. */
export interface OnlineCalibrationProvider {
	/** Source extensions including the leading dot; matched case-insensitively. */
	readonly supportedSourceExtensions: readonly string[];
	createAdapter(
		context: OnlineCalibrationProviderContext,
	): OnlineCalibrationAdapter;
}

/** Match the source identity, never the editable media asset label. */
export function isOnlineCalibrationSourceSupported(
	source: MediaSource,
	supportedSourceExtensions: readonly string[],
): boolean {
	// Dynamically loaded providers can predate the required declaration.
	if (!Array.isArray(supportedSourceExtensions)) return false;
	const name =
		source.kind === "file"
			? source.file.name
			: source.kind === "content-uri"
				? (source.displayName ?? source.uri)
				: source.path;
	const lowerName = name.toLowerCase();
	return supportedSourceExtensions.some(
		(extension) =>
			typeof extension === "string" &&
			extension.startsWith(".") &&
			extension.length > 1 &&
			lowerName.endsWith(extension.toLowerCase()),
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteArray(value: unknown, length?: number): value is number[] {
	if (
		!Array.isArray(value) ||
		(length !== undefined && value.length !== length)
	)
		return false;
	for (let index = 0; index < value.length; index++) {
		const element = value[index];
		if (typeof element !== "number" || !Number.isFinite(element)) return false;
	}
	return true;
}

function isLens(value: unknown): value is PerLensCalibration {
	if (!isRecord(value)) return false;
	return (
		["fx", "fy", "cx", "cy", "xi", "calibWidth", "calibHeight"].every(
			(key) => typeof value[key] === "number" && Number.isFinite(value[key]),
		) &&
		Number(value.fx) > 0 &&
		Number(value.fy) > 0 &&
		Number(value.calibWidth) > 0 &&
		Number(value.calibHeight) > 0 &&
		(value.alpha === undefined ||
			(typeof value.alpha === "number" && Number.isFinite(value.alpha))) &&
		finiteArray(value.radialDistortion) &&
		finiteArray(value.tangentialDistortion)
	);
}

export function isDualLensCalibration(
	value: unknown,
): value is DualLensCalibration {
	if (!isRecord(value)) return false;
	const quaternion = (q: unknown) =>
		finiteArray(q, 4) && Math.abs(Math.hypot(...q) - 1) <= 0.001;
	return (
		typeof value.projectionModel === "string" &&
		["equidistant", "mei", "double-sphere"].includes(value.projectionModel) &&
		isLens(value.primary) &&
		isLens(value.secondary) &&
		(value.projectionModel !== "double-sphere" ||
			(typeof value.primary.alpha === "number" &&
				typeof value.secondary.alpha === "number")) &&
		quaternion(value.secondaryToPrimaryQ) &&
		(value.coordinateFingerprintStatic === undefined ||
			typeof value.coordinateFingerprintStatic === "boolean") &&
		["primaryWorldToCameraT", "secondaryWorldToCameraT"].every(
			(key) => value[key] === undefined || finiteArray(value[key], 3),
		) &&
		(value.projectionRotations === undefined ||
			(isRecord(value.projectionRotations) &&
				quaternion(value.projectionRotations.primary) &&
				quaternion(value.projectionRotations.secondary))) &&
		["primaryWorldToCameraQ", "secondaryWorldToCameraQ", "targetBasis"].every(
			(key) => value[key] === undefined || quaternion(value[key]),
		)
	);
}

/** Unknown future versions and corrupt online metadata fall back to source telemetry. */
export function getOnlinePanoramaCalibration(
	asset: Readonly<Record<string, unknown>>,
): OnlinePanoramaCalibration | undefined {
	const value = asset.onlinePanoramaCalibration;
	if (
		!isRecord(value) ||
		value.version !== 1 ||
		!isDualLensCalibration(value.calibration) ||
		typeof value.updatedAt !== "number" ||
		!Number.isFinite(value.updatedAt) ||
		typeof value.sourceTime !== "number" ||
		!Number.isFinite(value.sourceTime) ||
		value.sourceTime < 0 ||
		typeof value.algorithmId !== "string" ||
		!value.algorithmId
	)
		return undefined;
	return value as unknown as OnlinePanoramaCalibration;
}

export function getOriginalPanoramaCalibration(
	asset: Readonly<Record<string, unknown>>,
): DualLensCalibration | undefined {
	const gyro = asset.gyro;
	if (!isRecord(gyro)) return undefined;
	// Existing source formats own validation of embedded calibration.
	return gyro.dualLensCalibration as DualLensCalibration | undefined;
}

export function getEffectivePanoramaCalibration(
	asset: Readonly<Record<string, unknown>>,
): DualLensCalibration | undefined {
	return (
		getOnlinePanoramaCalibration(asset)?.calibration ??
		getOriginalPanoramaCalibration(asset)
	);
}

declare module "@rimecut/api" {
	interface CapabilityMap {
		"compute.panorama.online-calibration/v1": OnlineCalibrationProvider;
	}
}
