import { expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	trimScenePayload,
	type TimelineEditCommand,
} from "../src/headless/host";
const wire = (payload: Record<string, unknown>) => ({
	kind: "timeline.edit-bookmark",
	commandId: "bookmark",
	sceneId: "scene",
	expectedRevision: 0,
	payload: { payloadVersion: 1, ...payload },
});

test("full bookmark wire preserves valid conditional actions and explicit optional clearing", () => {
	for (const payload of [
		{ action: "toggle", time: 2002, snapToFrame: true },
		{ action: "remove", time: 0 },
		{
			action: "update",
			time: 1,
			updates: { note: null, color: "#fff", duration: 0 },
		},
		{ action: "move", time: 1, toTime: 1 },
	])
		expect(parseTimelineEditCommand(wire(payload))).toEqual(wire(payload));
});

test("bookmark wire accepts the full shared maximum-safe tick range", () => {
	for (const time of [9_000_000_000_000_001, Number.MAX_SAFE_INTEGER])
		expect(
			parseTimelineEditCommand(
				wire({ action: "update", time, updates: { duration: time } }),
			),
		).not.toBeNull();
});
test("bookmark action boundaries reject unknown, missing, unsafe and wrong conditional fields", () => {
	for (const payload of [
		{ action: "unknown", time: 1 },
		{ action: "toggle", time: -1 },
		{ action: "toggle", time: 1.5 },
		{ action: "toggle", time: Number.MAX_SAFE_INTEGER + 1 },
		{ action: "toggle", time: 1, snapToFrame: null },
		{ action: "toggle", time: 1, updates: {} },
		{ action: "remove", time: 1, toTime: 2 },
		{ action: "move", time: 1 },
		{ action: "move", time: 1, toTime: null },
		{ action: "update", time: 1 },
		{ action: "update", time: 1, updates: null },
		{ action: "update", time: 1, updates: { unknown: true } },
		{ action: "update", time: 1, updates: { duration: -1 } },
	])
		expect(parseTimelineEditCommand(wire(payload))).toBeNull();
});
test("raw reference bookmark edit preserves opaque fields and frame snapping requires canonical Rust", () => {
	const document = {
		scenes: [
			{
				sceneId: "scene",
				payload: {
					id: "scene",
					tracks: {
						main: { id: "main", elements: [] },
						overlay: [],
						audio: [],
					},
					bookmarks: [
						{ time: 10, note: "old", color: "red", opaque: [1, 2] },
						{ time: 20, vendor: true },
					],
					opaqueScene: { keep: true },
				},
			},
		],
	};
	const before = structuredClone(document);
	const input = parseTimelineEditCommand(
		wire({ action: "update", time: 10, updates: { note: null, duration: 4 } }),
	);
	if (!input) throw new Error("valid command missing");
	const result = trimScenePayload(document, input);
	expect(result).toEqual({
		status: "applied",
		sceneId: "scene",
		scenePayload: {
			...before.scenes[0].payload,
			bookmarks: [
				{ time: 10, color: "red", opaque: [1, 2], duration: 4 },
				before.scenes[0].payload.bookmarks[1],
			],
		},
	});
	expect(document).toEqual(before);
	const snapped = parseTimelineEditCommand(
		wire({ action: "toggle", time: 2002, snapToFrame: true }),
	) as TimelineEditCommand;
	expect(trimScenePayload(document, snapped)).toMatchObject({
		status: "rejected",
		reason: "kind-unsupported",
	});
});
