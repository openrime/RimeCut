import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	CAPABILITY_MATRIX_PLATFORMS,
	CAPABILITY_MATRIX_PROFILES,
	readCapabilityReports,
	validateCapabilityMatrix,
} from "./ci-capability-matrix.mjs";

const commitSha = "0123456789abcdef0123456789abcdef01234567";

function report(platform) {
	return {
		schemaVersion: 1,
		platform,
		commitSha,
		pipelineId: "42",
		jobId: `job-${platform}`,
		capturedAt: "2026-08-30T00:00:00.000Z",
		runtime: { userAgent: "fixture", url: "tauri://localhost" },
		capabilities: {
			webgpu: { available: true, vendor: "fixture", adapter: "fixture" },
			wasm: { available: true, simd: true, threads: true },
			webcodecs: {
				available: true,
				h264Decode: true,
				h265Decode: true,
				h264Encode: "hw",
				h265Encode: "hw",
			},
			offscreenCanvas: true,
			ortAsset: true,
			trackingModel: true,
		},
	};
}

test("Windows profile requires only the Windows runtime result", () => {
	assert.deepEqual(CAPABILITY_MATRIX_PROFILES.windows, ["tauri-windows"]);
	const matrix = validateCapabilityMatrix([report("tauri-windows")], {
		commitSha,
		profile: "windows",
	});
	assert.deepEqual(matrix.results.map(({ platform }) => platform), [
		"tauri-windows",
	]);
});

test("all-platform profile remains the Wave 6.1 release gate", () => {
	assert.deepEqual(CAPABILITY_MATRIX_PROFILES.all, CAPABILITY_MATRIX_PLATFORMS);
	const reports = CAPABILITY_MATRIX_PLATFORMS.slice(0, -1).map(report);
	assert.throws(
		() => validateCapabilityMatrix(reports, { commitSha, profile: "all" }),
		/missing capability matrix platform: tauri-android/,
	);
});

test("accepts a complete same-commit all-platform matrix", () => {
	const reports = CAPABILITY_MATRIX_PLATFORMS.map(report);
	const matrix = validateCapabilityMatrix(reports, { commitSha, profile: "all" });
	assert.equal(matrix.schemaVersion, 1);
	assert.equal(matrix.profile, "all");
	assert.equal(matrix.commitSha, commitSha);
	assert.deepEqual(
		matrix.results.map((entry) => entry.platform),
		CAPABILITY_MATRIX_PLATFORMS,
	);
});

test("rejects stale, duplicate, provenance-free, or malformed results", () => {
	const reports = CAPABILITY_MATRIX_PLATFORMS.map(report);
	assert.throws(
		() =>
			validateCapabilityMatrix(
				[
					...reports.slice(0, -1),
					{ ...reports.at(-1), commitSha: "f".repeat(40) },
				],
				{ commitSha, profile: "all" },
			),
		/commit mismatch/,
	);
	assert.throws(
		() =>
			validateCapabilityMatrix([...reports, reports[0]], {
				commitSha,
				profile: "all",
			}),
		/duplicate capability matrix platform: web/,
	);
	assert.throws(
		() =>
			validateCapabilityMatrix(
				[{ ...reports[0], jobId: null }, ...reports.slice(1)],
				{ commitSha, profile: "all" },
			),
		/missing jobId/,
	);
	assert.throws(
		() =>
			validateCapabilityMatrix(
				[
					{
						...reports[0],
						capabilities: {
							...reports[0].capabilities,
							ortAsset: undefined,
						},
					},
					...reports.slice(1),
				],
				{ commitSha, profile: "all" },
			),
		/invalid capabilities for web/,
	);
});

test("reads one report from each artifact directory", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-capability-matrix-"));
	try {
		for (const platform of CAPABILITY_MATRIX_PLATFORMS) {
			const directory = join(root, platform, "capability-matrix");
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				join(directory, `${platform}.json`),
				`${JSON.stringify(report(platform))}\n`,
			);
		}
		assert.deepEqual(
			readCapabilityReports(root)
				.map((entry) => entry.platform)
				.sort(),
			[...CAPABILITY_MATRIX_PLATFORMS].sort(),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
