/**
 * commandId idempotency (Task 0.3 of the timeline edit command
 * protocol plan).
 *
 * The `ProjectCommand.commandId` doc comment has always promised
 * idempotence + replay; this suite pins the actual semantics on the
 * TS in-memory session, mirred by the Rust twin
 * `rust/crates/rimecut-headless/tests/idempotency.rs`:
 *
 *   1. replaying an APPLIED commandId returns the cached result and
 *      does NOT bump the revision;
 *   2. reusing a commandId with a DIFFERENT payload rejects with
 *      `project-command-rejected`;
 *   3. a FAILED commandId is not memoised — retrying with the same id
 *      and a corrected envelope applies normally.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type HeadlessEngine,
	type HeadlessSession,
	type ProjectDocument,
} from "../src/headless/host";

const HASH64 = "".padEnd(64, "0");

function seedDocument(): ProjectDocument {
	return {
		projectId: "prj-idem",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH64 },
		metadata: {
			title: "Idem",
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

const updateMetadata = (revision: number, title: string) => ({
	kind: "project.update-metadata" as const,
	commandId: "cmd-idem-1",
	expectedRevision: revision,
	payload: { title },
});

describe("commandId idempotency (Task 0.3)", () => {
	test("replaying an applied commandId returns the cached result without bumping revision", async () => {
		const first = await session.apply(updateMetadata(0, "A"));
		if (first.status !== "applied") throw new Error("seed apply failed");
		const revisionAfterFirst = first.nextRevision.counter;
		expect(revisionAfterFirst).toBe(1);

		// Same commandId, same payload, stale-but-replayed envelope.
		const replay = await session.apply(updateMetadata(0, "A"));
		expect(replay.status).toBe("applied");
		if (replay.status !== "applied") return;
		expect(replay.nextRevision.counter).toBe(revisionAfterFirst);
		expect(replay.commandId).toBe("cmd-idem-1");
		// Cached result: the document is the one the first apply produced.
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(revisionAfterFirst);
		expect(snapshot.metadata.title).toBe("A");
	});

	test("reusing a commandId with a different payload rejects", async () => {
		const first = await session.apply(updateMetadata(0, "A"));
		expect(first.status).toBe("applied");

		const conflicting = await session.apply(updateMetadata(0, "B"));
		expect(conflicting.status).toBe("failed");
		if (conflicting.status !== "failed") return;
		expect(conflicting.error.code).toBe("project-command-rejected");
		// The conflicting attempt must not have mutated anything.
		const snapshot = await session.snapshot();
		expect(snapshot.metadata.title).toBe("A");
		expect(snapshot.revision.counter).toBe(1);
	});

	test("failed commands are not cached — retry with same id applies", async () => {
		// Stale revision: the command fails before any side effect.
		const failed = await session.apply({
			kind: "project.update-metadata",
			commandId: "cmd-idem-2",
			expectedRevision: 42,
			payload: { title: "X" },
		});
		expect(failed.status).toBe("failed");

		// Retry the SAME id with the correct revision: must apply (the
		// failure was not memoised as the id's outcome).
		const retried = await session.apply({
			kind: "project.update-metadata",
			commandId: "cmd-idem-2",
			expectedRevision: 0,
			payload: { title: "X" },
		});
		expect(retried.status).toBe("applied");
	});
});
