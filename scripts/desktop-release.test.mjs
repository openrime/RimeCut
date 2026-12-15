import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
	releaseConfiguration,
	releaseManifest,
	publicVersionSuffix,
} from "./desktop-release.mjs";

test("manual release configuration needs no signing key and retains version/source identity", () => {
	const config = releaseConfiguration({
		baseVersion: "0.1.15",
		suffix: "2026-12-13-10",
		builtAt: 1000,
		endpoint: "https://example.test/latest.json",
		releaseBaseUrl: "https://example.test/releases/tag",
		downloadBaseUrl: "https://example.test/releases/download",
	});
	expect(config.version).toBe("0.1.15-2026-12-13-10");
	expect(config.bundle.createUpdaterArtifacts).toBe(false);
	expect(config.plugins["release-advisory"].endpoint).toBe(
		"https://example.test/latest.json",
	);
	expect(config.plugins["release-advisory"].downloadBaseUrl).toBe(
		"https://example.test/releases/download",
	);
	expect(publicVersionSuffix(1797076800)).toMatch(/^2026-12-12-\d\d$/);
});

test("optional downloads never weaken required distributor URL validation", () => {
	const settings = {
		baseVersion: "0.1.15",
		suffix: "build1",
		builtAt: 1000,
		endpoint: "https://example.test/latest.json",
		releaseBaseUrl: "https://example.test/releases/tag",
	};
	expect(() =>
		releaseConfiguration({ ...settings, endpoint: undefined }),
	).toThrow();
	expect(() =>
		releaseConfiguration({ ...settings, releaseBaseUrl: "" }),
	).toThrow();
	expect(() =>
		releaseConfiguration({ ...settings, downloadBaseUrl: "file:///tmp" }),
	).toThrow();
	expect(
		releaseConfiguration(settings).plugins["release-advisory"].downloadBaseUrl,
	).toBeUndefined();
});

test("manual release metadata requires exactly Windows and Apple Silicon installers", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "rimecut-releases-"));
	const params = {
		directory,
		version: "0.1.15-2026-12-12-12",
		builtAt: 1000,
		tag: "v0.1.15-2026-12-12-12",
	};
	try {
		await mkdir(path.join(directory, "mac"));
		await writeFile(
			path.join(directory, `RimeCut_${params.version}_x64-setup.exe`),
			"installer",
		);
		await expect(releaseManifest(params)).rejects.toThrow("incomplete");
		await writeFile(
			path.join(directory, "mac/RimeCut_0.1.15_aarch64.dmg"),
			"installer",
		);
		expect((await releaseManifest(params)).platforms.sort()).toEqual([
			"darwin-aarch64",
			"windows-x86_64",
		]);
		expect(
			(await releaseManifest(params)).installers["windows-x86_64"],
		).toEqual({
			file: `RimeCut_${params.version}_x64-setup.exe`,
			size: 9,
			sha256: createHash("sha256").update("installer").digest("hex"),
		});
		await writeFile(
			path.join(directory, "RimeCut_0.1.15_x86_64.dmg"),
			"unexpected Intel",
		);
		await expect(releaseManifest(params)).rejects.toThrow("unexpected");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
