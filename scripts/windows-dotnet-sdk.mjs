import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const WINDOWS_DOTNET_SDK_CONTRACT = Object.freeze({
	version: "8.0.423",
	archiveUrl:
		"https://dotnetcli.azureedge.net/dotnet/Sdk/8.0.423/dotnet-sdk-8.0.423-win-x64.zip",
	archiveSize: 285_072_593,
	archiveSha256:
		"448ff18c9178dbfe00503eff648df106af92762d818d84b6d3d8ef9e1e7751c0",
	downloadConcurrency: 8,
	requestTimeoutMs: 15 * 60 * 1000,
});

function commandFailure(program, result) {
	if (result.error) {
		return new Error(`Failed to start ${program}: ${result.error.message}`, {
			cause: result.error,
		});
	}
	const detail = result.signal
		? `signal ${result.signal}`
		: `exit code ${result.status}`;
	return new Error(`${program} failed with ${detail}`);
}

export function runChecked(
	program,
	args,
	options = {},
	spawnSyncImpl = spawnSync,
) {
	const result = spawnSyncImpl(program, args, options);
	if (result.error || result.status !== 0) {
		throw commandFailure(program, result);
	}
	return result;
}

function exactVersion(program, version, cwd, spawnSyncImpl) {
	const result = spawnSyncImpl(program, ["--version"], {
		cwd,
		encoding: "utf8",
		windowsHide: true,
	});
	if (result.error?.code === "ENOENT") return false;
	if (result.error || result.status !== 0) {
		throw commandFailure(program, result);
	}
	const actual = result.stdout.trim();
	if (actual !== version) {
		throw new Error(
			`Windows .NET SDK identity drift: expected ${version}, received ${actual || "empty version"}`,
		);
	}
	return true;
}

function validateDownloadContract(contract) {
	if (!Number.isSafeInteger(contract.archiveSize) || contract.archiveSize <= 0) {
		throw new Error("Windows .NET SDK archive size must be a positive integer");
	}
	if (
		!Number.isSafeInteger(contract.downloadConcurrency) ||
		contract.downloadConcurrency <= 0 ||
		contract.downloadConcurrency > 32
	) {
		throw new Error(
			"Windows .NET SDK download concurrency must be an integer from 1 to 32",
		);
	}
	if (
		!Number.isSafeInteger(contract.requestTimeoutMs) ||
		contract.requestTimeoutMs <= 0
	) {
		throw new Error(
			"Windows .NET SDK request timeout must be a positive integer",
		);
	}
}

function archiveSegments(size, concurrency) {
	const count = Math.min(size, concurrency);
	const segmentSize = Math.ceil(size / count);
	return Array.from({ length: count }, (_, index) => {
		const start = index * segmentSize;
		return {
			end: Math.min(size - 1, start + segmentSize - 1),
			index,
			start,
		};
	});
}

async function downloadSegment(
	part,
	requestedUrl,
	segment,
	archiveSize,
	signal,
	fetchImpl,
) {
	const expectedLength = segment.end - segment.start + 1;
	const range = `bytes=${segment.start}-${segment.end}`;
	const response = await fetchImpl(requestedUrl, {
		headers: { Range: range },
		redirect: "follow",
		signal,
	});
	if (response.status !== 206) {
		throw new Error(
			`Windows .NET SDK range download failed for ${range}: HTTP ${response.status} ${response.statusText}`,
		);
	}
	if (!response.body) {
		throw new Error(
			`Windows .NET SDK range download returned no response body for ${range}`,
		);
	}
	if (response.url && new URL(response.url).protocol !== "https:") {
		throw new Error(
			`Windows .NET SDK download redirected outside HTTPS: ${response.url}`,
		);
	}
	const expectedContentRange = `bytes ${segment.start}-${segment.end}/${archiveSize}`;
	const contentRange = response.headers.get("content-range");
	if (contentRange !== expectedContentRange) {
		throw new Error(
			`Windows .NET SDK Content-Range mismatch: expected ${expectedContentRange}, received ${contentRange ?? "missing header"}`,
		);
	}
	const contentLength = Number(response.headers.get("content-length"));
	if (contentLength !== expectedLength) {
		throw new Error(
			`Windows .NET SDK range length mismatch for ${range}: expected ${expectedLength}, received ${Number.isFinite(contentLength) ? contentLength : "missing header"}`,
		);
	}

	const file = await open(part, "wx");
	let received = 0;
	try {
		for await (const chunk of response.body) {
			const bytes = Buffer.from(chunk);
			received += bytes.length;
			if (received > expectedLength) {
				throw new Error(
					`Windows .NET SDK range body exceeded ${expectedLength} bytes for ${range}`,
				);
			}
			await file.write(bytes);
		}
	} finally {
		await file.close();
	}
	if (received !== expectedLength) {
		throw new Error(
			`Windows .NET SDK range body was truncated for ${range}: expected ${expectedLength}, received ${received}`,
		);
	}
}

