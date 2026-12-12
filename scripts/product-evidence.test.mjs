import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	canonicalJson,
	digest,
	verifyProductEvidence,
	writeProductEvidence,
} from "./product-evidence.mjs";

const root = resolve(import.meta.dir, "..");
const manifestPath = join(root, "tests/contracts/product-core.v1.json");
const fixturePath = join(
	root,
	"packages/api/__tests__/fixtures/cli-serve-parity.golden.json",
);
const temporary = [];
afterEach(async () => {
	await Promise.all(
		temporary
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

// Comparator unit fixtures are deliberately data-only. They do not invoke an executor.
async function evidence() {
	const directory = await mkdtemp(join(tmpdir(), "rimecut-evidence-"));
	temporary.push(directory);
	const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
	const final = JSON.parse(fixture.expected.finalDocumentCanonical);
	const steps = fixture.commands.map((request, index) => {
		const before =
			index === 0
				? fixture.document.revision
				: {
						counter: index,
						hash: fixture.expected.revisionHashes[index - 1],
					};
		const after = {
			counter: index + 1,
			hash: fixture.expected.revisionHashes[index],
		};
		return {
			evidenceVersion: 1,
			caseId: "cli-edit-journal",
			stepId: request.commandId,
			surface: "ts-session",
			operation: "edit",
			request,
			response: {
				status: "applied",
				commandId: request.commandId,
				nextRevision: after,
				patch: { ops: [] },
				undoToken: request.commandId,
				document: { ...fixture.document, revision: after },
			},
			outcome: { status: "applied" },
			revisionBefore: before,
			revisionAfter: after,
		};
	});
	await writeProductEvidence({
		root,
		manifestPath,
		directory,
		caseId: "cli-edit-journal",
		surface: "ts-session",
		provenance: { commit: "a".repeat(40), pipelineId: "123", jobId: "456" },
		protocolVersions: JSON.parse(await readFile(manifestPath, "utf8"))
			.protocolVersions,
		executor: "rust-wasm",
		providers: [],
		steps,
		finalDocument: final,
	});
	return directory;
}
async function verify(directory) {
	return verifyProductEvidence({
		root,
		manifestPath,
		directories: [directory],
		expectedCommit: "a".repeat(40),
		expectedPipelineId: "123",
	});
}
async function tamper(directory, file, mutate, reseal = true) {
	const path = join(directory, file);
	const before = await readFile(path, "utf8");
	const content = mutate(before);
	await writeFile(path, content);
	if (reseal) {
		const runPath = join(directory, "run.json");
		const run = JSON.parse(await readFile(runPath, "utf8"));
		run.artifacts[file] = digest(content);
		await writeFile(runPath, JSON.stringify(run));
	}
}

describe("pinned journal oracle consistency gate", () => {
	test("accepts the pinned oracle, preserving array order and canonical object keys", async () => {
		const directory = await evidence();
		expect(await verify(directory)).toEqual({ runs: 1, steps: 9 });
		expect(canonicalJson({ z: 1, a: [2, 1] })).toBe('{"a":[2,1],"z":1}');
	});
	test("rejects a forged revision even with a recomputed artifact digest", async () => {
		const directory = await evidence();
		await tamper(directory, "steps.ndjson", (text) => {
			const steps = text
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
			steps[0].revisionAfter.counter = 99;
			return `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`;
		});
		await expect(verify(directory)).rejects.toThrow(
			/cli-1.*revision|revision.*cli-1/,
		);
	});
	test("rejects missing, duplicated and reordered journal steps", async () => {
		for (const mode of ["missing", "duplicate", "reorder"]) {
			const directory = await evidence();
			await tamper(directory, "steps.ndjson", (text) => {
				const lines = text.trimEnd().split("\n");
				if (mode === "missing") lines.pop();
				if (mode === "duplicate") lines[1] = lines[0];
				if (mode === "reorder") [lines[0], lines[1]] = [lines[1], lines[0]];
				return `${lines.join("\n")}\n`;
			});
			await expect(verify(directory)).rejects.toThrow(/steps|stepId/);
		}
	});
	test("rejects truncated output instead of accepting a partial final line", async () => {
		const directory = await evidence();
		await tamper(directory, "steps.ndjson", (text) => text.slice(0, -12));
		await expect(verify(directory)).rejects.toThrow(/NDJSON|JSON/);
	});
	test("rejects document content drift and reports its JSON pointer", async () => {
		const directory = await evidence();
		await tamper(directory, "snapshots/final.json", (text) => {
			const document = JSON.parse(text);
			document.scenes[0].payload.tracks.overlay[0].elements[0].duration = 1;
			return JSON.stringify(document);
		});
		await expect(verify(directory)).rejects.toThrow(
			/\/scenes\/0\/payload\/tracks\/overlay\/0\/elements\/0\/duration/,
		);
	});
	test("rejects modified artifacts and missing required runs", async () => {
		const directory = await evidence();
		await tamper(
			directory,
			"snapshots/final.json",
			(text) => `${text} `,
			false,
		);
		await expect(verify(directory)).rejects.toThrow(/digest/);
		await expect(
			verifyProductEvidence({ root, manifestPath, directories: [] }),
		).rejects.toThrow(/missing/);
	});
	test("rejects duplicate surface/case evidence", async () => {
		const directory = await evidence();
		await expect(
			verifyProductEvidence({
				root,
				manifestPath,
				directories: [directory, directory],
			}),
		).rejects.toThrow(/duplicate/);
	});
	test("rejects cross-commit and cross-pipeline evidence", async () => {
		const directory = await evidence();
		await expect(
			verifyProductEvidence({
				root,
				manifestPath,
				directories: [directory],
				expectedCommit: "b".repeat(40),
			}),
		).rejects.toThrow(/commit/);
		await expect(
			verifyProductEvidence({
				root,
				manifestPath,
				directories: [directory],
				expectedPipelineId: "999",
			}),
		).rejects.toThrow(/pipeline/);
	});
	test("rejects missing executor/provider declarations and unsafe artifact paths", async () => {
		for (const field of ["executor", "providers", "unsafePath"]) {
			const directory = await evidence();
			const path = join(directory, "run.json");
			const run = JSON.parse(await readFile(path, "utf8"));
			if (field === "unsafePath")
				run.artifacts["../outside.json"] = "0".repeat(64);
			else delete run[field];
			await writeFile(path, JSON.stringify(run));
			await expect(verify(directory)).rejects.toThrow(
				/executor|providers|artifact/,
			);
		}
	});
	test("rejects incomplete raw edit responses even when summary fields match", async () => {
		const directory = await evidence();
		await tamper(directory, "steps.ndjson", (text) => {
			const steps = text
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
			delete steps[0].response.patch;
			return `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`;
		});
		await expect(verify(directory)).rejects.toThrow(/response\/patch/);
	});
	test("rejects files not declared in the evidence bundle", async () => {
		const directory = await evidence();
		await writeFile(
			join(directory, "unlisted.txt"),
			"must not ride along with verified artifacts",
		);
		await expect(verify(directory)).rejects.toThrow(/unlisted/);
	});
	test("rejects unsupported assertion claims in the requirement manifest", async () => {
		const directory = await evidence();
		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		manifest.required[0].assertions.push("production-cli");
		const customManifest = join(directory, "requirements.json");
		await writeFile(customManifest, JSON.stringify(manifest));
		const runPath = join(directory, "run.json");
		const run = JSON.parse(await readFile(runPath, "utf8"));
		run.requirementsDigest = digest(JSON.stringify(manifest));
		await writeFile(runPath, JSON.stringify(run));
		await expect(
			verifyProductEvidence({
				root,
				manifestPath: customManifest,
				directories: [directory],
			}),
		).rejects.toThrow(/assertions/);
	});
	test("refuses symlinked output directories without touching outside files", async () => {
		const directory = await evidence();
		const run = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
		const steps = (await readFile(join(directory, "steps.ndjson"), "utf8"))
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		const finalDocument = JSON.parse(
			await readFile(join(directory, "snapshots/final.json"), "utf8"),
		);
		const outside = await mkdtemp(join(tmpdir(), "rimecut-outside-"));
		temporary.push(outside);
		await writeFile(join(outside, "final.json"), "untouched");
		await rm(join(directory, "snapshots"), { recursive: true });
		await symlink(
			outside,
			join(directory, "snapshots"),
			process.platform === "win32" ? "junction" : "dir",
		);
		await expect(
			writeProductEvidence({
				root,
				manifestPath,
				directory,
				...run,
				steps,
				finalDocument,
			}),
		).rejects.toThrow(/symbolic|artifact/);
		expect(await readFile(join(outside, "final.json"), "utf8")).toBe(
			"untouched",
		);
		await expect(verify(directory)).rejects.toThrow(/symbolic|artifact/);
	});
	test("rejects raw response/outcome disagreement", async () => {
		const directory = await evidence();
		await tamper(directory, "steps.ndjson", (text) =>
			text.replace(
				'"response":{"status":"applied"',
				'"response":{"status":"failed"',
			),
		);
		await expect(verify(directory)).rejects.toThrow(/response/);
	});
});
