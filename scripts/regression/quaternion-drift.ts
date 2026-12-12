/**
 * Angular-error metric for gyro stabilizer regressions
 * (docs/rimecut-refactor.md §14.1.4 "correction-quaternion drift within
 * tolerance"). Consumers hand in matched-length reference and candidate
 * sequences; the module returns aggregate radians so a test can assert
 * on mean/p95/max without owning any quaternion math itself.
 *
 * Assumes both inputs are unit quaternions in `[w, x, y, z]` order,
 * matching `stabilizerService.getCorrection`.
 */

export type Quaternion = readonly [number, number, number, number];

export interface QuaternionDriftReport {
	readonly count: number;
	readonly mean: number;
	readonly p95: number;
	readonly max: number;
}

function dot(left: Quaternion, right: Quaternion): number {
	return (
		left[0] * right[0] +
		left[1] * right[1] +
		left[2] * right[2] +
		left[3] * right[3]
	);
}

export function quaternionAngularError(
	reference: Quaternion,
	candidate: Quaternion,
): number {
	// Antipodal quaternions represent the same rotation — take |dot|.
	// Clamp to [0, 1] to guard against floating-point drift past ±1.
	const clamped = Math.min(1, Math.max(0, Math.abs(dot(reference, candidate))));
	return 2 * Math.acos(clamped);
}

export function compareQuaternionSequences(
	reference: readonly Quaternion[],
	candidate: readonly Quaternion[],
): QuaternionDriftReport {
	if (reference.length !== candidate.length) {
		throw new Error(
			`compareQuaternionSequences: sample count mismatch (reference=${reference.length}, candidate=${candidate.length})`,
		);
	}
	if (reference.length === 0) {
		return { count: 0, mean: 0, p95: 0, max: 0 };
	}
	const errors: number[] = new Array(reference.length);
	let sum = 0;
	let max = 0;
	for (let index = 0; index < reference.length; index++) {
		const error = quaternionAngularError(reference[index], candidate[index]);
		errors[index] = error;
		sum += error;
		if (error > max) max = error;
	}
	errors.sort((left, right) => left - right);
	// p95 with the "nearest-rank" percentile — small N-safe.
	const rank = Math.min(
		errors.length - 1,
		Math.ceil(0.95 * errors.length) - 1,
	);
	return {
		count: errors.length,
		mean: sum / errors.length,
		p95: errors[Math.max(0, rank)],
		max,
	};
}
