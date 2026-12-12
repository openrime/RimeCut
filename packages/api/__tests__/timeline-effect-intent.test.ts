import { expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	trimScenePayload,
} from "../src/headless/host";

const wire = (payload: Record<string, unknown>) => ({
	kind: "timeline.edit-effect",
	commandId: "effect",
	expectedRevision: 0,
	sceneId: "scene",
	payload: {
		payloadVersion: 1,
		elementId: "clip",
		sourceTrackId: "main",
		...payload,
	},
});
const effect = {
	id: "fx-new",
	type: "blur",
	enabled: true,
	params: { radius: 4 },
	vendor: { retained: true },
};
const document = () => ({
	scenes: [
		{
			sceneId: "scene",
			payload: {
				tracks: {
					main: {
						id: "main",
						elements: [
							{
								id: "clip",
								type: "video",
								effects: [
									{
										id: "old",
										type: "fade",
										enabled: true,
										params: { amount: 1 },
									},
								],
								animations: { effects: ["keep"] },
							},
						],
					},
					overlay: [],
					audio: [],
				},
			},
		},
	],
});

test("edit-effect preserves complete portable effects and raw scene fields", () => {
	const command = parseTimelineEditCommand(wire({ action: "add", effect }));
	expect(command).not.toBeNull();
	const outcome = trimScenePayload(document(), command!);
	expect(outcome).toMatchObject({ status: "applied" });
	if (outcome.status === "applied") {
		const tracks = outcome.scenePayload.tracks;
		if (typeof tracks !== "object" || tracks === null || !("main" in tracks))
			throw new Error("missing main track");
		const main = tracks.main;
		if (
			typeof main !== "object" ||
			main === null ||
			!("elements" in main) ||
			!Array.isArray(main.elements)
		)
			throw new Error("missing elements");
		expect(main.elements[0]).toMatchObject({
			effects: [expect.anything(), effect],
			animations: { effects: ["keep"] },
		});
	}
});

test("edit-effect conditionally rejects forbidden fields and runtime pixel data", () => {
	expect(
		parseTimelineEditCommand(
			wire({ action: "add", effect, effectId: "forbidden" }),
		),
	).toBeNull();
	expect(
		parseTimelineEditCommand(
			wire({
				action: "add",
				effect: { ...effect, pixel: new Uint8Array([1]) },
			}),
		),
	).toBeNull();
	expect(
		parseTimelineEditCommand(
			wire({ action: "params", effectId: "old", params: { radius: Infinity } }),
		),
	).toBeNull();
});

test("edit-effect rejects missing source element and missing effect", () => {
	const absent = parseTimelineEditCommand(
		wire({ action: "remove", effectId: "missing" }),
	)!;
	expect(trimScenePayload(document(), absent)).toMatchObject({
		status: "rejected",
		reason: "element-not-found",
	});
	const noElement = parseTimelineEditCommand(
		wire({ action: "remove", elementId: "none", effectId: "old" }),
	)!;
	expect(trimScenePayload(document(), noElement)).toMatchObject({
		status: "rejected",
		reason: "element-not-found",
	});
});

test("complete effect metadata rejects recursive pixel and runtime payloads on both incoming forms", () => {
	for (const metadata of [
		{ bytes: [0] },
		{ bitmap: { width: 1 } },
		{ nativeHandle: "handle" },
		{ buffer: [] },
		{ textureHandle: 1 },
		{ poster: "DaTa:IMAGE/png;base64,AAAA" },
		{ nested: [{ pixelData: [1, 2] }] },
	]) {
		const incoming = { ...effect, vendor: metadata };
		expect(
			parseTimelineEditCommand(wire({ action: "add", effect: incoming })),
		).toBeNull();
		expect(
			parseTimelineEditCommand(
				wire({ action: "replace-list", effects: [incoming] }),
			),
		).toBeNull();
	}
	expect(
		parseTimelineEditCommand(
			wire({ action: "params", effectId: "old", params: { bytes: "hidden" } }),
		),
	).toBeNull();
});
