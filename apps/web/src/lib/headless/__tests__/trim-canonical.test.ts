import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

type RawScene = {
	tracks: {
		main: { elements: Record<string, unknown>[] };
		overlay: { elements: Record<string, unknown>[] }[];
	};
};

type WrappedRawScene = { scenePayload: RawScene };

function rawScene(document: ProjectDocument): RawScene {
	// This repository-owned fixture fixes the wrapped scene shape; only its raw records vary.
	const payload = document.scenes[0].payload as WrappedRawScene;
	return payload.scenePayload;
}

test("Rust WASM trim preserves opaque scene records and restores exact history", async () => {
	const document: ProjectDocument = structuredClone(seed.seed);
	const scene = rawScene(document);
	scene.tracks.main.elements[0].effects = [
		{
			id: "fx",
			type: "vendor-effect",
			params: {},
			enabled: true,
			extension: { retained: null },
		},
	];
	scene.tracks.main.elements[0].masks = [
		{ type: "future-mask", extension: [true, null] },
	];
	scene.tracks.overlay[0].elements.push({
		id: "future",
		type: "vendor-element",
		name: "Future",
		startTime: 0,
		duration: 120000,
		opaque: { retained: true },
	});
	const expectedScenes = structuredClone(document.scenes);
	rawScene({
		...document,
		scenes: expectedScenes,
	}).tracks.main.elements[0].duration = 180000;
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome,
	}).openSession({ document });
	try {
		const before = await session.snapshot();
		const result = await session.executeEdit({
			kind: "timeline.trim",
			commandId: "raw-trim-wasm",
			expectedRevision: before.revision.counter,
			sceneId: document.scenes[0].sceneId,
			payload: {
				payloadVersion: 1,
				elementId: "element-clip-a",
				duration: 180000,
			},
		});
		expect(result.status).toBe("applied");
		const after = await session.snapshot();
		expect(rawScene(after)).toEqual(
			rawScene({ ...document, scenes: expectedScenes }),
		);
		expect(after.revision.counter).toBe(before.revision.counter + 1);
		await session.undoEdit();
		expect((await session.snapshot()).scenes).toEqual(before.scenes);
		await session.redoEdit();
		expect((await session.snapshot()).scenes).toEqual(after.scenes);
	} finally {
		await session.dispose();
	}
});
