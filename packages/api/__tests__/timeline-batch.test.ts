import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
} from "../src/headless/host";
import { parseTimelineEditCommand } from "../src/headless/timeline-command";
import { trimScenePayload } from "../src/headless/edit-executors";
import fixture from "./fixtures/timeline-edit-conformance.golden.json";

function batch(
	operations: readonly Record<string, unknown>[],
	expectedRevision = 0,
) {
	return parseTimelineEditCommand({
		kind: "timeline.batch",
		commandId: "batch-resize",
		expectedRevision,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, operations },
	});
}

test("timeline.batch applies multiple trims as one revision and one undo unit", async () => {
	const engine = createInMemoryEngine({
		editExecutor: async (document, command) =>
			trimScenePayload(document, command),
	});
	const session = await engine.openSession({
		document: fixture.seed as unknown as ProjectDocument,
	});
	const before = await session.snapshot();
	const command = batch(
		[
			{
				kind: "timeline.trim",
				payload: {
					payloadVersion: 1,
					elementId: "element-clip-a",
					duration: 100_000,
				},
			},
			{
				kind: "timeline.trim",
				payload: {
					payloadVersion: 1,
					elementId: "element-clip-a",
					duration: 90_000,
				},
			},
		],
		before.revision.counter,
	);
	if (!command) throw new Error("batch fixture must parse");
	const applied = await session.executeEdit(command);
	expect(applied.status).toBe("applied");
	if (applied.status !== "applied") return;
	expect(applied.nextRevision.counter).toBe(before.revision.counter + 1);
	expect(applied.patch.ops).toHaveLength(1);
	const undone = await session.undoEdit();
	expect(undone.status).toBe("applied");
	if (undone.status !== "applied") return;
	expect(undone.nextRevision.counter).toBe(before.revision.counter + 2);
	expect(undone.document.scenes).toEqual(before.scenes);
});

test("timeline.batch rejects a later invalid operation without partial mutation", async () => {
	const engine = createInMemoryEngine({
		editExecutor: async (document, command) =>
			trimScenePayload(document, command),
	});
	const session = await engine.openSession({
		document: fixture.seed as unknown as ProjectDocument,
	});
	const before = await session.snapshot();
	const command = batch(
		[
			{
				kind: "timeline.trim",
				payload: {
					payloadVersion: 1,
					elementId: "element-clip-a",
					duration: 100_000,
				},
			},
			{
				kind: "timeline.trim",
				payload: { payloadVersion: 1, elementId: "missing", duration: 90_000 },
			},
		],
		before.revision.counter,
	);
	if (!command) throw new Error("batch fixture must parse");
	const rejected = await session.executeEdit(command);
	expect(rejected.status).toBe("failed");
	expect(await session.snapshot()).toEqual(before);
	expect((await session.undoEdit()).status).toBe("failed");
});

test("timeline.batch rejects empty and nested operations at the protocol boundary", () => {
	const empty = parseTimelineEditCommand({
		kind: "timeline.batch",
		commandId: "empty",
		expectedRevision: 0,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, operations: [] },
	});
	const nested = parseTimelineEditCommand({
		kind: "timeline.batch",
		commandId: "nested",
		expectedRevision: 0,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			operations: [
				{
					kind: "timeline.batch",
					payload: { payloadVersion: 1, operations: [] },
				},
			],
		},
	});
	expect(empty).toBeNull();
	expect(nested).toBeNull();
});

test("timeline.trim close ripple shifts only later same-track elements", async () => {
	const document = structuredClone(fixture.seed) as unknown as ProjectDocument;
	const scene = document.scenes[0]?.payload as {
		scenePayload?: {
			tracks: { main: { elements: Array<Record<string, unknown>> } };
		};
	};
	const elements = scene.scenePayload?.tracks.main.elements;
	if (!elements) throw new Error("fixture main track missing");
	elements.push({
		id: "later",
		type: "video",
		startTime: 240_000,
		duration: 120_000,
		trimStart: 0,
		trimEnd: 0,
		params: {},
		mediaId: "m1",
		sourceDuration: 2_400_000,
	});
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => trimScenePayload(draft, command),
	}).openSession({ document });
	const command = parseTimelineEditCommand({
		kind: "timeline.trim",
		commandId: "ripple-close",
		expectedRevision: document.revision.counter,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			elementId: "element-clip-a",
			duration: 90_000,
			ripplePolicy: "close",
		},
	});
	if (!command) throw new Error("ripple trim must parse");
	const result = await session.executeEdit(command);
	expect(result.status).toBe("applied");
	const after = await session.snapshot();
	const afterScene = after.scenes[0]?.payload as {
		scenePayload: {
			tracks: { main: { elements: Array<{ id: string; startTime: number }> } };
		};
	};
	expect(
		afterScene.scenePayload.tracks.main.elements.find(
			(element) => element.id === "later",
		)?.startTime,
	).toBe(90_000);
});

