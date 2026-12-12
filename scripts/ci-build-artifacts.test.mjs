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
import test from "node:test";

import {
	buildArtifactDefinitions,
	verifyBuildArtifactManifest,
	writeBuildArtifactManifest,
} from "./ci-build-artifacts.mjs";

const commit = "0123456789abcdef0123456789abcdef01234567";
const pipelineId = "42";

function createArtifactFiles(root, kind) {
	for (const [index, directory] of buildArtifactDefinitions[kind].entries()) {
		const path = join(root, directory);
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, `artifact-${index}.bin`), `${kind}-${index}`);
	}
}

test("records and verifies commit-bound build artifacts", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-build-artifacts-"));
	try {
		createArtifactFiles(root, "core-wasm");
		const { manifest, path } = writeBuildArtifactManifest({
			kind: "core-wasm",
			root,
			commit,
			pipelineId,
			jobId: "99",
		});
		assert.equal(manifest.pipelineId, 42);
		assert.equal(manifest.jobId, 99);
		assert.equal(manifest.files.length, 1);
		assert.equal(JSON.parse(readFileSync(path, "utf8")).commit, commit);
		assert.equal(
			verifyBuildArtifactManifest({
				kind: "core-wasm",
				root,
				commit,
				pipelineId,
			}).kind,
			"core-wasm",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("rejects modified files and mismatched pipeline metadata", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-build-artifacts-"));
	try {
		createArtifactFiles(root, "public-plugins");
		writeBuildArtifactManifest({
			kind: "public-plugins",
			root,
			commit,
			pipelineId,
		});
		const firstDirectory = buildArtifactDefinitions["public-plugins"][0];
		writeFileSync(join(root, firstDirectory, "artifact-0.bin"), "tampered");
		assert.throws(
			() =>
				verifyBuildArtifactManifest({
					kind: "public-plugins",
					root,
					commit,
					pipelineId,
				}),
			/file set or checksum mismatch/,
		);
		assert.throws(
			() =>
				verifyBuildArtifactManifest({
					kind: "public-plugins",
					root,
					commit,
					pipelineId: "43",
				}),
			/pipeline mismatch/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
