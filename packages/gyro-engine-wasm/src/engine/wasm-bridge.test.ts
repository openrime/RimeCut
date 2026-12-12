import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import { dumpPosesToFile } from "./wasm-bridge";

test("Worker diagnostic export returns before generating CSV data", () => {
	let dumps = 0;
	dumpPosesToFile(
		"worker-asset",
		{
			dumpOrigCsv: () => {
				dumps++;
				return "orig";
			},
			dumpSmoothedCsv: () => {
				dumps++;
				return "smoothed";
			},
		},
		true,
	);
	expect(typeof document).toBe("undefined");
	expect(dumps).toBe(0);
});

test("the exported engine factory defaults to an available Public raw fusion method", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock } from "bun:test";
const telemetry = await import("@rimecut/media-telemetry");
const imu = Array.from({length: 12}, (_, i) => ({timestamp_us: 1000 * i, gyro: [20, 0, 0], accel: [0, 0, 9.81]}));
mock.module("@rimecut/media-telemetry", () => ({...telemetry, loadImuSamples: async () => imu, loadCurrentOrientations: async () => [{timestamp_us: 0, w:1,x:0,y:0,z:0}], loadExposureTrack: async () => []}));
const api = await import("./src/index.ts");
api.setGyroWasmAssetService({read: async () => readFileSync("./wasm/pkg/gyro_stabilizer_bg.wasm")});
const engine = await api.createStabilizerEngine("raw", {hasImu: true, hasQuaternions: false});
try {
  assert.equal(engine.fusedOrientations().length, imu.length * 5);
  await assert.rejects(api.createStabilizerEngine("raw", {hasImu: true}, 2), /Unsupported Public gyro/);
  const current = await api.createStabilizerEngine("current", {hasImu: false, hasCurrentOrientations: true});
  assert.equal(current.fusedOrientations().length, 5);
} finally { api.disposeStabilizerEngine("raw"); api.disposeStabilizerEngine("current"); }
`,
		],
		{
			cwd: fileURLToPath(new URL("../../", import.meta.url)),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [status, errors] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	if (status !== 0) throw new Error(errors);
	expect(status).toBe(0);
});