test("timeline.trim leave ripple preserves later positions and rejects invalid policy", async () => {
	const document = structuredClone(fixture.seed) as unknown as ProjectDocument;
	const scene = document.scenes[0]?.payload as {
		scenePayload?: {
			tracks: { main: { elements: Array<Record<string, unknown>> } };
		};
	};
	scene.scenePayload?.tracks.main.elements.push({
		id: "later",
		type: "video",
		startTime: 240_000,
		duration: 120_000,
		trimStart: 0,
		trimEnd: 0,
		params: {},
		mediaId: "m1",
		sourceDuration: 2_400_000,
	});
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => trimScenePayload(draft, command),
	}).openSession({ document });
	const leave = parseTimelineEditCommand({
		kind: "timeline.trim",
		commandId: "ripple-leave",
		expectedRevision: document.revision.counter,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			elementId: "element-clip-a",
			duration: 90_000,
			ripplePolicy: "leave",
		},
	});
	if (!leave) throw new Error("leave trim must parse");
	expect((await session.executeEdit(leave)).status).toBe("applied");
	const after = await session.snapshot();
	const afterScene = after.scenes[0]?.payload as {
		scenePayload: {
			tracks: { main: { elements: Array<{ id: string; startTime: number }> } };
		};
	};
	expect(
		afterScene.scenePayload.tracks.main.elements.find(
			(element) => element.id === "later",
		)?.startTime,
	).toBe(240_000);
	const invalid = parseTimelineEditCommand({
		kind: "timeline.trim",
		commandId: "ripple-invalid",
		expectedRevision: after.revision.counter,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			elementId: "element-clip-a",
			duration: 80_000,
			ripplePolicy: "bad",
		},
	});
	expect(invalid).toBeNull();
});

test("timeline.batch close ripple applies selected trims before shifting the remaining track", async () => {
	const document = structuredClone(fixture.seed) as unknown as ProjectDocument;
	const scene = document.scenes[0]?.payload as {
		scenePayload?: {
			tracks: { main: { elements: Array<Record<string, unknown>> } };
		};
	};
	const elements = scene.scenePayload?.tracks.main.elements;
	if (!elements) throw new Error("fixture main track missing");
	elements[0]!.duration = 240_000;
	elements.push(
		{
			id: "selected-later",
			type: "video",
			startTime: 240_000,
			duration: 120_000,
			trimStart: 0,
			trimEnd: 0,
			params: {},
			mediaId: "m1",
			sourceDuration: 2_400_000,
		},
		{
			id: "remaining",
			type: "video",
			startTime: 360_000,
			duration: 120_000,
			trimStart: 0,
			trimEnd: 0,
			params: {},
			mediaId: "m1",
			sourceDuration: 2_400_000,
		},
	);
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => trimScenePayload(draft, command),
	}).openSession({ document });
	const command = batch(
		[
			{
				kind: "timeline.trim",
				payload: {
					payloadVersion: 1,
					elementId: "element-clip-a",
					startTime: 0,
					duration: 180_000,
					ripplePolicy: "close",
				},
			},
			{
				kind: "timeline.trim",
				payload: {
					payloadVersion: 1,
					elementId: "selected-later",
					startTime: 240_000,
					duration: 90_000,
					ripplePolicy: "close",
				},
			},
		],
		document.revision.counter,
	);
	if (!command) throw new Error("batch ripple command must parse");
	expect((await session.executeEdit(command)).status).toBe("applied");
	const after = await session.snapshot();
	const afterScene = after.scenes[0]?.payload as {
		scenePayload: {
			tracks: { main: { elements: Array<{ id: string; startTime: number }> } };
		};
	};
	expect(
		afterScene.scenePayload.tracks.main.elements.find(
			(element) => element.id === "selected-later",
		)?.startTime,
	).toBe(180_000);
	expect(
		afterScene.scenePayload.tracks.main.elements.find(
			(element) => element.id === "remaining",
		)?.startTime,
	).toBe(270_000);
});
