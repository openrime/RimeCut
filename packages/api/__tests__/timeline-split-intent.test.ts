import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	trimScenePayload,
	type ProjectDocument,
	type TimelineEditCommand,
} from "../src/headless/host";
import fixture from "./fixtures/timeline-edit-conformance.golden.json";

type Clip = {
	id: string;
	name: string;
	startTime: number;
	duration: number;
	trimStart: number;
	trimEnd: number;
	sourceDuration: number;
	retime?: object;
	[key: string]: unknown;
};
type Scene = {
	tracks: {
		main: { id: string; elements: Clip[] };
		overlay: Array<{ id: string; elements: Clip[] }>;
	};
};
function document() {
	return structuredClone(fixture.seed) as unknown as ProjectDocument;
}
function scene(value: ProjectDocument) {
	return (value.scenes[0].payload as { scenePayload: Scene }).scenePayload;
}
function split(
	retainSide: "both" | "left" | "right",
	rightElementId = "right-1",
): TimelineEditCommand {
	const command = parseTimelineEditCommand({
		kind: "timeline.split",
		commandId: `split-${retainSide}`,
		expectedRevision: 3,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			elementId: "element-clip-a",
			sourceTrackId: "main",
			rightElementId,
			splitAtTime: 120_000,
			retainSide,
		},
	});
	if (!command) throw new Error("split intent must parse");
	return command;
}

test("split retains requested sides, source span and caller identity in one Session history unit", async () => {
	for (const side of ["both", "left", "right"] as const) {
		const input = document();
		const clip = scene(input).tracks.main.elements[0];
		Object.assign(clip, {
			sourceDuration: 600_000,
			trimStart: 20_000,
			trimEnd: 100_000,
			retime: { mode: "constant", rate: 2 },
			extension: { preserve: [1, 2] },
		});
		const session = await createInMemoryEngine({
			editExecutor: async (draft, command) => trimScenePayload(draft, command),
		}).openSession({ document: input });
		try {
			const before = await session.snapshot();
			const applied = await session.executeEdit(split(side));
			expect(applied.status).toBe("applied");
			const elements = scene(await session.snapshot()).tracks.main.elements;
			expect(elements.map((element) => element.id)).toEqual(
				side === "both"
					? ["element-clip-a", "right-1"]
					: side === "left"
						? ["element-clip-a"]
						: ["right-1"],
			);
			if (side !== "right")
				expect(elements[0]).toMatchObject({
					duration: 120_000,
					trimStart: 20_000,
					trimEnd: 340_000,
					extension: { preserve: [1, 2] },
				});
			if (side !== "left")
				expect(elements.at(-1)).toMatchObject({
					startTime: 120_000,
					duration: 120_000,
					trimStart: 260_000,
					trimEnd: 100_000,
					extension: { preserve: [1, 2] },
				});
			expect((await session.undoEdit()).status).toBe("applied");
			expect((await session.snapshot()).scenes).toEqual(before.scenes);
			expect((await session.redoEdit()).status).toBe("applied");
			expect(scene(await session.snapshot()).tracks.main.elements).toEqual(
				elements,
			);
		} finally {
			await session.dispose();
		}
	}
});

test("split rejects existing right identity and wrong source without document mutation", () => {
	for (const field of ["rightElementId", "sourceTrackId"] as const) {
		const input = document();
		const before = structuredClone(input);
		const command = split("both");
		Object.assign(command.payload, {
			[field]: field === "rightElementId" ? "element-clip-a" : "missing",
		});
		expect(
			trimScenePayload(input as unknown as Record<string, unknown>, command)
				.status,
		).toBe("rejected");
		expect(input).toEqual(before);
	}
});

test("split optional identity and retained-side fields strictly reject null and unknown values", () => {
	for (const [field, value] of [
		["rightElementId", null],
		["sourceTrackId", ""],
		["retainSide", null],
		["retainSide", "middle"],
	]) {
		const command = split("both");
		expect(
			parseTimelineEditCommand({
				...command,
				payload: { ...command.payload, [String(field)]: value },
			}),
		).toBeNull();
	}
});

test("legacy omitted split fields retain opaque animation and movement data", () => {
	const input = document();
	const original = scene(input).tracks.main.elements[0];
	Object.assign(original, {
		animations: { opacity: { keys: [{ id: "key", time: 0, value: 1 }] } },
		movements: [{ id: "legacy", unknown: true }],
	});
	const command = parseTimelineEditCommand({
		kind: "timeline.split",
		commandId: "legacy",
		expectedRevision: 3,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			elementId: original.id,
			splitAtTime: 120_000,
		},
	});
	if (!command) throw new Error("legacy split must parse");
	const result = trimScenePayload(
		input as unknown as Record<string, unknown>,
		command,
	);
	expect(result.status).toBe("applied");
	if (result.status !== "applied") return;
	const elements = (result.scenePayload as unknown as Scene).tracks.main
		.elements;
	for (const element of elements) {
		expect(element.animations).toEqual(original.animations);
		expect(element.movements).toEqual(original.movements);
	}
});
