import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	trimScenePayload,
	type ProjectDocument,
} from "../src/headless/host";
import fixture from "./fixtures/timeline-edit-conformance.golden.json";

type Clip = {
	id: string;
	startTime: number;
	duration: number;
	[key: string]: unknown;
};
type Transition = {
	id: string;
	elementAId: string;
	elementBId: string;
	[key: string]: unknown;
};
type Track = {
	id: string;
	elements: Clip[];
	transitions?: Transition[];
	[key: string]: unknown;
};
type Scene = {
	tracks: { main: Track; overlay: Track[]; audio: Track[] };
	[key: string]: unknown;
};
function scene(document: ProjectDocument) {
	return (document.scenes[0].payload as { scenePayload: Scene }).scenePayload;
}
function seed() {
	const document = structuredClone(fixture.seed) as unknown as ProjectDocument;
	const base = scene(document).tracks.main.elements[0];
	scene(document).tracks.main.elements = [
		{ ...base, id: "a", startTime: 0, duration: 100 },
		{ ...base, id: "b", startTime: 50, duration: 100 },
		{
			...base,
			id: "tail",
			startTime: 200,
			duration: 100,
			vendor: { keep: [1, true] },
		},
	];
	scene(document).tracks.main.transitions = [
		{
			id: "linked",
			elementAId: "a",
			elementBId: "tail",
			future: { remove: true },
		},
		{
			id: "untouched",
			elementAId: "tail",
			elementBId: "other",
			future: { keep: true },
		},
	];
	return document;
}
function deletion(id: string, sourceTrackId = "main") {
	return {
		kind: "timeline.delete",
		payload: {
			payloadVersion: 1,
			elementId: id,
			sourceTrackId,
			removeConnectedTransitions: true,
		},
	};
}
function batch(
	operations: unknown[],
	ripplePolicy: "close" | "leave" = "leave",
) {
	const parsed = parseTimelineEditCommand({
		kind: "timeline.batch",
		commandId: "delete-group",
		expectedRevision: 3,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			operations,
			ripplePolicy,
			pruneEmptyTracks: true,
		},
	});
	if (!parsed) throw new Error("delete intent must parse");
	return parsed;
}

test("multi-delete cleans only connected transitions and applies overlap union ripple once", async () => {
	for (const ripplePolicy of ["close", "leave"] as const) {
		const session = await createInMemoryEngine({
			editExecutor: async (draft, command) => trimScenePayload(draft, command),
		}).openSession({ document: seed() });
		try {
			const before = await session.snapshot();
			expect(
				(
					await session.executeEdit(
						batch([deletion("a"), deletion("b")], ripplePolicy),
					)
				).status,
			).toBe("applied");
			const after = await session.snapshot();
			expect(after.revision.counter).toBe(before.revision.counter + 1);
			expect(scene(after).tracks.main.elements).toEqual([
				{
					...scene(before).tracks.main.elements[2],
					startTime: ripplePolicy === "close" ? 50 : 200,
				},
			]);
			expect(scene(after).tracks.main.transitions).toEqual([
				scene(before).tracks.main.transitions![1],
			]);
			expect((await session.undoEdit()).status).toBe("applied");
			expect((await session.snapshot()).scenes).toEqual(before.scenes);
			expect((await session.redoEdit()).status).toBe("applied");
			expect((await session.snapshot()).scenes).toEqual(after.scenes);
		} finally {
			await session.dispose();
		}
	}
});

test("bad later delete leaves fields revision and history unchanged", async () => {
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) => trimScenePayload(draft, command),
	}).openSession({ document: seed() });
	try {
		const before = await session.snapshot();
		expect(
			(
				await session.executeEdit(
					batch([deletion("a"), deletion("b", "wrong")], "close"),
				)
			).status,
		).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
		expect((await session.undoEdit()).status).toBe("failed");
	} finally {
		await session.dispose();
	}
});

test("legacy deletion retains connected transition fields while explicit cleanup rejects malformed data", () => {
	const document = seed();
	const legacy = parseTimelineEditCommand({
		kind: "timeline.delete",
		commandId: "legacy",
		expectedRevision: 3,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, elementId: "a" },
	});
	if (!legacy) throw new Error("legacy command must parse");
	const result = trimScenePayload(
		document as unknown as Record<string, unknown>,
		legacy,
	);
	expect(result.status).toBe("applied");
	if (result.status === "applied")
		expect(
			(result.scenePayload as unknown as Scene).tracks.main.transitions,
		).toEqual(scene(document).tracks.main.transitions);
	(scene(document).tracks.main as Record<string, unknown>).transitions = {
		malformed: true,
	};
	expect(
		trimScenePayload(
			document as unknown as Record<string, unknown>,
			batch([deletion("a")]),
		).status,
	).toBe("rejected");
});

test("delete optional intent fields reject null and invalid types at the boundary", () => {
	for (const kind of ["timeline.delete", "timeline.ripple-delete"]) {
		for (const invalid of [
			{ sourceTrackId: null },
			{ sourceTrackId: "" },
			{ removeConnectedTransitions: null },
			{ removeConnectedTransitions: 1 },
		]) {
			expect(
				parseTimelineEditCommand({
					kind,
					commandId: "invalid",
					expectedRevision: 0,
					sceneId: "scene-main",
					payload: {
						payloadVersion: 1,
						elementId: "a",
						...(kind === "timeline.ripple-delete"
							? { gapPolicy: "close" }
							: {}),
						...invalid,
					},
				}),
			).toBeNull();
		}
	}
});

test("malformed target intervals and transition entries cannot commit a delete", () => {
	for (const mutation of [
		"negative",
		"fractional",
		"unsafe",
		"transition",
	] as const) {
		const document = seed();
		const target = scene(document).tracks.main.elements[0];
		if (mutation === "negative") target.startTime = -1;
		else if (mutation === "fractional") target.duration = 0.5;
		else if (mutation === "unsafe")
			target.duration = Number.MAX_SAFE_INTEGER + 1;
		else
			(scene(document).tracks.main as Record<string, unknown>).transitions = [
				42,
			];
		const before = structuredClone(document);
		expect(
			trimScenePayload(
				document as unknown as Record<string, unknown>,
				batch([deletion("a")]),
			).status,
		).toBe("rejected");
		expect(document).toEqual(before);
	}
});

test("ripple delete batch rejects unsafe untouched intervals without partial commit", () => {
	for (const invalid of ["bad", -1, Number.MAX_SAFE_INTEGER]) {
		const document = seed();
		Object.assign(scene(document).tracks.main.elements[2], {
			startTime: invalid,
		});
		const before = structuredClone(document);
		expect(
			trimScenePayload(
				document as unknown as Record<string, unknown>,
				batch([deletion("a")], "close"),
			).status,
		).toBe("rejected");
		expect(document).toEqual(before);
	}
});

test("ripple batch rejects raw scalar entries instead of skipping them", () => {
	const document = seed();
	(scene(document).tracks.main.elements as unknown[]).splice(1, 0, 42);
	const before = structuredClone(document);
	expect(
		trimScenePayload(
			document as unknown as Record<string, unknown>,
			batch([deletion("a")], "close"),
		).status,
	).toBe("rejected");
	expect(document).toEqual(before);
});
