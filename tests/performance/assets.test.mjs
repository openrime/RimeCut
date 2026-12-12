import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	downloadAsset,
	loadConfig,
	resolveAssetUrl,
	resolveAssetPath,
	verifyAsset,
	writeEvidence,
} from "../../scripts/performance/assets.mjs";

test("checked-in performance assets contain paths and integrity metadata, not registry endpoints", () => {
	const config = loadConfig();
	assert.equal(config.package.url, undefined);
	for (const asset of [
		...Object.values(config.browser.archives),
		...Object.values(config.assets),
	]) {
		assert.equal(asset.url, undefined);
		assert.ok(asset.path);
		assert.match(asset.sha256, /^[a-f0-9]{64}$/);
	}
});

test("private performance registry endpoints are supplied at runtime", () => {
	assert.throws(
		() => resolveAssetUrl({ path: "normal.mp4" }, { environment: {} }),
		/RIMECUT_PERFORMANCE_REGISTRY_URL/,
	);
	assert.equal(
		resolveAssetUrl(
			{ path: "normal.mp4" },
			{
				environment: {
					RIMECUT_PERFORMANCE_REGISTRY_URL:
						"https://registry.example.test/project/package/version",
				},
			},
		),
		"https://registry.example.test/project/package/version/normal.mp4",
	);
	assert.throws(
		() =>
			resolveAssetUrl(
				{ path: "../secret" },
				{
					environment: {
						RIMECUT_PERFORMANCE_REGISTRY_URL:
							"https://registry.example.test/package",
					},
				},
			),
		/relative to its package/,
	);
});

const fixtureBytes = Buffer.from("performance asset fixture");
const fixtureHash = createHash("sha256").update(fixtureBytes).digest("hex");

function asset(overrides = {}) {
	return {
		id: "normal",
		file: "normal.mp4",
		sizeBytes: fixtureBytes.length,
		sha256: fixtureHash,
		streams: { video: { count: 1 }, audio: { count: 1 } },
		...overrides,
	};
}

function probe(streams) {
	return async () => ({ streams });
}

test("verification rejects a hash mismatch before probing", async () => {
	await assert.rejects(
		verifyAsset({
			asset: asset({ sha256: "0".repeat(64) }),
			path: "fixture.mp4",
			exists: () => true,
			hashFile: async () => fixtureHash,
			statFile: () => ({ size: fixtureBytes.length }),
			probeFile: async () =>
				assert.fail("probe must not run after hash mismatch"),
		}),
		/SHA-256 mismatch/,
	);
});

test("verification reports missing assets", async () => {
	await assert.rejects(
		verifyAsset({
			asset: asset(),
			path: "missing.mp4",
			exists: () => false,
		}),
		/missing asset/,
	);
});

test("panorama verification rejects a stream shape other than two 2880-square HEVC videos plus audio", async () => {
	await assert.rejects(
		verifyAsset({
			asset: asset({
				id: "panorama",
				streams: {
					video: { count: 2, codec: "hevc", width: 2880, height: 2880 },
					audio: { count: 1 },
				},
			}),
			path: "panorama.insv",
			exists: () => true,
			hashFile: async () => fixtureHash,
			statFile: () => ({ size: fixtureBytes.length }),
			probeFile: probe([
				{ codec_type: "video", codec_name: "hevc", width: 2880, height: 2880 },
				{ codec_type: "video", codec_name: "h264", width: 2880, height: 2880 },
				{ codec_type: "audio", codec_name: "aac" },
			]),
		}),
		/panorama video streams/,
	);
});

test("downloads require an environment token and never call the network without one", async () => {
	let called = false;
	await assert.rejects(
		downloadAsset({
			asset: asset({ url: "https://example.invalid/normal.mp4" }),
			destination: "ignored.mp4",
			environment: {},
			fetchImpl: async () => {
				called = true;
			},
		}),
		/RIMECUT_PERFORMANCE_ASSET_TOKEN/,
	);
	assert.equal(called, false);
});

test("paths come from explicit arguments or scoped environment variables, and evidence cannot escape its output root", () => {
	assert.equal(
		resolveAssetPath("normal", {
			args: { normal: "given.mp4" },
			environment: {},
		}),
		"given.mp4",
	);
	assert.equal(
		resolveAssetPath("panorama", {
			args: {},
			environment: { RIMECUT_PERFORMANCE_PANORAMA: "pano.insv" },
		}),
		"pano.insv",
	);
	assert.throws(
		() => resolveAssetPath("normal", { args: {}, environment: {} }),
		/not configured/,
	);

	const root = mkdtempSync(join(tmpdir(), "rimecut-performance-"));
	try {
		assert.throws(
			() => writeEvidence({ root, output: "../escape.json", evidence: {} }),
			/inside output root/,
		);
		const output = writeEvidence({
			root,
			output: "evidence/normal.json",
			evidence: { ok: true },
		});
		assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), { ok: true });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
