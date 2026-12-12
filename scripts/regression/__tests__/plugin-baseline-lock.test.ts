import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
	parseLockfile,
	type PluginBaselineLockEntry,
} from "../plugin-baseline-lock";

const here = dirname(fileURLToPath(import.meta.url));
const lockfilePath = resolve(here, "..", "plugin-baseline.lock.json");

describe("plugin baseline lockfile", () => {
	test("parses into three entries keyed by plugin package name", () => {
		const raw = readFileSync(lockfilePath, "utf8");
		const parsed = parseLockfile(raw);
		expect(parsed.plugins.map((entry) => entry.name).sort()).toEqual([
			"@rimecut/plugin-gyro-stabilizer",
			"@rimecut/plugin-panorama",
			"@rimecut/plugin-tracking",
		]);
	});

	test("each entry records a 40-hex commit and a public package path", () => {
		const parsed = parseLockfile(readFileSync(lockfilePath, "utf8"));
		for (const entry of parsed.plugins) {
			expect(entry.commit).toMatch(/^[0-9a-f]{40}$/);
			expect(entry.path.startsWith("packages/")).toBe(true);
			expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		}
	});

	test("rejects malformed lockfiles up front", () => {
		expect(() => parseLockfile("not json")).toThrow();
		expect(() => parseLockfile(JSON.stringify({ plugins: [] }))).toThrow(
			/expected 3 entries/,
		);
		const good: PluginBaselineLockEntry = {
			name: "@rimecut/plugin-tracking",
			path: "packages/plugin-tracking",
			commit: "0000000000000000000000000000000000000000",
			date: "2026-08-14T00:00:00Z",
		};
		const bad: { plugins: PluginBaselineLockEntry[] } = {
			plugins: [
				{
					name: "@rimecut/plugin-panorama",
					path: "packages/plugin-panorama",
					commit: "short",
					date: "2026-08-14T00:00:00Z",
				},
				good,
				good,
			],
		};
		expect(() => parseLockfile(JSON.stringify(bad))).toThrow(/commit/);
	});
});
