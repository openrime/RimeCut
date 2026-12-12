/**
 * Session.executeEdit contract extension (Task 0.4).
 *
 * P0 adds the protocol entry point to the HeadlessSession contract.
 * The in-memory sessions do not yet execute edits (that is Phase 1's
 * executor work) — until then they MUST return a structured
 * `edit-command-unsupported` failure so hosts can degrade gracefully.
 * The Rust twin lives in
 * `rust/crates/rimecut-headless/tests/execute_edit_contract.rs`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	type HeadlessEngine,
	type HeadlessSession,
	type ProjectDocument,
	type TimelineEditCommand,
} from "../src/headless/host";

const HASH64 = "".padEnd(64, "0");

function seedDocument(): ProjectDocument {
	return {
		projectId: "prj-edit",
		schemaVersion: 2,
		revision: { counter: 3, hash: HASH64 },
		metadata: {
			title: "Edit",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 1_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		scenes: [],
	};
}

let engine: HeadlessEngine;
let session: HeadlessSession;

beforeEach(async () => {
	engine = createInMemoryEngine({
		hashFactory: async (input) =>
			`sha:${input.length.toString(16).padStart(60, "0")}`,
	});
	session = await engine.openSession({ document: seedDocument() });
});

function trimCommand(): TimelineEditCommand {
	const parsed = parseTimelineEditCommand({
		kind: "timeline.trim",
		commandId: "cmd-edit-1",
		expectedRevision: 3,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			elementId: "element-clip-a",
			duration: 90_000,
		},
	});
	if (!parsed) throw new Error("fixture trim command must parse");
	return parsed;
}

describe("Session.executeEdit contract (Task 0.4)", () => {
	test("in-memory session reports edit-command-unsupported until Phase 1 lands", async () => {
		const result = await session.executeEdit(trimCommand());
		expect(result.status).toBe("failed");
		if (result.status !== "failed") return;
		expect(result.error.code).toBe("edit-command-unsupported");
		expect(result.commandId).toBe("cmd-edit-1");
	});

	test("the failure does not mutate the document", async () => {
		await session.executeEdit(trimCommand());
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(3);
	});

	test("edit-command-unsupported is part of the closed code set", () => {
		// Import path exercises the code union; a missing member would
		// fail typecheck, and the runtime set must contain it too.
		// eslint-disable-next-line
		const codes: readonly string[] = (
			require("../src/headless") as {
				ENGINE_ERROR_CODES: readonly string[];
			}
		).ENGINE_ERROR_CODES;
		expect(codes).toContain("edit-command-unsupported");
	});
});
