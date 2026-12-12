import assert from "node:assert/strict";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { test } from "bun:test";
import {
	findReusableExecutable,
	verifyBrowserArchive,
	validateBrowserVersion,
} from "../../scripts/performance/prepare-chrome.mjs";
import { extractZipArchive } from "../../tests/ui_automation/browser-archive.mjs";

test("reuses a pinned executable without replacing its in-use cache directory", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rimecut-browser-cache-"));
	const executable = join(directory, "chrome.exe");
	const contents = Buffer.from("locked chrome executable");
	await writeFile(executable, contents);
	try {
		const resolved = await findReusableExecutable({
			destination: directory,
			executable: "chrome.exe",
			label: "Chrome",
			version: "152.0.7977.75",
			inspectVersion: async () => "152.0.7977.75",
		});
		assert.deepEqual(resolved, {
			binary: executable,
			reported: "152.0.7977.75",
		});
		assert.deepEqual(await readFile(executable), contents);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("does not reuse a browser cache with a different version", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rimecut-browser-version-"));
	const executable = join(directory, "chrome.exe");
	await writeFile(executable, "old chrome executable");
	try {
		const resolved = await findReusableExecutable({
			destination: directory,
			executable: "chrome.exe",
			label: "Chrome",
			version: "152.0.7977.75",
			inspectVersion: async () => "151.0.0.0",
		});
		assert.equal(resolved, null);
		assert.equal(await readFile(executable, "utf8"), "old chrome executable");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("rejects truncated and corrupted browser archives", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rimecut-browser-"));
	const path = join(directory, "chrome-win64.zip");
	const bytes = Buffer.from("pinned archive bytes");
	const asset = {
		sizeBytes: bytes.length,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
	try {
		await writeFile(path, bytes.subarray(0, 3));
		await assert.rejects(
			verifyBrowserArchive({ asset, path }),
			/size mismatch/,
		);
		await writeFile(path, Buffer.alloc(bytes.length));
		await assert.rejects(
			verifyBrowserArchive({ asset, path }),
			/SHA-256 mismatch/,
		);
		await writeFile(path, bytes);
		await verifyBrowserArchive({ asset, path });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test.skipIf(process.platform !== "win32")(
	"extracts a ZIP with the Windows PowerShell/.NET overload available on CI",
	async () => {
		const directory = await mkdtemp(join(tmpdir(), "rimecut-browser-zip-"));
		const archive = join(directory, "fixture.zip");
		const destination = join(directory, "unpacked");
		try {
			execFileSync("powershell.exe", [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`$ErrorActionPreference='Stop'; New-Item -ItemType Directory -Path '${destination.replaceAll("'", "''")}' | Out-Null; Set-Content -LiteralPath '${join(destination, "fixture.txt").replaceAll("'", "''")}' -Value 'verified'; Compress-Archive -LiteralPath '${join(destination, "fixture.txt").replaceAll("'", "''")}' -DestinationPath '${archive.replaceAll("'", "''")}' -Force; Remove-Item -LiteralPath '${destination.replaceAll("'", "''")}' -Recurse -Force`,
			]);

			extractZipArchive(archive, destination);
			assert.equal(
				await readFile(join(destination, "fixture.txt"), "utf8"),
				"verified\r\n",
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);

test("rejects an unpinned Chrome for Testing version", () => {
	assert.throws(
		() => validateBrowserVersion("stable"),
		/RIMECUT_PERFORMANCE_BROWSER_VERSION must be a full pinned version/,
	);
});
