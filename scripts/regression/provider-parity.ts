export interface ProviderParityDiff {
	readonly path: string;
	readonly reference: unknown;
	readonly candidate: unknown;
}

export interface ProviderParityReport {
	readonly equal: boolean;
	readonly diffs: readonly ProviderParityDiff[];
}

export interface TrackingProviderOutput {
	readonly targetId: string;
	readonly frame: number;
	readonly time: number;
	readonly bbox?: Readonly<{
		x: number;
		y: number;
		width: number;
		height: number;
	}>;
	readonly points?: readonly Readonly<{
		x: number;
		y: number;
		status: number;
		error: number;
	}>[];
	readonly confidence: number;
	readonly lost: boolean;
	readonly classLabel?: string;
	readonly trackId?: number;
}

export interface LegacyTrackingMethodOutput {
	readonly frame: number;
	readonly time: number;
	readonly points: TrackingProviderOutput["points"];
	readonly bbox?: readonly [number, number, number, number];
	readonly classLabel?: string;
	readonly trackId?: number;
}

export function normalizeTrackingMethodResult(
	targetId: string,
	result: LegacyTrackingMethodOutput,
): TrackingProviderOutput {
	const points = result.points ?? [];
	const lost = points.every((point) => point.status !== 0);
	return {
		targetId,
		frame: result.frame,
		time: result.time,
		bbox: result.bbox
			? {
					x: result.bbox[0],
					y: result.bbox[1],
					width: result.bbox[2] - result.bbox[0],
					height: result.bbox[3] - result.bbox[1],
				}
			: undefined,
		points,
		confidence: lost ? 0 : 1,
		lost,
		classLabel: result.classLabel,
		trackId: result.trackId,
	};
}
export interface PanoramaProviderOutput {
	readonly passes: readonly Readonly<{
		readonly shader: string;
		readonly packedParams: readonly number[];
		readonly packedCalibration: readonly number[];
		readonly auxTextureId?: string;
		readonly auxTextureWidth?: number;
		readonly auxTextureHeight?: number;
		readonly backendDescriptor?: unknown;
	}>[];
}

export interface ProviderParityOptions {
	readonly absoluteTolerance?: number;
	readonly maxDiffs?: number;
}

const DEFAULT_MAX_DIFFS = 100;

function compareValues(
	reference: unknown,
	candidate: unknown,
	path: string,
	tolerance: number,
	maxDiffs: number,
	diffs: ProviderParityDiff[],
): void {
	if (diffs.length >= maxDiffs) return;
	if (typeof reference === "number" && typeof candidate === "number") {
		if (Object.is(reference, candidate)) return;
		if (
			!Number.isFinite(reference) ||
			!Number.isFinite(candidate) ||
			Math.abs(reference - candidate) > tolerance
		) {
			diffs.push({ path, reference, candidate });
		}
		return;
	}
	if (Object.is(reference, candidate)) return;
	if (reference === null || candidate === null) {
		diffs.push({ path, reference, candidate });
		return;
	}
	if (typeof reference !== "object" || typeof candidate !== "object") {
		diffs.push({ path, reference, candidate });
		return;
	}
	if (Array.isArray(reference) || Array.isArray(candidate)) {
		if (!Array.isArray(reference) || !Array.isArray(candidate)) {
			diffs.push({ path, reference, candidate });
			return;
		}
		const length = Math.max(reference.length, candidate.length);
		for (let index = 0; index < length; index++) {
			compareValues(
				reference[index],
				candidate[index],
				`${path}[${index}]`,
				tolerance,
				maxDiffs,
				diffs,
			);
			if (diffs.length >= maxDiffs) return;
		}
		return;
	}
	const referenceRecord = reference as Record<string, unknown>;
	const candidateRecord = candidate as Record<string, unknown>;
	const keys = new Set([
		...Object.keys(referenceRecord),
		...Object.keys(candidateRecord),
	]);
	for (const key of [...keys].sort()) {
		compareValues(
			referenceRecord[key],
			candidateRecord[key],
			path ? `${path}.${key}` : key,
			tolerance,
			maxDiffs,
			diffs,
		);
		if (diffs.length >= maxDiffs) return;
	}
}

function compareSnapshots(
	reference: unknown,
	candidate: unknown,
	options: ProviderParityOptions = {},
): ProviderParityReport {
	const tolerance = options.absoluteTolerance ?? 0;
	if (!Number.isFinite(tolerance) || tolerance < 0) {
		throw new Error(
			`provider parity absoluteTolerance must be finite and non-negative: ${tolerance}`,
		);
	}
	const maxDiffs = options.maxDiffs ?? DEFAULT_MAX_DIFFS;
	if (!Number.isInteger(maxDiffs) || maxDiffs < 1) {
		throw new Error(
			`provider parity maxDiffs must be a positive integer: ${maxDiffs}`,
		);
	}
	const diffs: ProviderParityDiff[] = [];
	compareValues(reference, candidate, "", tolerance, maxDiffs, diffs);
	return { equal: diffs.length === 0, diffs };
}

export function compareTrackingProviderOutputs(
	reference: readonly TrackingProviderOutput[],
	candidate: readonly TrackingProviderOutput[],
	options: ProviderParityOptions = {},
): ProviderParityReport {
	return compareSnapshots(reference, candidate, options);
}

function comparablePanoramaOutput(
	output: PanoramaProviderOutput,
): Readonly<{ passes: PanoramaProviderOutput["passes"] }> {
	return {
		passes: output.passes.map((pass) => ({
			shader: pass.shader,
			packedParams: pass.packedParams,
			packedCalibration: pass.packedCalibration,
			auxTextureId: pass.auxTextureId,
			auxTextureWidth: pass.auxTextureWidth,
			auxTextureHeight: pass.auxTextureHeight,
		})),
	};
}

export function comparePanoramaBaseOutputs(
	reference: PanoramaProviderOutput,
	candidate: PanoramaProviderOutput,
	options: ProviderParityOptions = {},
): ProviderParityReport {
	return compareSnapshots(
		comparablePanoramaOutput(reference),
		comparablePanoramaOutput(candidate),
		options,
	);
}
