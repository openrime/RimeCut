import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import test from "node:test";

import {
	resolveWindowsDotnetSdk,
	WINDOWS_DOTNET_SDK_CONTRACT,
} from "./windows-dotnet-sdk.mjs";

const archiveBytes = Buffer.from("focused fake SDK archive");
const testContract = Object.freeze({
	version: "8.0.423",
	archiveUrl: "https://example.invalid/dotnet-sdk.zip",
	archiveSize: archiveBytes.length,
	archiveSha256: createHash("sha256").update(archiveBytes).digest("hex"),
	downloadConcurrency: 3,
	requestTimeoutMs: 30_000,
});

function result({ status = 0, stdout = "", error } = {}) {
	return { error, signal: null, status: error ? null : status, stdout };
}

function missingCommand() {
	return result({
		error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
	});
}

function archiveResponse(range, bytes = archiveBytes) {
	const match = /^bytes=(\d+)-(\d+)$/.exec(range);
	assert.ok(match);
	const start = Number(match[1]);
	const end = Number(match[2]);
	const body = bytes.subarray(start, end + 1);
	return new Response(body, {
		headers: {
			"content-length": String(body.length),
			"content-range": `bytes ${start}-${end}/${bytes.length}`,
		},
		status: 206,
		statusText: "OK",
	});
}

function archiveFetch(bytes = archiveBytes) {
	return async (_url, options) => archiveResponse(options.headers.Range, bytes);
}

async function withTemporaryDirectory(callback) {
	const directory = await mkdtemp(path.join(tmpdir(), "rimecut-dotnet-test-"));
	try {
		await callback(directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

test("pins the official Windows x64 SDK identity and archive digest", () => {
	assert.deepEqual(WINDOWS_DOTNET_SDK_CONTRACT, {
		version: "8.0.423",
		archiveUrl:
			"https://dotnetcli.azureedge.net/dotnet/Sdk/8.0.423/dotnet-sdk-8.0.423-win-x64.zip",
		archiveSize: 285_072_593,
		archiveSha256:
			"448ff18c9178dbfe00503eff648df106af92762d818d84b6d3d8ef9e1e7751c0",
		downloadConcurrency: 8,
		requestTimeoutMs: 15 * 60 * 1000,
	});
});

test("uses a PATH SDK only when its identity is exact", async () => {
	await withTemporaryDirectory(async (temporaryDirectory) => {
		let fetched = false;
		const resolved = await resolveWindowsDotnetSdk({
			temporaryDirectory,
			platform: "win32",
			contract: testContract,
			fetchImpl: async (...arguments_) => {
				fetched = true;
				return archiveFetch()(...arguments_);
			},
			spawnSyncImpl: (program, args) => {
				assert.equal(program, "dotnet");
				assert.deepEqual(args, ["--version"]);
				return result({ stdout: "8.0.423\r\n" });
			},
		});

		assert.deepEqual(
			JSON.parse(
				await readFile(path.join(temporaryDirectory, "global.json"), "utf8"),
			),
			{ sdk: { version: "8.0.423", rollForward: "disable" } },
		);
		assert.equal(resolved.command, "dotnet");
		assert.equal(resolved.source, "path");
		assert.equal(resolved.version, "8.0.423");
		assert.equal(fetched, false);
	});
});

test("rejects PATH SDK identity drift instead of rolling forward", async () => {
	await withTemporaryDirectory(async (temporaryDirectory) => {
		await assert.rejects(
			resolveWindowsDotnetSdk({
				temporaryDirectory,
				platform: "win32",
				contract: testContract,
				fetchImpl: archiveFetch(),
				spawnSyncImpl: () => result({ stdout: "9.0.100\n" }),
			}),
			/identity drift: expected 8\.0\.423, received 9\.0\.100/,
		);
	});
});

test("bootstraps and selects a verified SDK when PATH dotnet is missing", async () => {
	await withTemporaryDirectory(async (temporaryDirectory) => {
		const commands = [];
		const ranges = [];
		const resolved = await resolveWindowsDotnetSdk({
			temporaryDirectory,
			platform: "win32",
			contract: testContract,
			fetchImpl: async (url, options) => {
				assert.equal(url.href, testContract.archiveUrl);
				assert.equal(options.redirect, "follow");
				assert.ok(options.signal instanceof AbortSignal);
				ranges.push(options.headers.Range);
				return archiveResponse(options.headers.Range);
			},
			extractArchiveImpl: () => {},
			spawnSyncImpl: (program, args) => {
				commands.push([program, args]);
				if (program === "dotnet") return missingCommand();
				return result({ stdout: "8.0.423\n" });
			},
		});

		assert.equal(resolved.source, "bootstrap");
		assert.equal(path.basename(resolved.command), "dotnet.exe");
		assert.equal(
			resolved.environment.DOTNET_ROOT,
			path.dirname(resolved.command),
		);
		assert.equal(commands.length, 2);
		assert.equal(commands[0][0], "dotnet");
		assert.equal(commands[1][0], resolved.command);
		assert.deepEqual(ranges, ["bytes=0-7", "bytes=8-15", "bytes=16-23"]);
	});
});

test("fails closed on range identity drift and removes every partial file", async () => {
	await withTemporaryDirectory(async (temporaryDirectory) => {
		await assert.rejects(
			resolveWindowsDotnetSdk({
				temporaryDirectory,
				platform: "win32",
				contract: testContract,
				fetchImpl: async (_url, options) => {
					const response = archiveResponse(options.headers.Range);
					if (options.headers.Range === "bytes=0-7") {
						response.headers.set(
							"content-range",
							`bytes 1-8/${archiveBytes.length}`,
						);
					}
					return response;
				},
				spawnSyncImpl: () => missingCommand(),
			}),
			/Content-Range mismatch/,
		);
		assert.deepEqual(
			await readdir(path.join(temporaryDirectory, "dotnet-bootstrap")),
			[],
		);
	});
});

test("fails closed and cleans the archive on SHA-256 mismatch", async () => {
	await withTemporaryDirectory(async (temporaryDirectory) => {
		let extracted = false;
		await assert.rejects(
			resolveWindowsDotnetSdk({
				temporaryDirectory,
				platform: "win32",
				contract: { ...testContract, archiveSha256: "0".repeat(64) },
				fetchImpl: archiveFetch(),
				extractArchiveImpl: () => {
					extracted = true;
				},
				spawnSyncImpl: () => missingCommand(),
			}),
			/SHA-256 mismatch/,
		);
		assert.equal(extracted, false);
		assert.deepEqual(
			await readdir(path.join(temporaryDirectory, "dotnet-bootstrap")),
			[],
		);
	});
});

test("propagates archive extraction command failure", async () => {
	await withTemporaryDirectory(async (temporaryDirectory) => {
		let invocation = 0;
		await assert.rejects(
			resolveWindowsDotnetSdk({
				temporaryDirectory,
				platform: "win32",
				contract: testContract,
				fetchImpl: archiveFetch(),
				spawnSyncImpl: (program) => {
					invocation += 1;
					if (invocation === 1) {
						assert.equal(program, "dotnet");
						return missingCommand();
					}
					assert.equal(program, "tar.exe");
					return result({ status: 17 });
				},
			}),
			/tar\.exe failed with exit code 17/,
		);
	});
});
