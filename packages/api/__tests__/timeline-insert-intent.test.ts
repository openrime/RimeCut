import { expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	type TimelineEditCommand,
} from "../src/headless";
function command() {
	const element = {
		id: "clip",
		type: "video",
		name: "Clip",
		mediaId: "m",
		startTime: 0,
		duration: 120000,
		trimStart: 0,
		trimEnd: 0,
		params: { a: 1, b: true },
	};
	return {
		kind: "timeline.insert",
		commandId: "insert-intent",
		sceneId: "scene",
		expectedRevision: 0,
		payload: {
			payloadVersion: 1,
			element,
			elementData: {
				...element,
				params: { b: true, a: 1 },
				hidden: false,
				opaque: { keep: [1, 2] },
			},
			placement: { mode: "auto", newTrackId: "new" },
			mediaMetadata: { width: 320, height: 180, fps: 30 },
			insertionDefaults: {
				params: { supplied: true },
				canvasSize: { width: 640, height: 360 },
			},
		},
	};
}
test("complete insert boundary preserves opaque fields and structural param equality", () => {
	const input = command();
	expect(parseTimelineEditCommand(input)).toEqual(
		input as unknown as TimelineEditCommand,
	);
	const explicit = {
		...input,
		payload: {
			...input.payload,
			placement: { mode: "explicit", trackId: "main" },
		},
	};
	expect(parseTimelineEditCommand(explicit)).toEqual(
		explicit as unknown as TimelineEditCommand,
	);
});
test("complete insert boundary rejects null, incomplete intent, bad projection and unsafe dimensions", () => {
	for (const changes of [
		{ placement: null },
		{ elementData: null },
		{ elementData: undefined },
		{ mediaMetadata: null },
		{ insertionDefaults: null },
		{ trackId: "main" },
		{ beforeElementId: "other" },
		{ placement: { mode: "auto", newTrackId: "" } },
		{ placement: { mode: "auto", newTrackId: "new", insertIndex: -1 } },
		{ mediaMetadata: { width: 0 } },
		{ insertionDefaults: { canvasSize: { width: 1, height: 0 } } },
		{ elementData: { ...command().payload.elementData, id: "different" } },
	]) {
		const input = command();
		expect(
			parseTimelineEditCommand({
				...input,
				payload: { ...input.payload, ...changes },
			}),
		).toBeNull();
	}
});
test("legacy insert still requires trackId and forbids rich inputs without placement", () => {
	const input = command();
	expect(
		parseTimelineEditCommand({
			...input,
			payload: {
				payloadVersion: 1,
				trackId: "main",
				element: input.payload.element,
			},
		}),
	).not.toBeNull();
	expect(
		parseTimelineEditCommand({
			...input,
			payload: { payloadVersion: 1, element: input.payload.element },
		}),
	).toBeNull();
	expect(
		parseTimelineEditCommand({
			...input,
			payload: {
				payloadVersion: 1,
				trackId: "main",
				element: input.payload.element,
				elementData: input.payload.elementData,
			},
		}),
	).toBeNull();
});
