import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	releaseConfiguration,
	updaterManifest,
	publicVersionSuffix,
} from "./desktop-release.mjs";

test("release configuration requires key, secure endpoint and shared base version", () => {
	const input = {
		baseVersion: "0.1.15",
		builtAt: 1797076800,
		suffix: "abc12345",
		endpoint: "https://updates.example/latest.json",
		publicKey: "public-key",
	};
	expect(releaseConfiguration(input).version).toBe("0.1.15-abc12345");
	expect(() => releaseConfiguration({ ...input, publicKey: "" })).toThrow();
	expect(() =>
		releaseConfiguration({
			...input,
			endpoint: "http://updates.example/latest.json",
		}),
	).toThrow();
	expect(() =>
		releaseConfiguration({
			...input,
			endpoint: "https://token@updates.example/latest.json",
		}),
	).toThrow();
	expect(publicVersionSuffix(1797076800)).toMatch(/^2026-12-12-\d\d$/);
});

test("manifest requires complete, unambiguous signed artifact matrix", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "rimecut-updates-"));
	const input = {
		directory,
		version: "0.1.15-2026-12-12-12",
		builtAt: 1797076800,
		assetBaseUrl: "https://example.test/assets",
		expectedTargets: ["windows-x86_64", "darwin-aarch64"],
	};
	try {
		await mkdir(path.join(directory, "aarch64"));
		for (const name of [
			"RimeCut_0.1.15_x64-setup.exe",
			"aarch64/RimeCut-aarch64.app.tar.gz",
		]) {
			await writeFile(path.join(directory, name), "artifact");
			await writeFile(path.join(directory, `${name}.sig`), "signature");
		}
		const manifest = await updaterManifest(input);
		expect(manifest.platforms["darwin-aarch64"].signature).toBe("signature");
		await rm(path.join(directory, "RimeCut_0.1.15_x64-setup.exe.sig"));
		await expect(updaterManifest(input)).rejects.toThrow("incomplete");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
