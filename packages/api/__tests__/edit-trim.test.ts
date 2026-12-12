/**
 * TS timeline.trim executor (Task 1.2) — twin of the Rust
 * `edit_exec.rs` slice, same command same semantics.
 *
 * The TS executor operates on the same wire shapes: locate the
 * target scene's `scenePayload`, apply the trim to the element's
 * base fields (None-ish fields keep their value), return the
 * re-encoded payload for commit. Rejections mirror the Rust reason
 * slugs so the shared golden conformance (Task 1.3) compares equal.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	type HeadlessEngine,
	type HeadlessSession,
	type ProjectDocument,
} from "../src/headless/host";
import { trimScenePayload } from "../src/headless/edit-executors";

const HASH64 = "".padEnd(64, "0");

function scenePayload(): Record<string, unknown> {
	return {
		id: "scene-main",
		name: "main",
		isMain: true,
		order: 0,
		tracks: {
			overlay: [],
			main: {
				type: "video",
				id: "track-video-1",
				name: "Main",
				hidden: false,
				elements: [
					{
						type: "video",
						id: "element-clip-a",
						name: "clip",
						startTime: 0,
						duration: 240_000,
						trimStart: 0,
						trimEnd: 0,
						params: {},
						mediaId: "m1",
						sourceDuration: 2_400_000,
					},
				],
			},
			audio: [],
		},
		bookmarks: [],
		createdAt: "2026-10-13T00:00:00Z",
		updatedAt: "2026-10-13T00:00:00Z",
	};
}

function seedDocument(): ProjectDocument {
	return {
		projectId: "prj-trim",
		schemaVersion: 2,
		revision: { counter: 3, hash: HASH64 },
		metadata: {
			title: "Trim",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.5.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 4_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		scenes: [
			{
				sceneId: "scene-main",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: HASH64,
				payload: {
					sceneId: "scene-main",
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: HASH64,
					scenePayload: scenePayload(),
				},
			},
		],
	};
}

let engine: HeadlessEngine;
let session: HeadlessSession;

beforeEach(async () => {
	engine = createInMemoryEngine({
		hashFactory: async (input) =>
			`sha:${input.length.toString(16).padStart(60, "0")}`,
		editExecutor: (document, command) =>
			Promise.resolve(trimScenePayload(document, command)),
	});
	session = await engine.openSession({ document: seedDocument() });
});

const trimCommand = (id: string, revision: number, duration: number) => {
	const parsed = parseTimelineEditCommand({
		kind: "timeline.trim",
		commandId: id,
		expectedRevision: revision,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, elementId: "element-clip-a", duration },
	});
	if (!parsed) throw new Error("fixture trim must parse");
	return parsed;
};

describe("TS executor pure slice (trimScenePayload)", () => {
	test("applies duration trim to the target element", () => {
		const document = seedDocument();
		const outcome = trimScenePayload(
			document as unknown as Record<string, unknown>,
			trimCommand("cmd-1", 3, 180_000),
		);
		if (outcome.status !== "applied") throw new Error(outcome.detail);
		const element = (
			outcome.scenePayload as Record<string, never> as {
				tracks: { main: { elements: Array<{ duration: number }> } };
			}
		).tracks.main.elements[0];
		expect(element.duration).toBe(180_000);
	});

	test("unknown element rejects with the shared reason slug", () => {
		const document = seedDocument();
		const parsed = parseTimelineEditCommand({
			kind: "timeline.trim",
			commandId: "cmd-2",
			expectedRevision: 3,
			sceneId: "scene-main",
			payload: { payloadVersion: 1, elementId: "nope", duration: 1 },
		});
		if (!parsed) throw new Error("parse");
		const outcome = trimScenePayload(
			document as unknown as Record<string, unknown>,
			parsed,
		);
		expect(outcome.status).toBe("rejected");
		if (outcome.status === "rejected") {
			expect(outcome.reason).toBe("element-not-found");
		}
	});
});

describe("TS session executeEdit (Task 1.2)", () => {
	test("applied result bumps revision and carries the document", async () => {
		const result = await session.executeEdit(trimCommand("cmd-t1", 3, 180_000));
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.nextRevision.counter).toBe(4);
		expect(result.commandId).toBe("cmd-t1");
		expect(result.undoToken.length).toBeGreaterThan(0);
		const scene = result.document.scenes[0];
		const element = (
			scene.payload.scenePayload as {
				tracks: { main: { elements: Array<{ duration: number }> } };
			}
		).tracks.main.elements[0];
		expect(element.duration).toBe(180_000);
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(4);
	});

	test("trims a bare persisted scene and returns a usable patch", async () => {
		const document = seedDocument();
		const original = document.scenes[0];
		const bare = {
			...document,
			scenes: [{ ...original, payload: scenePayload() }],
		};
		const compatible = await createInMemoryEngine({
			hashFactory: async (input) =>
				`sha:${input.length.toString(16).padStart(60, "0")}`,
			editExecutor: async (current, command) =>
				trimScenePayload(current, command),
		}).openSession({ document: bare });
		const result = await compatible.executeEdit(
			trimCommand("bare-trim", 3, 180_000),
		);
		if (result.status !== "applied") throw new Error(JSON.stringify(result));
		expect(result.document.scenes[0].payload).not.toHaveProperty(
			"scenePayload",
		);
		expect(result.document.scenes[0].payload.tracks).toBeDefined();
		expect(result.patch.ops).toEqual([
			{
				op: "replace",
				path: "/scenes/0/payload",
				value: result.document.scenes[0].payload,
			},
		]);
	});

	test("stale revision rejects without mutation", async () => {
		const result = await session.executeEdit(trimCommand("cmd-t2", 99, 1));
		expect(result.status).toBe("failed");
		if (result.status !== "failed") return;
		expect(result.error.code).toBe("project-revision-stale");
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(3);
	});

	test("missing element rejects without mutation", async () => {
		const parsed = parseTimelineEditCommand({
			kind: "timeline.trim",
			commandId: "cmd-t3",
			expectedRevision: 3,
			sceneId: "scene-main",
			payload: { payloadVersion: 1, elementId: "element-missing", duration: 1 },
		});
		if (!parsed) throw new Error("parse");
		const result = await session.executeEdit(parsed);
		expect(result.status).toBe("failed");
		if (result.status !== "failed") return;
		expect(result.error.code).toBe("project-command-rejected");
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(3);
	});

	test("replaying applied edit returns cached result without bump", async () => {
		await session.executeEdit(trimCommand("cmd-t4", 3, 180_000));
		const replay = await session.executeEdit(trimCommand("cmd-t4", 3, 180_000));
		expect(replay.status).toBe("applied");
		if (replay.status !== "applied") return;
		expect(replay.nextRevision.counter).toBe(4);
		const snapshot = await session.snapshot();
		expect(snapshot.revision.counter).toBe(4);
	});

	test("same id different payload rejects", async () => {
		await session.executeEdit(trimCommand("cmd-t5", 3, 180_000));
		const conflict = await session.executeEdit(
			trimCommand("cmd-t5", 3, 90_000),
		);
		expect(conflict.status).toBe("failed");
		if (conflict.status !== "failed") return;
		expect(conflict.error.code).toBe("project-command-rejected");
	});
});
