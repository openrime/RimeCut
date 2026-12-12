import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
	type TimelineEditCommand,
} from "../src/headless/host";
import { parseTimelineEditCommand } from "../src/headless/timeline-command";
import { trimScenePayload } from "../src/headless/edit-executors";
import seed from "./fixtures/timeline-edit-conformance.golden.json";

type Element = {
	id: string;
	type: string;
	startTime: number;
	duration: number;
	[key: string]: unknown;
};
type Track = {
	id: string;
	type: string;
	elements: Element[];
	[key: string]: unknown;
};
type Scene = {
	tracks: { main: Track; overlay: Track[]; audio: Track[] };
	[key: string]: unknown;
};
function scene(document: ProjectDocument): Scene {
	const payload = document.scenes[0].payload as { scenePayload: Scene };
	return payload.scenePayload;
}
function fixture() {
	const document = structuredClone(seed.seed) as unknown as ProjectDocument;
	const template = scene(document).tracks.main.elements[0];
	const clip = (id: string, startTime: number): Element => ({
		...structuredClone(template),
		id,
		startTime,
		duration: 100,
	});
	scene(document).tracks.main.elements = [
		clip("a", 100),
		clip("b", 300),
		clip("tail", 500),
	];
	return document;
}
function operation(
	elementId: string,
	startTime: number,
	target = "main",
	source = "main",
) {
	return {
		kind: "timeline.move",
		payload: {
			payloadVersion: 1,
			elementId,
			startTime,
			toTrackId: target,
			sourceTrackId: source,
		},
	};
}
function command(operations: unknown[], options: Record<string, unknown> = {}) {
	return parseTimelineEditCommand({
		kind: "timeline.batch",
		commandId: "group-move",
		expectedRevision: 3,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, operations, ...options },
	});
}
function requireCommand(
	value: TimelineEditCommand | null,
): TimelineEditCommand {
	if (!value) throw new Error("group move must parse");
	return value;
}
function execute(
	document: ProjectDocument,
	input: TimelineEditCommand | null,
): Scene {
	const result = trimScenePayload(
		document as unknown as Record<string, unknown>,
		requireCommand(input),
	);
	if (result.status !== "applied") throw new Error(result.detail);
	return result.scenePayload as unknown as Scene;
}

test("atomic move group computes one original-state ripple and stable append ordering", () => {
	const result = execute(
		fixture(),
		command([operation("a", 0), operation("b", 200)], {
			ripplePolicy: "close",
			pruneEmptyTracks: true,
		}),
	);
	expect(
		result.tracks.main.elements.map(({ id, startTime }) => ({ id, startTime })),
	).toEqual([
		{ id: "tail", startTime: 300 },
		{ id: "a", startTime: 0 },
		{ id: "b", startTime: 100 },
	]);
});

test("atomic cross-track swaps validate source references against the original scene", () => {
	const document = fixture();
	const main = scene(document).tracks.main;
	scene(document).tracks.overlay = [
		{
			id: "overlay",
			type: "video",
			elements: [{ ...main.elements[1], id: "other" }],
		},
	];
	const result = execute(
		document,
		command(
			[
				operation("a", 0, "overlay"),
				operation("other", 200, "main", "overlay"),
			],
			{ ripplePolicy: "close" },
		),
	);
	expect(result.tracks.main.elements.map((element) => element.id)).toEqual([
		"b",
		"tail",
		"other",
	]);
	expect(
		result.tracks.overlay[0].elements.map((element) => element.id),
	).toEqual(["a"]);
});

test("created tracks use display insertion positions and prune only empty non-main tracks", () => {
	const document = fixture();
	scene(document).tracks.overlay = [{ id: "old", type: "video", elements: [] }];
	const result = execute(
		document,
		command(
			[
				{
					kind: "timeline.add-track",
					payload: {
						payloadVersion: 1,
						type: "video",
						trackId: "first",
						name: "Video track",
						displayIndex: 0,
					},
				},
				operation("a", 0, "first"),
				operation("b", 100, "first"),
				operation("tail", 200, "first"),
			],
			{ ripplePolicy: "leave", pruneEmptyTracks: true },
		),
	);
	expect(result.tracks.overlay.map((track) => track.id)).toEqual(["first"]);
	expect(result.tracks.main.elements).toEqual([]);
	expect(result.tracks.overlay[0]).toMatchObject({
		name: "Video track",
		hidden: false,
		muted: false,
	});
	expect(
		result.tracks.overlay[0].elements.map((element) => element.id),
	).toEqual(["a", "b", "tail"]);
});

