import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { HEADLESS_API_VERSION, PROJECT_SCHEMA_VERSION } from "../src/headless";

/**
 * H6 lockstep gate: `HEADLESS_API_VERSION` is the shipped contract
 * version, so every *manifest* that declares it must agree. Three
 * sources drifted silently before this test existed:
 *
 *   1. `packages/api/package.json` — the published npm package version.
 *   2. `rust/crates/rimecut-headless/Cargo.toml` — the Rust twin crate
 *      version (same contract, same number).
 *   3. root `Cargo.toml` `[workspace.dependencies]` — the version other
 *      crates resolve when they depend on `rimecut-headless`.
 *
 * The API constants themselves stay the single source of truth; the
 * manifests follow them. Bump all of them together.
 */

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const API_PACKAGE_JSON = path.join(
	REPO_ROOT,
	"packages",
	"api",
	"package.json",
);
const HEADLESS_CARGO_TOML = path.join(
	REPO_ROOT,
	"rust",
	"crates",
	"rimecut-headless",
	"Cargo.toml",
);
const WORKSPACE_CARGO_TOML = path.join(REPO_ROOT, "Cargo.toml");

/** Read `version` from the `[package]` table of a Cargo manifest. */
function cargoPackageVersion(manifest: string): string {
	const lines = manifest.split(/\r?\n/);
	const packageStart = lines.findIndex((line) => line.trim() === "[package]");
	if (packageStart < 0) throw new Error("Cargo.toml has no [package] table");
	for (const line of lines.slice(packageStart + 1)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) break;
		const match = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
		const version = match?.[1];
		if (version) return version;
	}
	throw new Error("Cargo.toml [package] table has no version");
}

/** Read the `version` of the `rimecut-headless` workspace dependency. */
function workspaceDependencyVersion(manifest: string): string {
	const match =
		/^\s*rimecut-headless\s*=\s*\{[^}]*version\s*=\s*"([^"]+)"/m.exec(manifest);
	const version = match?.[1];
	if (!version) {
		throw new Error(
			"root Cargo.toml has no rimecut-headless workspace dependency",
		);
	}
	return version;
}

describe("H6 headless version lockstep", () => {
	test("HEADLESS_API_VERSION equals the @rimecut/api package version", () => {
		const manifest = JSON.parse(readFileSync(API_PACKAGE_JSON, "utf8")) as {
			version: string;
		};
		expect(HEADLESS_API_VERSION).toBe(manifest.version);
	});

	test("HEADLESS_API_VERSION equals the rimecut-headless crate version", () => {
		const manifest = readFileSync(HEADLESS_CARGO_TOML, "utf8");
		expect(HEADLESS_API_VERSION).toBe(cargoPackageVersion(manifest));
	});

	test("HEADLESS_API_VERSION equals the workspace dependency version", () => {
		const manifest = readFileSync(WORKSPACE_CARGO_TOML, "utf8");
		expect(HEADLESS_API_VERSION).toBe(workspaceDependencyVersion(manifest));
	});

	test("PROJECT_SCHEMA_VERSION is a positive integer", () => {
		expect(Number.isInteger(PROJECT_SCHEMA_VERSION)).toBe(true);
		expect(PROJECT_SCHEMA_VERSION).toBeGreaterThan(0);
	});
});
