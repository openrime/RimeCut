import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type * as PublicCoreWasm from "rimecut-wasm";
import type { EditOutcome } from "../packages/api/src/headless/host";
import type { ProjectDocument } from "../packages/api/src/headless";
import {
	HEADLESS_API_VERSION,
	PROJECT_SCHEMA_VERSION,
	TIMELINE_COMMAND_PAYLOAD_VERSION,
	TIMELINE_COMMAND_PROTOCOL_VERSION,
	parseTimelineEditCommand,
} from "../packages/api/src/headless";
import { createInMemoryEngine } from "../packages/api/src/headless/host";
import {
	verifyProductEvidence,
	writeProductEvidence,
} from "./product-evidence.mjs";

const root = resolve(import.meta.dir, "..");
const manifestPath = resolve(root, "tests/contracts/product-core.v1.json");
const directory = resolve(
	process.argv[2] ?? "ci-results/product-evidence/ts-session",
);
await mkdir(directory, { recursive: true });
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const requirement = manifest.required.find(
	(entry: { surface: string }) => entry.surface === "ts-session",
);
if (!requirement) throw new Error("missing ts-session requirement");
const fixture = JSON.parse(
	await readFile(resolve(root, requirement.fixture), "utf8"),
);
const commit =
	process.env.CI_COMMIT_SHA ??
	execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		encoding: "utf8",
	}).trim();

// Bun cannot execute wasm-pack's bundler-target entry. Instantiate the same
// generated module and imports used by the real-WASM contract tests.
const wasmBase = new URL("../rust/wasm/pkg/", import.meta.url);
const require = createRequire(import.meta.url);
const wasmModule = new WebAssembly.Module(
	readFileSync(new URL("rimecut_wasm_bg.wasm", wasmBase)),
);
const wasmImports: WebAssembly.Imports = {};
for (const { module: name } of WebAssembly.Module.imports(wasmModule)) {
	wasmImports[name] ??= require(fileURLToPath(new URL(name, wasmBase)));
}
const wasm = require(
	fileURLToPath(new URL("rimecut_wasm_bg.js", wasmBase)),
) as typeof PublicCoreWasm & {
	__wbg_set_wasm(exports: WebAssembly.Exports): void;
};
const instance = new WebAssembly.Instance(wasmModule, wasmImports);
wasm.__wbg_set_wasm(instance.exports);
(instance.exports.__wbindgen_start as (() => void) | undefined)?.();

// This lane verifies the TypeScript Session with the canonical Rust/WASM
// executor; it is not a production Worker/factory or executable UI test.
const engine = createInMemoryEngine({
	editExecutor: async (document, command) =>
		JSON.parse(
			wasm.executeTimelineEditJson(
				JSON.stringify(document),
				JSON.stringify(command),
			),
		) as EditOutcome,
});
const session = await engine.openSession({
	document: fixture.document as ProjectDocument,
});
const steps = [];
try {
	for (const request of fixture.commands) {
		const command = parseTimelineEditCommand(request);
		if (!command)
			throw new Error(`invalid timeline command ${request.commandId}`);
		const before = await session.snapshot();
		const response = await session.executeEdit(command);
		const after = await session.snapshot();
		steps.push({
			evidenceVersion: 1,
			caseId: requirement.caseId,
			stepId: request.commandId,
			surface: "ts-session",
			operation: "edit",
			request,
			response,
			outcome: { status: response.status },
			revisionBefore: before.revision,
			revisionAfter: after.revision,
		});
	}
	await writeProductEvidence({
		root,
		manifestPath,
		directory,
		caseId: requirement.caseId,
		surface: "ts-session",
		provenance: {
			commit,
			pipelineId: process.env.CI_PIPELINE_ID ?? "local",
			jobId: process.env.CI_JOB_ID ?? "local",
		},
		protocolVersions: {
			projectSchema: PROJECT_SCHEMA_VERSION,
			headlessApi: HEADLESS_API_VERSION,
			timelineCommand: TIMELINE_COMMAND_PROTOCOL_VERSION,
			timelineCommandPayload: TIMELINE_COMMAND_PAYLOAD_VERSION,
		},
		executor: "rust-wasm",
		providers: [],
		steps,
		finalDocument: await session.snapshot(),
	});
	const result = await verifyProductEvidence({
		root,
		manifestPath,
		directories: [directory],
		expectedCommit: commit,
		expectedPipelineId: process.env.CI_PIPELINE_ID ?? "local",
	});
	console.log(JSON.stringify({ status: "passed", ...result, directory }));
} finally {
	await session.dispose();
}
