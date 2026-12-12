import { describe, expect, test } from "bun:test";
import {
	collectChangedFiles,
	isZeroSha,
	parseNullDelimited,
	runBiome,
	selectBiomeFiles,
	selectDiffBase,
} from "./lint-changed.mjs";

describe("selectDiffBase", () => {
	test("checks a history-free GitHub import instead of requiring HEAD parent", () => {
		expect(
			selectDiffBase({
				env: {
					GITHUB_ACTIONS: "true",
					CI: "true",
					BIOME_BASE_REF: "0".repeat(40),
				},
				commitExists: (reference) => reference === "HEAD",
			}),
		).toBe(null);
		expect(
			collectChangedFiles({ base: null, git: () => "package.json\0a.ts\0" }),
		).toEqual(["a.ts", "package.json"]);
	});
	test("prefers an explicit or merge request base", () => {
		const commits = new Set(["explicit", "merge-request", "origin/master"]);
		expect(
			selectDiffBase({
				env: {
					BIOME_BASE_REF: "explicit",
					CI_MERGE_REQUEST_DIFF_BASE_SHA: "merge-request",
				},
				commitExists: (reference) => commits.has(reference),
			}),
		).toBe("explicit");

		expect(
			selectDiffBase({
				env: { CI_MERGE_REQUEST_DIFF_BASE_SHA: "merge-request" },
				commitExists: (reference) => commits.has(reference),
			}),
		).toBe("merge-request");
	});

	test("ignores the all-zero before SHA in CI", () => {
		expect(isZeroSha("0".repeat(40))).toBe(true);
		expect(
			selectDiffBase({
				env: { GITLAB_CI: "true", CI_COMMIT_BEFORE_SHA: "0".repeat(40) },
				commitExists: (reference) => reference === "HEAD^",
			}),
		).toBe("HEAD^");
	});

	test("uses origin/master before HEAD locally", () => {
		expect(
			selectDiffBase({
				env: {},
				commitExists: (reference) =>
					reference === "origin/master" || reference === "HEAD^",
			}),
		).toBe("origin/master");
	});
	test("prefers the main branch in GitHub and GitLab checkouts", () => {
		expect(
			selectDiffBase({
				env: {},
				commitExists: (reference) =>
					reference === "origin/main" || reference === "HEAD^",
			}),
		).toBe("origin/main");
	});
});

test("parseNullDelimited preserves paths containing spaces", () => {
	expect(parseNullDelimited("apps/a.ts\0path with spaces/b.ts\0")).toEqual([
		"apps/a.ts",
		"path with spaces/b.ts",
	]);
});

test("collectChangedFiles includes untracked files alongside diffs", () => {
	const git = (args) => {
		if (args.includes("base...HEAD")) return "committed.ts\0";
		if (args.includes("--cached")) return "staged.ts\0";
		if (args.includes("ls-files")) return "untracked-new.ts\0";
		return "unstaged.ts\0";
	};
	expect(collectChangedFiles({ base: "base", git })).toEqual([
		"committed.ts",
		"staged.ts",
		"unstaged.ts",
		"untracked-new.ts",
	]);
});

test("selectBiomeFiles skips documentation, CI-only changes, and missing files", () => {
	const files = [
		".github/workflows/ci.yml",
		"docs/rimecut-feature-dev-ci.md",
		"apps/web/src/does-not-exist.tsx",
		"scripts/build-wasm.mjs",
		"package.json",
	];
	expect(selectBiomeFiles(files)).toEqual([
		"scripts/build-wasm.mjs",
		"package.json",
	]);
});

test("runBiome splits a large initial-import file set below the process argument budget", () => {
	const files = Array.from(
		{ length: 160 },
		(_, index) =>
			"apps/web/src/components/feature-" +
			index.toString().padStart(3, "0") +
			".tsx",
	);
	const invocations = [];
	runBiome(files, {
		maxArgumentBytes: 700,
		spawn: (_command, args) => {
			invocations.push(args);
			return { status: 0 };
		},
	});
	expect(invocations.length).toBeGreaterThan(1);
	const checked = invocations.flatMap((args) => {
		expect(Buffer.byteLength(args.join("\\0"), "utf8")).toBeLessThan(700);
		return args.slice(4);
	});
	expect(checked.sort()).toEqual(files.sort());
});

test("runBiome stops when a file batch fails", () => {
	expect(() =>
		runBiome(["apps/web/src/fails.ts"], {
			spawn: () => ({ status: 2 }),
		}),
	).toThrow("Biome exited unsuccessfully");
});
