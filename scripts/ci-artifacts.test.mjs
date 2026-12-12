import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateReleaseEvidence } from "./generate-release-evidence.mjs";

const script = fileURLToPath(new URL("./ci-artifacts.mjs", import.meta.url));
const commit = "0123456789abcdef0123456789abcdef01234567";
const pipeline = "42";

function run(args, expectedStatus = 0) {
	const result = spawnSync("node", [script, ...args], {
		encoding: "utf8",
	});
	assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
	return result;
}

test("stages and verifies an exact Windows delivery set", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-artifacts-"));
	try {
		const source = join(root, "source");
		const output = join(root, "output");
		mkdirSync(join(source, "msi"), { recursive: true });
		writeFileSync(join(source, "msi", "RimeCut_0.1.15_x64_en-US.msi"), "msi");
		mkdirSync(output);
		writeFileSync(join(output, "stale.zip"), "stale");

		run([
			"stage",
			"--platform",
			"windows",
			"--source",
			source,
			"--output",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
			"--version",
			"0.1.15",
		]);
		run([
			"verify",
			"--platform",
			"windows",
			"--directory",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
		]);
		const selected = run([
			"path",
			"--platform",
			"windows",
			"--directory",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
			"--role",
			"msi",
		]);
		assert.match(selected.stdout, /RimeCut-0\.1\.15-0123456789ab\.msi/);
		assert.doesNotMatch(
			readFileSync(join(output, "SHA256SUMS"), "utf8"),
			/stale/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("stages and verifies Android APK and App Bundle", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-artifacts-"));
	try {
		const source = join(root, "source");
		const output = join(root, "output");
		mkdirSync(join(source, "apk"), { recursive: true });
		mkdirSync(join(source, "bundle"), { recursive: true });
		writeFileSync(join(source, "apk", "app-universal-release.apk"), "apk");
		writeFileSync(join(source, "bundle", "app-universal-release.aab"), "aab");

		run([
			"stage",
			"--platform",
			"android",
			"--source",
			source,
			"--output",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
			"--version",
			"0.1.15",
		]);
		run([
			"verify",
			"--platform",
			"android",
			"--directory",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
		]);
		const manifest = JSON.parse(
			readFileSync(join(output, "artifact-manifest.json"), "utf8"),
		);
		assert.deepEqual(manifest.files.map((file) => file.role).sort(), [
			"aab",
			"apk",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("rejects a modified artifact and a mismatched pipeline", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-artifacts-"));
	try {
		const source = join(root, "source");
		const output = join(root, "output");
		mkdirSync(source);
		writeFileSync(join(source, "RimeCut.dmg"), "dmg");
		run([
			"stage",
			"--platform",
			"macos",
			"--source",
			source,
			"--output",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
			"--version",
			"0.1.15",
		]);
		const manifest = JSON.parse(
			readFileSync(join(output, "artifact-manifest.json"), "utf8"),
		);
		writeFileSync(join(output, manifest.files[0].name), "tampered");
		run(
			[
				"verify",
				"--platform",
				"macos",
				"--directory",
				output,
				"--commit",
				commit,
				"--pipeline",
				pipeline,
			],
			1,
		);
		run(
			[
				"verify",
				"--platform",
				"macos",
				"--directory",
				output,
				"--commit",
				commit,
				"--pipeline",
				"43",
			],
			1,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("rejects a checksum file that does not match the manifest", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-artifacts-"));
	try {
		const source = join(root, "source");
		const output = join(root, "output");
		mkdirSync(source);
		writeFileSync(join(source, "RimeCut.dmg"), "dmg");
		run([
			"stage",
			"--platform",
			"macos",
			"--source",
			source,
			"--output",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
			"--version",
			"0.1.15",
		]);
		writeFileSync(join(output, "SHA256SUMS"), "incorrect\n");
		run(
			[
				"verify",
				"--platform",
				"macos",
				"--directory",
				output,
				"--commit",
				commit,
				"--pipeline",
				pipeline,
			],
			1,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("release verification fails closed when required evidence is missing", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-artifacts-"));
	try {
		const source = join(root, "source");
		const output = join(root, "output");
		mkdirSync(source);
		writeFileSync(join(source, "RimeCut.dmg"), "dmg");
		run([
			"stage",
			"--platform",
			"macos",
			"--source",
			source,
			"--output",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
			"--version",
			"0.1.15",
		]);
		run(
			[
				"release",
				"--directory",
				output,
				"--platform",
				"macos",
				"--commit",
				commit,
				"--pipeline",
				pipeline,
			],
			1,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("release verification rejects generated evidence without approval", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-artifacts-"));
	try {
		const source = join(root, "source");
		const output = join(root, "output");
		const evidence = join(root, "evidence");
		mkdirSync(source);
		writeFileSync(join(source, "RimeCut.dmg"), "dmg");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "rimecut-fixture",
				version: "0.0.0",
				license: "MIT",
			}),
		);
		run([
			"stage",
			"--platform",
			"macos",
			"--source",
			source,
			"--output",
			output,
			"--commit",
			commit,
			"--pipeline",
			pipeline,
			"--version",
			"0.1.15",
		]);
		generateReleaseEvidence({
			rootDirectory: root,
			outputDirectory: evidence,
			commit,
			pipelineId: pipeline,
			sourceDateEpoch: 0,
		});
		run(
			[
				"release",
				"--directory",
				output,
				"--platform",
				"macos",
				"--commit",
				commit,
				"--pipeline",
				pipeline,
				"--evidence-directory",
				evidence,
			],
			1,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
