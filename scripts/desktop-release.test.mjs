import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	PUBLIC_RELEASE_TARGETS,
	validateReleaseSigningInputs,
	releaseConfiguration,
	updaterManifest,
	publicVersionSuffix,
} from "./desktop-release.mjs";

test("signing preflight reports missing names before a build without exposing key values", () => {
	expect(() => validateReleaseSigningInputs({})).toThrow(
		"RIMECUT_UPDATE_PUBLIC_KEY, TAURI_SIGNING_PRIVATE_KEY",
	);
	expect(() =>
		validateReleaseSigningInputs({
			RIMECUT_UPDATE_PUBLIC_KEY: "fixture-public",
		}),
	).toThrow("TAURI_SIGNING_PRIVATE_KEY");
	expect(() =>
		validateReleaseSigningInputs({
			RIMECUT_UPDATE_PUBLIC_KEY: "fixture-public",
			TAURI_SIGNING_PRIVATE_KEY: "fixture-private",
		}),
	).not.toThrow();
	try {
		validateReleaseSigningInputs({
			RIMECUT_UPDATE_PUBLIC_KEY: "fixture-public",
			TAURI_SIGNING_PRIVATE_KEY: " ",
		});
	} catch (error) {
		expect(error.message).not.toContain("fixture-public");
	}
});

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
		expectedTargets: PUBLIC_RELEASE_TARGETS,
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
		await mkdir(path.join(directory, "x86_64"));
		const intel = path.join(directory, "x86_64/RimeCut-x86_64.app.tar.gz");
		await writeFile(intel, "unexpected Intel artifact");
		await writeFile(`${intel}.sig`, "signature");
		await expect(updaterManifest(input)).rejects.toThrow("incomplete");
		await rm(intel);
		await rm(`${intel}.sig`);
		await rm(path.join(directory, "RimeCut_0.1.15_x64-setup.exe.sig"));
		await expect(updaterManifest(input)).rejects.toThrow("incomplete");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
