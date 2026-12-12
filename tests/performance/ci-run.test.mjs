import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { verifyBrowserArchive } from "../../scripts/performance/prepare-chrome.mjs";

import {
	closePerformanceServer,
	chromeDriverPortForJob,
	provisionAsset,
} from "../../scripts/performance/ci-run.mjs";

test("assigns each CI job a valid deterministic ChromeDriver port", () => {
	assert.equal(chromeDriverPortForJob({ jobId: "147424" }), 27_424);
	assert.ok(chromeDriverPortForJob({ jobId: "1" }) >= 20_000);
	assert.throws(
		() => chromeDriverPortForJob({ jobId: "invalid" }),
		/CI_JOB_ID must be a non-negative integer/,
	);
});
test("provisions a streamed, verified asset through a unique temporary file", async () => {
	const cache = await mkdtemp(join(tmpdir(), "rimecut-ci-assets-"));
	const asset = {
		id: "fixture",
		file: "fixture.mp4",
		url: "https://registry.invalid/fixture.mp4",
	};
	const destination = resolve(cache, asset.file);
	const temporary = "fixture.unique.download";
	const verified = [];
	try {
		const result = await provisionAsset(asset, cache, {
			environment: { CI_JOB_TOKEN: "job-token" },
			createTemporaryName: () => temporary,
			fetchImpl: async (_url, options) => {
				assert.equal(options.headers["JOB-TOKEN"], "job-token");
				return {
					ok: true,
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("streamed bytes"));
							controller.close();
						},
					}),
				};
			},
			verify: async ({ path }) => {
				verified.push(path);
				if (path === destination) throw new Error("missing cache");
				assert.equal(readFileSync(path, "utf8"), "streamed bytes");
			},
		});
		assert.equal(result, destination);
		assert.equal(readFileSync(destination, "utf8"), "streamed bytes");
		assert.deepEqual(verified, [destination, resolve(cache, temporary)]);
		assert.equal(existsSync(resolve(cache, temporary)), false);
	} finally {
		await rm(cache, { recursive: true, force: true });
	}
});

test("cleans a failed download temporary file without deleting the cache entry", async () => {
	const cache = await mkdtemp(join(tmpdir(), "rimecut-ci-assets-"));
	const asset = {
		id: "fixture",
		file: "fixture.mp4",
		url: "https://registry.invalid/fixture.mp4",
	};
	const destination = resolve(cache, asset.file);
	const temporary = "fixture.failed.download";
	writeFileSync(destination, "cached bytes");
	try {
		await assert.rejects(
			provisionAsset(asset, cache, {
				environment: { CI_JOB_TOKEN: "job-token" },
				createTemporaryName: () => temporary,
				fetchImpl: async () => ({
					ok: true,
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("bad bytes"));
							controller.close();
						},
					}),
				}),
				verify: async ({ path }) => {
					if (path === destination) throw new Error("stale cache");
					throw new Error("SHA-256 mismatch");
				},
			}),
			/SHA-256 mismatch/,
		);
		assert.equal(readFileSync(destination, "utf8"), "cached bytes");
		assert.equal((await readdir(cache)).includes(temporary), false);
	} finally {
		await rm(cache, { recursive: true, force: true });
	}
});

test("already-closed preview server does not replace the measurement error", async () => {
	const server = createServer();
	const original = new Error("measurement preparation failed");
	await assert.rejects(
		async () => {
			try {
				throw original;
			} finally {
				await closePerformanceServer(server);
			}
		},
		(error) => error === original,
	);
});

test("reuses a verified browser archive without credentials or network", async () => {
	const cache = await mkdtemp(join(tmpdir(), "rimecut-browser-cache-"));
	const bytes = Buffer.from("verified archive bytes");
	const asset = {
		file: "chrome-win64.zip",
		sizeBytes: bytes.length,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
	const destination = join(cache, asset.file);
	try {
		writeFileSync(destination, bytes);
		assert.equal(
			await provisionAsset(asset, cache, {
				environment: {},
				verify: verifyBrowserArchive,
				fetchImpl: () => {
					throw new Error("unexpected network access");
				},
			}),
			destination,
		);
	} finally {
		await rm(cache, { recursive: true, force: true });
	}
});
