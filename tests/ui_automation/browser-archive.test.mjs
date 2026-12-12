import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractZipArchive } from "./browser-archive.mjs";

test("extracts a zip on the Windows PowerShell runner without the overwrite overload", async (t) => {
	if (process.platform !== "win32")
		return t.skip("requires Windows PowerShell");

	const directory = await mkdtemp(join(tmpdir(), "rimecut-web-e2e-zip-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const archive = join(directory, "fixture.zip");
	const destination = join(directory, "unpacked");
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
});
