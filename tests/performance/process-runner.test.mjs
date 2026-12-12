import assert from "node:assert/strict";
import test from "node:test";
import { runMeasurementProcess } from "../../scripts/performance/process-runner.mjs";

test("reports a real failing driver exit without converting it to valid evidence", async () => {
	await assert.rejects(
		runMeasurementProcess({
			command: process.execPath,
			args: ["-e", "process.exit(7)"],
			timeoutMs: 5000,
			environment: process.env,
		}),
		/exit 7/,
	);
});

test("terminates a stalled measurement process and reports its timeout", async () => {
	const started = performance.now();
	await assert.rejects(
		runMeasurementProcess({
			command: process.execPath,
			args: ["-e", "setInterval(()=>{},1000)"],
			timeoutMs: 150,
			environment: process.env,
		}),
		/timed out/,
	);
	assert.ok(performance.now() - started < 10000);
});
