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
	expect(() =>
		releaseConfiguration({
			...settings,
			endpoint: "http://example.test/latest.json",
			downloadBaseUrl: "http://example.test/releases/download",
		}),
	).toThrow();
	expect(() =>
		releaseConfiguration({
			...settings,
			endpoint: "https://example.test/latest.json",
			downloadBaseUrl: "http://example.test/releases/download",
			allowHttp: true,
		}),
	).toThrow();
	expect(
		releaseConfiguration({
			...settings,
			endpoint: "http://example.test/latest.json",
			releaseBaseUrl: "http://example.test/releases",
			downloadBaseUrl: "http://example.test/releases/download",
			allowHttp: true,
		}).plugins["release-advisory"],
	).toEqual({
		endpoint: "http://example.test/latest.json",
		releaseBaseUrl: "http://example.test/releases",
		downloadBaseUrl: "http://example.test/releases/download",
		allowHttp: true,
	});
	expect(
		releaseConfiguration(settings).plugins["release-advisory"].downloadBaseUrl,
	).toBeUndefined();
	expect(
		releaseConfiguration(settings).plugins["release-advisory"].allowHttp,
	).toBeUndefined();
});

test("release metadata supports either platform immediately and grows when the other installer arrives", async () => {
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
		const windowsOnly = await releaseManifest(params);
		expect(windowsOnly.platforms).toEqual(["windows-x86_64"]);
		expect(windowsOnly.installers["windows-x86_64"]).toEqual({
			file: `RimeCut_${params.version}_x64-setup.exe`,
			size: 9,
			sha256: createHash("sha256").update("installer").digest("hex"),
		});
		await writeFile(
			path.join(directory, "mac/RimeCut_0.1.15_aarch64.dmg"),
			"installer",
		);
		const bothPlatforms = await releaseManifest(params);
		expect(bothPlatforms.platforms.sort()).toEqual([
			"darwin-aarch64",
			"windows-x86_64",
		]);
		expect(bothPlatforms.installers["windows-x86_64"]).toEqual(
			windowsOnly.installers["windows-x86_64"],
		);
		await writeFile(
			path.join(directory, "RimeCut_0.1.15_x86_64.dmg"),
			"unexpected Intel",
		);
		await expect(releaseManifest(params)).rejects.toThrow("unexpected");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("release metadata rejects an empty artifact directory", async () => {
	const directory = await mkdtemp(
		path.join(tmpdir(), "rimecut-releases-empty-"),
	);
	try {
		await expect(
			releaseManifest({
				directory,
				version: "0.1.15-2026-12-12-12",
				builtAt: 1000,
				tag: "v0.1.15-2026-12-12-12",
			}),
		).rejects.toThrow("no release installers found");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
