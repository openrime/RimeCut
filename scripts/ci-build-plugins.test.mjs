import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { pluginBuildSteps } from "./ci-build-plugins.mjs";

const rootPackage = JSON.parse(readFileSync("package.json", "utf8"));

test("builds tracking contracts before the local Tauri runtime plugins", () => {
	const command = rootPackage.scripts["build:plugins:runtime"];
	const trackingContract = command.indexOf(
		"bun run --cwd packages/tracking-contract build",
	);
	const inferenceContract = command.indexOf(
		"bun run --cwd packages/inference-contract build",
	);
	const trackingPlugin = command.indexOf(
		"bun run --cwd packages/plugin-tracking build",
	);

	assert.notEqual(trackingContract, -1);
	assert.notEqual(inferenceContract, -1);
	assert.ok(trackingContract < trackingPlugin);
	assert.ok(inferenceContract < trackingPlugin);
	const provider = command.indexOf(
		"bun run --cwd packages/provider-tracking-yolov8n build",
	);
	assert.notEqual(provider, -1, "build the provider entry consumed by Vite");
	assert.ok(trackingPlugin < provider, "worker bundling needs tracking WASM");
});

test("uses the public Bun build contract on every host", () => {
	for (const platform of ["linux", "win32"]) {
		assert.deepEqual(pluginBuildSteps(platform), [
			["bun", ["install", "--frozen-lockfile"]],
			["bun", ["run", "--cwd", "packages/api", "build"]],
			["bun", ["run", "--cwd", "packages/plugin-gyro-stabilizer", "build"]],
			["bun", ["run", "--cwd", "packages/plugin-panorama", "build"]],
			["bun", ["run", "--cwd", "packages/tracking-contract", "build"]],
			["bun", ["run", "--cwd", "packages/inference-contract", "build"]],
			["bun", ["run", "--cwd", "packages/plugin-tracking", "build"]],
			["bun", ["run", "--cwd", "packages/provider-tracking-yolov8n", "build"]],
			["bun", ["scripts/ci-build-artifacts.mjs", "write", "public-plugins"]],
		]);
	}
});
