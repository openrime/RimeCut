import { beforeEach, describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type HeadlessEngine,
	type HeadlessSession,
	type ProjectDocument,
	type ProjectTransactionExecutor,
} from "../src/headless/host";

const HASH64 = "".padEnd(64, "0");

function seedDocument(): ProjectDocument {
	return {
		projectId: "prj-transaction",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH64 },
		metadata: {
			title: "Before",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 0,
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
	const executor: ProjectTransactionExecutor = async (document) => ({
		status: "changed",
		document: {
			...document,
			metadata: { ...document.metadata, title: "After" },
		},
		delta: {
			changes: [
				{
					path: "/metadata/title",
					before: { present: true, value: "Before" },
					after: { present: true, value: "After" },
				},
			],
		},
	});
	engine = createInMemoryEngine({
		projectTransactionExecutor: executor,
		hashFactory: async (input) =>
			`sha:${input.length.toString(16).padStart(60, "0")}`,
	});
	session = await engine.openSession({ document: seedDocument() });
});

describe("project.transaction session commit", () => {
	test("commits a native-owned delta atomically with one revision and history descriptor", async () => {
		const result = await session.apply({
			kind: "project.transaction",
			commandId: "metadata-title",
			expectedRevision: 0,
			payload: {
				payloadVersion: 1,
				history: "record",
				operations: [
					{ op: "project.update-metadata", updates: { title: "After" } },
				],
			},
		});

		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.document.metadata.title).toBe("After");
		expect(result.nextRevision.counter).toBe(1);
		expect(result.patch.ops).toEqual([
			{ op: "replace", path: "/metadata/title", value: "After" },
		]);
		expect(result.history).toMatchObject({ undoDepth: 1, redoDepth: 0 });
	});
});
