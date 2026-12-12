/**
 * Phase 4 CLI↔invoke parity — TypeScript side
 * (docs/rimecut-cli-for-agent.md §4 D5, §1.2).
 *
 * Loads the shared fixture
 * `packages/api/__tests__/fixtures/cli-serve-parity.golden.json` and
 * replays the pinned contract-command journal (recorded from the CLI
 * serve NDJSON dispatch surface) through a TypeScript Session backed by the
 * same public Rust/WASM edit executor. Asserts:
 *
 * 1. every command applies (no drift in command semantics);
 * 2. revision counters advance identically;
 * 3. every revision hash equals the pinned value — byte-for-byte with
 *    the Rust engine's SHA-256 of the canonical JSON of each command
 *    envelope (both hosts hash through `canonicalJsonStringify` with
 *    JS-normalised numbers);
 * 4. the final document's canonical JSON equals the pinned string —
 *    byte-for-byte with the CLI serve path's final document.
 *
 * The identical fixture is consumed by the Rust side in
 * `rust/crates/rimecut-cli/src/serve.rs::cli_serve_parity_fixture_replay`,
 * so any drift between the CLI serve surface and the in-process invoke
 * path fails both language suites simultaneously.
 */
import { describe, expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import type { EditOutcome } from "../src/headless/host";
import {
	canonicalJsonStringify,
	createInMemoryEngine,
	parseTimelineEditCommand,
	type ProjectCommand,
	type ProjectDocument,
} from "../src/headless/host";
import fixture from "./fixtures/cli-serve-parity.golden.json";

interface ParityFixture {
	readonly document: ProjectDocument;
	/** Mixed journal: coarse `project.*` ProjectCommands and protocol
	 * `timeline.*` TimelineEditCommands in wire JSON (Task 1.4). */
	readonly commands: readonly Record<string, unknown>[];
	readonly expected: {
		readonly revisionHashes: readonly string[];
		readonly finalDocumentCanonical: string;
	};
}

const parity = fixture as unknown as ParityFixture;

async function openSession() {
	const engine = createInMemoryEngine({
		editExecutor: async (document, command) =>
			JSON.parse(
				executeTimelineEditJson(
					JSON.stringify(document),
					JSON.stringify(command),
				),
			) as EditOutcome,
	});
	return engine.openSession({ document: parity.document });
}

/** Replay one journal entry through the matching entry point. */
async function replay(
	session: Awaited<ReturnType<typeof openSession>>,
	entry: Record<string, unknown>,
) {
	if (
		entry.kind === "timeline.trim" ||
		entry.kind === "timeline.insert" ||
		entry.kind === "timeline.delete" ||
		entry.kind === "timeline.move" ||
		entry.kind === "timeline.add-track" ||
		entry.kind === "timeline.remove-track" ||
		entry.kind === "timeline.add-bookmark" ||
		entry.kind === "timeline.set-transition" ||
		entry.kind === "timeline.remove-transition" ||
		entry.kind === "timeline.set-effect" ||
		entry.kind === "timeline.remove-effect" ||
		entry.kind === "timeline.set-mask" ||
		entry.kind === "timeline.remove-mask" ||
		entry.kind === "timeline.set-animation" ||
		entry.kind === "timeline.remove-animation" ||
		entry.kind === "timeline.set-params"
	) {
		const command = parseTimelineEditCommand(entry);
		if (!command)
			throw new Error(`invalid edit command ${JSON.stringify(entry)}`);
		const result = await session.executeEdit(command);
		if (result.status !== "applied") {
			throw new Error(
				`edit ${String(entry.commandId)} failed: ${result.error.code} ${result.error.message}`,
			);
		}
		return result;
	}
	const command = entry as unknown as ProjectCommand;
	const result = await session.apply(command);
	if (result.status !== "applied") {
		throw new Error(
			`command ${command.commandId} (${command.kind}) failed: ${result.error.code} ${result.error.message}`,
		);
	}
	return result;
}

describe("Phase 4 CLI↔invoke parity — TypeScript engine replays the CLI serve journal", () => {
	test("every CLI serve journal command applies with the pinned revision hash", async () => {
		const session = await openSession();
		const hashes: string[] = [];
		for (const entry of parity.commands) {
			const result = await replay(session, entry);
			expect(result.nextRevision.counter).toBe(
				(Number(entry.expectedRevision) ?? 0) + 1,
			);
			hashes.push(result.nextRevision.hash);
		}
		expect(hashes).toEqual(parity.expected.revisionHashes);
		await session.dispose();
	});

	test("final document canonical JSON is byte-identical with the CLI serve path", async () => {
		const session = await openSession();
		for (const entry of parity.commands) {
			await replay(session, entry);
		}
		const snapshot = await session.snapshot();
		expect(canonicalJsonStringify(snapshot)).toBe(
			parity.expected.finalDocumentCanonical,
		);
		await session.dispose();
	});
});
