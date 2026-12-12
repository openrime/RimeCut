import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
	generateReleaseEvidence,
	validateReleaseEvidenceDocuments,
} from "./generate-release-evidence.mjs";
const commit = "0123456789abcdef0123456789abcdef01234567";

function fixtureRoot() {
	const root = mkdtempSync(join(tmpdir(), "rimecut-release-evidence-"));
	mkdirSync(join(root, "packages", "example"), { recursive: true });
	mkdirSync(join(root, "packages", "policy-only-package"), {
		recursive: true,
	});
	mkdirSync(join(root, "rust", "example"), { recursive: true });
	mkdirSync(join(root, "scripts"), { recursive: true });
	mkdirSync(join(root, "rust", "crates", "telemetry-parser"), {
		recursive: true,
	});
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			name: "rimecut",
			version: "1.0.0",
			license: "Apache-2.0",
		}),
	);
	writeFileSync(
		join(root, "packages", "example", "package.json"),
		JSON.stringify({
			name: "@rimecut/example",
			version: "1.2.3",
			license: "MIT",
		}),
	);
	writeFileSync(
		join(root, "rust", "example", "Cargo.toml"),
		'[package]\nname = "example-crate"\nversion = "0.1.0"\nlicense = "Apache-2.0"\n',
	);
	writeFileSync(
		join(root, "packages", "policy-only-package", "package.json"),
		JSON.stringify({
			name: "@rimecut/policy-only-package",
			version: "0.9.0",
			license: "MIT",
		}),
	);
	writeFileSync(
		join(root, "rust", "crates", "telemetry-parser", "Cargo.toml"),
		'[package]\nname = "telemetry-parser"\nversion = "0.1.0"\nlicense = "MIT"\n',
	);
	writeFileSync(
		join(root, "scripts", "license-policy.json"),
		JSON.stringify({
			schemaVersion: 1,
			projectLicense: "Apache-2.0",
			thirdParty: ["@rimecut/policy-only-package"],
			thirdPartyCargoSources: ["rust/crates/telemetry-parser"],
		}),
	);
	writeFileSync(
		join(root, "model-source.txt"),
		"model-commit=abc123\nmodel-sha256=def456\nmodel-size=42\nmodel-url=https://example.invalid/model.onnx\n",
	);
	return root;
}

test("generates four deterministic evidence documents", () => {
	const root = fixtureRoot();
	try {
		const output = join(root, "evidence");
		const options = {
			rootDirectory: root,
			outputDirectory: output,
			commit,
			pipelineId: "42",
			sourceDateEpoch: 0,
			modelSource: join(root, "model-source.txt"),
		};
		generateReleaseEvidence(options);
		const first = readFileSync(join(output, "sbom.spdx.json"), "utf8");
		generateReleaseEvidence(options);
		assert.equal(readFileSync(join(output, "sbom.spdx.json"), "utf8"), first);
		for (const name of [
			"sbom.spdx.json",
			"license-inventory.json",
			"model-inventory.json",
			"patent-review.json",
		]) {
			const evidence = JSON.parse(readFileSync(join(output, name), "utf8"));
			assert.equal(evidence.schemaVersion, 1);
			assert.equal(evidence.commit, commit);
			assert.equal(evidence.pipelineId, 42);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("normalizes self-owned packages to Apache-2.0 and preserves explicit third-party licenses", () => {
	const root = fixtureRoot();
	try {
		const output = join(root, "evidence");
		generateReleaseEvidence({
			rootDirectory: root,
			outputDirectory: output,
			commit,
			pipelineId: "42",
			sourceDateEpoch: 0,
			modelSource: join(root, "model-source.txt"),
		});
		const license = JSON.parse(
			readFileSync(join(output, "license-inventory.json"), "utf8"),
		);
		assert.equal(
			license.items.find((item) => item.id === "@rimecut/example").license,
			"Apache-2.0",
		);
		assert.equal(
			license.items.find((item) => item.id === "example-crate").license,
			"Apache-2.0",
		);
		assert.equal(
			license.items.find((item) => item.id === "@rimecut/policy-only-package")
				.license,
			"MIT",
		);
		assert.equal(
			license.items.find((item) => item.id === "telemetry-parser").license,
			"MIT",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("records unresolved release decisions instead of inventing approval", () => {
	const root = fixtureRoot();
	try {
		const output = join(root, "evidence");
		generateReleaseEvidence({
			rootDirectory: root,
			outputDirectory: output,
			commit,
			pipelineId: "42",
			sourceDateEpoch: 0,
			modelSource: join(root, "model-source.txt"),
		});
		const license = JSON.parse(
			readFileSync(join(output, "license-inventory.json"), "utf8"),
		);
		const model = JSON.parse(
			readFileSync(join(output, "model-inventory.json"), "utf8"),
		);
		const patent = JSON.parse(
			readFileSync(join(output, "patent-review.json"), "utf8"),
		);
		assert.deepEqual(license.unresolved, []);
		assert.equal(model.items[0].redistributionStatus, "review-required");
		assert.equal(patent.approvalStatus, "pending");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("emits canonical ecosystem and preserves unresolved review status", () => {
	const root = fixtureRoot();
	try {
		const output = join(root, "evidence");
		generateReleaseEvidence({
			rootDirectory: root,
			outputDirectory: output,
			commit,
			pipelineId: "42",
			sourceDateEpoch: 0,
			modelSource: join(root, "model-source.txt"),
		});
		const license = JSON.parse(
			readFileSync(join(output, "license-inventory.json"), "utf8"),
		);
		assert.ok(license.items.every((item) => item.ecosystem));
		assert.equal(
			license.items.some((item) => item.ecossystem),
			false,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("strict validation rejects pending review and accepts explicit approval", () => {
	const root = fixtureRoot();
	try {
		const documents = generateReleaseEvidence({
			rootDirectory: root,
			outputDirectory: join(root, "evidence"),
			commit,
			pipelineId: "42",
			sourceDateEpoch: 0,
			modelSource: join(root, "model-source.txt"),
		});
		assert.throws(
			() =>
				validateReleaseEvidenceDocuments(documents, {
					commit,
					pipelineId: "42",
				}),
			/invalid or incomplete SPDX SBOM/,
		);
		const approved = structuredClone(documents);
		approved["sbom.spdx.json"].completenessStatus = "complete";
		approved["sbom.spdx.json"].unresolved = [];
		approved["model-inventory.json"].unresolved = [];
		approved["model-inventory.json"].items[0].license = "MIT";
		approved["model-inventory.json"].items[0].redistributionStatus = "approved";
		approved["patent-review.json"].approvalStatus = "approved";
		approved["patent-review.json"].reviewer = "reviewer@example.invalid";
		approved["patent-review.json"].reviewedAt = "2026-08-30T00:00:00.000Z";
		approved["patent-review.json"].unresolved = [];
		const ownedLicense = approved["license-inventory.json"].items.find(
			(item) => item.id === "@rimecut/example",
		);
		ownedLicense.license = "LicenseRef-Proprietary";
		assert.throws(
			() =>
				validateReleaseEvidenceDocuments(approved, {
					commit,
					pipelineId: "42",
				}),
			/unapproved LicenseRef entries/,
		);
		ownedLicense.license = "Apache-2.0";
		assert.equal(
			validateReleaseEvidenceDocuments(approved, { commit, pipelineId: "42" }),
			approved,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