async function downloadVerifiedArchive(destination, contract, fetchImpl) {
	const requestedUrl = new URL(contract.archiveUrl);
	if (requestedUrl.protocol !== "https:") {
		throw new Error(
			`Windows .NET SDK archive must use HTTPS: ${contract.archiveUrl}`,
		);
	}

	validateDownloadContract(contract);
	const segments = archiveSegments(
		contract.archiveSize,
		contract.downloadConcurrency,
	);
	const parts = segments.map(
		(segment) => `${destination}.part-${segment.index}`,
	);
	const controller = new AbortController();
	const timeout = setTimeout(() => {
		controller.abort(
			new Error(
				`Windows .NET SDK parallel download exceeded ${contract.requestTimeoutMs} ms`,
			),
		);
	}, contract.requestTimeoutMs);
	try {
		const downloads = segments.map((segment) =>
			downloadSegment(
				parts[segment.index],
				requestedUrl,
				segment,
				contract.archiveSize,
				controller.signal,
				fetchImpl,
			),
		);
		try {
			await Promise.all(downloads);
		} catch (error) {
			controller.abort(error);
			await Promise.allSettled(downloads);
			throw error;
		}

		const digest = createHash("sha256");
		const file = await open(destination, "wx");
		try {
			for (const part of parts) {
				const input = await open(part, "r");
				try {
					for await (const chunk of input.createReadStream({
						autoClose: false,
					})) {
						const bytes = Buffer.from(chunk);
						digest.update(bytes);
						await file.write(bytes);
					}
				} finally {
					await input.close();
				}
			}
		} finally {
			await file.close();
		}

		const actual = digest.digest("hex");
		if (actual !== contract.archiveSha256) {
			throw new Error(
				`Windows .NET SDK archive SHA-256 mismatch: expected ${contract.archiveSha256}, received ${actual}`,
			);
		}
	} finally {
		clearTimeout(timeout);
		await Promise.all(parts.map((part) => rm(part, { force: true })));
	}
}

function extractArchive(archive, destination, spawnSyncImpl) {
	runChecked(
		"tar.exe",
		["-xf", archive, "-C", destination],
		{ stdio: "inherit", windowsHide: true },
		spawnSyncImpl,
	);
}

export async function resolveWindowsDotnetSdk({
	temporaryDirectory,
	platform = process.platform,
	contract = WINDOWS_DOTNET_SDK_CONTRACT,
	fetchImpl = globalThis.fetch,
	spawnSyncImpl = spawnSync,
	extractArchiveImpl = extractArchive,
} = {}) {
	if (platform !== "win32") {
		throw new Error("Windows .NET SDK resolution requires a Windows host");
	}
	if (!temporaryDirectory) {
		throw new Error(
			"Windows .NET SDK resolution requires a temporary directory",
		);
	}
	await writeFile(
		path.join(temporaryDirectory, "global.json"),
		JSON.stringify({
			sdk: {
				version: contract.version,
				rollForward: "disable",
			},
		}),
	);
	if (
		exactVersion("dotnet", contract.version, temporaryDirectory, spawnSyncImpl)
	) {
		return {
			command: "dotnet",
			environment: {
				...process.env,
				DOTNET_MULTILEVEL_LOOKUP: "0",
				DOTNET_NOLOGO: "1",
				DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
			},
			source: "path",
			version: contract.version,
		};
	}

	const bootstrapRoot = path.join(temporaryDirectory, "dotnet-bootstrap");
	const archive = path.join(
		bootstrapRoot,
		`dotnet-sdk-${contract.version}-win-x64.zip`,
	);
	const sdkRoot = path.join(bootstrapRoot, "sdk");
	await mkdir(bootstrapRoot, { recursive: true });
	try {
		await downloadVerifiedArchive(archive, contract, fetchImpl);
		await mkdir(sdkRoot);
		extractArchiveImpl(archive, sdkRoot, spawnSyncImpl);
		const command = path.join(sdkRoot, "dotnet.exe");
		if (!exactVersion(command, contract.version, sdkRoot, spawnSyncImpl)) {
			throw new Error("Bootstrapped Windows .NET SDK executable is missing");
		}
		return {
			command,
			environment: {
				...process.env,
				DOTNET_ROOT: sdkRoot,
				DOTNET_MULTILEVEL_LOOKUP: "0",
				DOTNET_NOLOGO: "1",
				DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
			},
			source: "bootstrap",
			version: contract.version,
		};
	} catch (error) {
		await rm(sdkRoot, { recursive: true, force: true });
		throw error;
	} finally {
		await rm(archive, { force: true });
	}
}
