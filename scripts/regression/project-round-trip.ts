/**
 * Structural equality for a saved+reloaded project document
 * (docs/rimecut-refactor.md §14.1.1 "project round-trip"). Serialises to
 * JSON to force ordering + drops fields that legitimately drift on save
 * (updatedAt, in-memory command history), then walks the two trees and
 * reports the earliest N structural diffs so a regression can be triaged
 * from the report alone.
 *
 * Pure data-in / data-out — the harness feeds it whatever the loader
 * returned after save+reload; this module does not touch the filesystem
 * or the store.
 */

export interface ProjectDiff {
	readonly path: string;
	readonly reference: unknown;
	readonly candidate: unknown;
}

export interface ProjectRoundTripReport {
	readonly equal: boolean;
	readonly diffs: readonly ProjectDiff[];
}

export interface ProjectRoundTripOptions {
	readonly maxDiffs?: number;
}

/**
 * Metadata fields that legitimately mutate on every save (write timestamps,
 * in-memory undo stacks). Absent from the compare so a clean save round-trip
 * still reports `equal: true`.
 */
export const IGNORED_METADATA_FIELDS: readonly string[] = [
	"updatedAt",
	"commandHistory",
];

const IGNORED_ROOT_FIELDS: readonly string[] = ["commandHistory"];
const DEFAULT_MAX_DIFFS = 20;

function normalise(value: unknown, path: string): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		return value.map((item, index) => normalise(item, `${path}[${index}]`));
	}
	const record = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(record).sort()) {
		if (path === "" && IGNORED_ROOT_FIELDS.includes(key)) continue;
		if (path === "metadata" && IGNORED_METADATA_FIELDS.includes(key)) continue;
		out[key] = normalise(record[key], path === "" ? key : `${path}.${key}`);
	}
	return out;
}

function collectDiffs(
	reference: unknown,
	candidate: unknown,
	path: string,
	limit: number,
	out: ProjectDiff[],
): void {
	if (out.length >= limit) return;
	if (reference === candidate) return;

	const bothObjects =
		reference !== null &&
		candidate !== null &&
		typeof reference === "object" &&
		typeof candidate === "object";
	if (!bothObjects) {
		out.push({ path, reference, candidate });
		return;
	}

	if (Array.isArray(reference) || Array.isArray(candidate)) {
		if (!Array.isArray(reference) || !Array.isArray(candidate)) {
			out.push({ path, reference, candidate });
			return;
		}
		const length = Math.max(reference.length, candidate.length);
		for (let index = 0; index < length && out.length < limit; index++) {
			collectDiffs(
				reference[index],
				candidate[index],
				`${path}[${index}]`,
				limit,
				out,
			);
		}
		return;
	}

	const referenceRecord = reference as Record<string, unknown>;
	const candidateRecord = candidate as Record<string, unknown>;
	const keys = new Set([
		...Object.keys(referenceRecord),
		...Object.keys(candidateRecord),
	]);
	for (const key of Array.from(keys).sort()) {
		if (out.length >= limit) break;
		collectDiffs(
			referenceRecord[key],
			candidateRecord[key],
			path === "" ? key : `${path}.${key}`,
			limit,
			out,
		);
	}
}

export function compareProjectRoundTrip(
	reference: unknown,
	candidate: unknown,
	options: ProjectRoundTripOptions = {},
): ProjectRoundTripReport {
	const limit = Math.max(1, options.maxDiffs ?? DEFAULT_MAX_DIFFS);
	const normalisedReference = normalise(reference, "");
	const normalisedCandidate = normalise(candidate, "");
	const diffs: ProjectDiff[] = [];
	collectDiffs(normalisedReference, normalisedCandidate, "", limit, diffs);
	return { equal: diffs.length === 0, diffs };
}
