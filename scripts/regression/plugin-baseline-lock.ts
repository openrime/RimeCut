/**
 * Phase 0 plugin baseline lock
 * (docs/rimecut-refactor.md §14.1.1 "版本锁定 — 三个公开库各记录一个可
 * 复现 commit hash；任何行为修改前必须通过 fixture").
 *
 * The JSON file next to this module records the exact commit each of
 * the three Phase 0 plugins was at when the regression fixtures were
 * captured. The physical splits (§14.1.3/4/5) MUST bump these entries
 * atomically with a fresh fixture capture; anything else is a Phase 0
 * behavior violation.
 *
 * This module only parses + validates the lockfile shape. A future
 * runner or CI check compares each entry's `commit` against
 * `git log -1 --format=%H -- <path>` and fails when they drift without
 * a matching fixture bump.
 */

export interface PluginBaselineLockEntry {
	readonly name: string;
	readonly path: string;
	readonly commit: string;
	readonly date: string;
}

export interface PluginBaselineLock {
	readonly plugins: readonly PluginBaselineLockEntry[];
}

const EXPECTED_ENTRY_COUNT = 3;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T/;

function validateEntry(value: unknown, index: number): PluginBaselineLockEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`plugin baseline lock: entry ${index} must be an object`);
	}
	if (
		!("name" in value) ||
		!("path" in value) ||
		!("commit" in value) ||
		!("date" in value)
	) {
		throw new Error(
			`plugin baseline lock: entry ${index} must have name, path, commit, date`,
		);
	}
	const { name, path, commit, date } = value;
	if (typeof name !== "string" || name.length === 0) {
		throw new Error(
			`plugin baseline lock: entry ${index} name must be a non-empty string`,
		);
	}
	if (typeof path !== "string" || !path.startsWith("packages/")) {
		throw new Error(
			`plugin baseline lock: entry ${index} path must live under packages/`,
		);
	}
	if (typeof commit !== "string" || !COMMIT_PATTERN.test(commit)) {
		throw new Error(
			`plugin baseline lock: entry ${index} commit must be a 40-hex SHA (got "${String(commit)}")`,
		);
	}
	if (typeof date !== "string" || !ISO_DATE_PATTERN.test(date)) {
		throw new Error(
			`plugin baseline lock: entry ${index} date must be an ISO-8601 timestamp`,
		);
	}
	return { name, path, commit, date };
}

export function parseLockfile(raw: string): PluginBaselineLock {
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("plugin baseline lock: top-level value must be an object");
	}
	if (!("plugins" in parsed)) {
		throw new Error("plugin baseline lock: plugins must be an array");
	}
	const { plugins } = parsed;
	if (!Array.isArray(plugins)) {
		throw new Error("plugin baseline lock: plugins must be an array");
	}
	if (plugins.length !== EXPECTED_ENTRY_COUNT) {
		throw new Error(
			`plugin baseline lock: expected 3 entries (panorama + gyro + tracking), got ${plugins.length}`,
		);
	}
	return {
		plugins: plugins.map((entry, index) => validateEntry(entry, index)),
	};
}