test("group failure after track creation leaves Session revision and history untouched", async () => {
	const document = fixture();
	const session = await createInMemoryEngine({
		editExecutor: async (draft, input) => trimScenePayload(draft, input),
	}).openSession({ document });
	try {
		const before = await session.snapshot();
		const input = requireCommand(
			command(
				[
					{
						kind: "timeline.add-track",
						payload: {
							payloadVersion: 1,
							type: "video",
							trackId: "new",
							displayIndex: 0,
						},
					},
					operation("a", 0, "new"),
					operation("missing", 0, "new"),
				],
				{ pruneEmptyTracks: true },
			),
		);
		expect((await session.executeEdit(input)).status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
		expect((await session.undoEdit()).status).toBe("failed");
	} finally {
		await session.dispose();
	}
});

test("group is one Session revision and one undo unit with exact tracks restored", async () => {
	const document = fixture();
	const session = await createInMemoryEngine({
		editExecutor: async (draft, input) => trimScenePayload(draft, input),
	}).openSession({ document });
	try {
		const before = await session.snapshot();
		const applied = await session.executeEdit(
			requireCommand(
				command([operation("a", 0), operation("b", 200)], {
					ripplePolicy: "close",
					pruneEmptyTracks: true,
				}),
			),
		);
		expect(applied.status).toBe("applied");
		expect((await session.snapshot()).revision.counter).toBe(
			before.revision.counter + 1,
		);
		expect((await session.undoEdit()).status).toBe("applied");
		expect((await session.snapshot()).scenes).toEqual(before.scenes);
		expect((await session.undoEdit()).status).toBe("failed");
	} finally {
		await session.dispose();
	}
});

test("invalid optional group fields and duplicate moves reject", () => {
	for (const options of [
		{ ripplePolicy: null },
		{ ripplePolicy: "bad" },
		{ pruneEmptyTracks: null },
		{ pruneEmptyTracks: "yes" },
	]) {
		expect(command([operation("a", 0)], options)).toBeNull();
	}
	const document = fixture();
	const duplicate = requireCommand(
		command([operation("a", 0), operation("a", 10)]),
	);
	expect(
		trimScenePayload(document as unknown as Record<string, unknown>, duplicate)
			.status,
	).toBe("rejected");
});

test("joined element intervals protect vacated spans from batch ripple", () => {
	const document = fixture();
	const tracks = scene(document).tracks;
	tracks.main.elements.forEach((element, index) => {
		element.startTime = [20, 40, 60][index];
		element.duration = 10;
	});
	tracks.overlay = [
		{
			id: "overlay",
			type: "video",
			elements: [{ ...tracks.main.elements[0], id: "joined", startTime: 0 }],
		},
	];
	const result = execute(
		document,
		command([operation("a", 0), operation("joined", 20, "main", "overlay")], {
			ripplePolicy: "close",
			pruneEmptyTracks: true,
		}),
	);
	expect(
		result.tracks.main.elements.map(({ id, startTime }) => ({ id, startTime })),
	).toEqual([
		{ id: "b", startTime: 30 },
		{ id: "tail", startTime: 50 },
		{ id: "a", startTime: 0 },
		{ id: "joined", startTime: 10 },
	]);
	expect(result.tracks.overlay).toEqual([]);
});

test("display index uses the evolving overlay main audio order and rejects cross-section ID reuse", () => {
	const add = (type: string, trackId: string, displayIndex: number) => ({
		kind: "timeline.add-track",
		payload: { payloadVersion: 1, type, trackId, displayIndex },
	});
	const result = execute(
		fixture(),
		command([
			add("video", "v1", 0),
			add("video", "v2", 1),
			add("audio", "a1", 99),
			add("audio", "a2", 3),
		]),
	);
	expect(result.tracks.overlay.map((track) => track.id)).toEqual([
		"v1",
		"v2",
		"track-video-2",
	]);
	expect(result.tracks.audio.map((track) => track.id)).toEqual(["a2", "a1"]);
	expect(result.tracks.audio[0]).toMatchObject({ muted: false });
	expect(result.tracks.audio[0]).not.toHaveProperty("hidden");
	const rejected = trimScenePayload(
		fixture() as unknown as Record<string, unknown>,
		requireCommand(command([add("audio", "main", 0)])),
	);
	expect(rejected.status).toBe("rejected");
});

test("batch policy overrides nested ripple-delete exactly once", () => {
	for (const ripplePolicy of ["close", "leave"] as const) {
		const result = execute(
			fixture(),
			command(
				[
					{
						kind: "timeline.ripple-delete",
						payload: { payloadVersion: 1, elementId: "a", gapPolicy: "close" },
					},
				],
				{ ripplePolicy },
			),
		);
		expect(
			result.tracks.main.elements.map(({ id, startTime }) => ({
				id,
				startTime,
			})),
		).toEqual([
			{ id: "b", startTime: ripplePolicy === "close" ? 200 : 300 },
			{ id: "tail", startTime: ripplePolicy === "close" ? 400 : 500 },
		]);
	}
});

test("closing move followed by deletion closes the selected original span", () => {
	const move = operation("a", 0);
	Object.assign(move.payload, { ripplePolicy: "close" });
	const result = execute(
		fixture(),
		command([
			move,
			{
				kind: "timeline.delete",
				payload: { payloadVersion: 1, elementId: "a" },
			},
		]),
	);
	expect(
		result.tracks.main.elements.map(({ id, startTime }) => ({ id, startTime })),
	).toEqual([
		{ id: "b", startTime: 200 },
		{ id: "tail", startTime: 400 },
	]);
});

test("move source and display index strict boundaries agree with safe integer transport", () => {
	for (const sourceTrackId of [null, "", 12]) {
		const move = operation("a", 0);
		Object.assign(move.payload, { sourceTrackId });
		expect(command([move])).toBeNull();
	}
	for (const displayIndex of [null, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
		expect(
			command([
				{
					kind: "timeline.add-track",
					payload: {
						payloadVersion: 1,
						type: "video",
						trackId: "safe",
						displayIndex,
					},
				},
			]),
		).toBeNull();
	}
	expect(
		command([
			{
				kind: "timeline.add-track",
				payload: {
					payloadVersion: 1,
					type: "video",
					trackId: "safe",
					displayIndex: Number.MAX_SAFE_INTEGER,
				},
			},
		]),
	).not.toBeNull();
});
