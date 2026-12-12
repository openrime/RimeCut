import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import {
	portableEnvironment,
	portableStepPhase,
	portableTaskSteps,
} from "./ci-portable.mjs";

test("defines the existing command contract for every portable task", () => {
	assert.deepEqual(portableTaskSteps("build-plugins"), [
		["bun", ["scripts/ci-build-plugins.mjs"]],
	]);
	assert.deepEqual(portableTaskSteps("typecheck").at(-1), [
		"bun",
		["run", "typecheck"],
	]);
	assert.deepEqual(portableTaskSteps("test-ts").at(-1), [
		"bun",
		["test", "apps/", "packages/"],
	]);
	assert.deepEqual(portableTaskSteps("test-rust"), [
		["bun", ["scripts/run-rust-logic-tests.mjs"]],
	]);
	assert.throws(() => portableTaskSteps("build-wasm"), /unknown portable/);
});

test("generates deterministic release evidence as a portable task", () => {
	const previousCommit = process.env.CI_COMMIT_SHA;
	const previousPipeline = process.env.CI_PIPELINE_ID;
	try {
		process.env.CI_COMMIT_SHA = "0".repeat(40);
		process.env.CI_PIPELINE_ID = "42";
		const steps = portableTaskSteps("release-evidence");
		assert.equal(steps.length, 1);
		assert.deepEqual(steps[0].slice(0, 1), ["bun"]);
		assert.ok(steps[0][1].includes("scripts/generate-release-evidence.mjs"));
		assert.ok(steps[0][1].includes("scripts/prepare-model.mjs"));
	} finally {
		if (previousCommit === undefined) delete process.env.CI_COMMIT_SHA;
		else process.env.CI_COMMIT_SHA = previousCommit;
		if (previousPipeline === undefined) delete process.env.CI_PIPELINE_ID;
		else process.env.CI_PIPELINE_ID = previousPipeline;
	}
});

test("uses the versioned Docker cache namespace on Linux", () => {
	const taskEnv = portableEnvironment({
		platform: "linux",
		hostArch: "x64",
		baseEnv: { EXISTING: "kept" },
	});
	assert.ok(taskEnv.EXISTING, "kept");
	assert.equal(
		taskEnv.BUN_INSTALL_CACHE_DIR,
		"/cache/rimecut/linux-amd64/ci-base-2026.08.5/bun",
	);
	assert.equal(
		taskEnv.RIMECUT_CI_TOOL_CACHE,
		"/cache/rimecut/linux-amd64/ci-base-2026.08.5/tools",
	);
	assert.equal(taskEnv.RUSTC_WRAPPER, "/usr/local/bin/sccache");
	assert.equal(taskEnv.CARGO_NET_GIT_FETCH_WITH_CLI, "true");
});

test("uses host-local cache roots on macOS and Windows", () => {
	const macEnv = portableEnvironment({
		platform: "darwin",
		hostArch: "arm64",
		baseEnv: {
			HOME: "/Users/ci",
			RIMECUT_NATIVE_CACHE_VERSION: "test-version",
		},
	});
	assert.equal(
		macEnv.BUN_INSTALL_CACHE_DIR,
		join(
			"/Users/ci",
			"Library",
			"Caches",
			"rimecut-ci",
			"darwin-arm64",
			"test-version",
			"bun",
		),
	);

	const windowsEnv = portableEnvironment({
		platform: "win32",
		hostArch: "x64",
		baseEnv: {
			LOCALAPPDATA: "C:\\Users\\ci\\AppData\\Local",
			RIMECUT_NATIVE_CACHE_VERSION: "test-version",
		},
	});
	assert.equal(
		windowsEnv.BUN_INSTALL_CACHE_DIR,
		join(
			"C:\\Users\\ci\\AppData\\Local",
			"rimecut-ci",
			"windows-amd64",
			"test-version",
			"bun",
		),
	);
});

test("rejects unsupported hosts and incomplete Windows environments", () => {
	assert.throws(
		() =>
			portableEnvironment({
				platform: "win32",
				hostArch: "x64",
				baseEnv: {},
			}),
		/LOCALAPPDATA/,
	);
	assert.throws(
		() =>
			portableEnvironment({
				platform: "linux",
				hostArch: "arm64",
				baseEnv: {},
			}),
		/unsupported portable CI host/,
	);
});

test("assigns stable phase names without embedding option syntax", () => {
	assert.equal(
		portableStepPhase("lint", 0, "bun", ["install", "--frozen-lockfile"]),
		"lint-1-bun-install",
	);
});
