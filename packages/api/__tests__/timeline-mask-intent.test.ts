import { expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	trimScenePayload,
	type TimelineEditCommand,
	type TimelineEditMaskPayload,
	type TimelinePortableMask,
} from "../src/headless/host";

interface FixtureElement {
	id: string;
	type: string;
	futureElement: { keep: boolean };
	masks: TimelinePortableMask[];
	animations: Record<string, unknown>;
}
interface FixtureScene {
	futureScene: { keep: number[] };
	tracks: {
		main: { id: string; futureTrack: string; elements: FixtureElement[] };
		overlay: { id: string; elements: Record<string, unknown>[] }[];
		audio: unknown[];
	};
}
interface FixtureDocument {
	futureDocument: boolean;
	scenes: {
		sceneId: string;
		payload: {
			schemaVersion: number;
			futureWrapper: string;
			scenePayload: FixtureScene;
		};
	}[];
	[key: string]: unknown;
}
const wire = (payload: Record<string, unknown>) => ({
	kind: "timeline.edit-mask",
	commandId: "mask",
	expectedRevision: 0,
	sceneId: "scene",
	payload: {
		payloadVersion: 1,
		elementId: "clip",
		sourceTrackId: "main",
		...payload,
	},
});
const point = (id: string, x = 0) => ({
	id,
	x,
	y: 0,
	inX: 0,
	inY: 0,
	outX: 0,
	outY: 0,
	vendor: { retained: [true] },
});
const mask: TimelinePortableMask = {
	id: "mask",
	type: "freeform",
	params: {
		path: [point("a"), point("b", 1), point("c", 2)],
		closed: true,
		centerX: 0,
		centerY: 0,
		rotation: 12,
		scale: 2,
		future: { nested: [1, { yes: true }] },
	},
	vendor: { retained: true },
};
const bounds = { cx: 50, cy: 50, width: 100, height: 100, rotation: 0 };
const actions: Record<string, unknown>[] = [
	{ action: "replace-list", masks: [mask] },
	{ action: "remove", maskId: "mask" },
	{ action: "set-inverted", maskId: "mask", inverted: true },
	{
		action: "params",
		maskId: "mask",
		params: {
			feather: 2,
			label: "portable",
			enabled: true,
			path: [point("a"), point("b")],
			plugin: { nested: [null, true] },
		},
		localTime: 0,
		keyframeIds: { "": "allowed-value-only", feather: "key" },
	},
	{ action: "delete-points", maskId: "mask", pointIds: ["a"] },
	{
		action: "insert-point",
		maskId: "mask",
		pointId: "new",
		segmentIndex: 0,
		canvasPoint: { x: 1, y: 2 },
		bounds,
		localTime: 0,
	},
	{
		action: "append-point",
		maskId: "mask",
		pointId: "new",
		canvasPoint: { x: 1, y: 2 },
		bounds,
		localTime: 0,
	},
];
const scene = (): FixtureScene => ({
	futureScene: { keep: [1, 2] },
	tracks: {
		main: {
			id: "main",
			futureTrack: "keep",
			elements: [
				{
					id: "clip",
					type: "video",
					futureElement: { keep: true },
					masks: [structuredClone(mask)],
					animations: {
						"masks.mask.params.centerX": {
							keys: [{ id: "key", time: 0, value: 0 }],
							futureChannel: true,
						},
						"masks.mask.params.unknown": { keys: [] },
						"masks.mask.params.centerX.deep": { keys: [] },
						"masks.mask-extra.params.centerX": { keys: [] },
						"masks.mask.params.width.extra": { keep: true },
					},
				},
			],
		},
		overlay: [
			{
				id: "other",
				elements: [
					{ id: "clip", type: "video", masks: [structuredClone(mask)] },
					{
						id: "gauge",
						type: "gauge",
						gauge: { opaque: [1, { future: true }] },
						future: "keep",
					},
				],
			},
		],
		audio: [],
	},
});
const document = (): FixtureDocument => ({
	futureDocument: true,
	scenes: [
		{
			sceneId: "scene",
			payload: {
				schemaVersion: 1,
				futureWrapper: "keep",
				scenePayload: scene(),
			},
		},
	],
});
function execute(doc: FixtureDocument, payload: Record<string, unknown>) {
	return trimScenePayload(doc, wire(payload) as TimelineEditCommand);
}
function applied(payload: Record<string, unknown>) {
	const doc = document();
	const before = structuredClone(doc);
	const result = execute(doc, payload);
	expect(doc).toEqual(before);
	if (result.status !== "applied") throw new Error(result.detail);
	return result.scenePayload;
}

test("edit-mask exports its conditional payload and accepts every strict action, including batch", () => {
	const typed: TimelineEditMaskPayload = {
		payloadVersion: 1,
		elementId: "clip",
		sourceTrackId: "main",
		action: "replace-list",
		masks: [mask],
	};
	expect(parseTimelineEditCommand(wire(typed))).not.toBeNull();
	for (const action of actions) {
		expect(parseTimelineEditCommand(wire(action))).not.toBeNull();
		expect(
			parseTimelineEditCommand({
				...wire(action),
				kind: "timeline.batch",
				payload: {
					payloadVersion: 1,
					operations: [
						{ kind: "timeline.edit-mask", payload: wire(action).payload },
					],
				},
			}),
		).not.toBeNull();
		for (const field of Object.keys(action)) {
			if (field === "keyframeIds") continue;
			const missing = { ...action };
			delete missing[field];
			expect(parseTimelineEditCommand(wire(missing))).toBeNull();
		}
		for (const forbidden of [
			"unknown",
			...new Set(actions.flatMap(Object.keys)),
		].filter((key) => !(key in action))) {
			expect(
				parseTimelineEditCommand(wire({ ...action, [forbidden]: true })),
			).toBeNull();
		}
	}
});

test("edit-mask rejects invalid native numbers, shapes, identities, recursive pixels and runtime values", () => {
	const invalid = [
		{ action: "params", maskId: "mask", params: { x: Infinity }, localTime: 0 },
		{ action: "params", maskId: "mask", params: [], localTime: 0 },
		{
			action: "params",
			maskId: "mask",
			params: { buffer: "hidden" },
			localTime: 0,
		},
		{ action: "params", maskId: "mask", params: {}, localTime: -1 },
		{
			action: "params",
			maskId: "mask",
			params: {},
			localTime: Number.MAX_SAFE_INTEGER + 1,
		},
		{
			action: "params",
			maskId: "mask",
			params: {},
			localTime: 0,
			keyframeIds: { key: "" },
		},
		{ action: "delete-points", maskId: "mask", pointIds: [""] },
		{ ...actions[5], segmentIndex: 0.5 },
		{ ...actions[5], canvasPoint: { x: 1, y: 2, z: 3 } },
		{ ...actions[5], canvasPoint: { x: NaN, y: 2 } },
		{ ...actions[5], bounds: { ...bounds, x: 0 } },
		{ ...actions[5], bounds: { cx: 0, cy: 0, width: 1, height: 1 } },
		{ ...actions[5], bounds: { ...bounds, rotation: Infinity } },
		{ action: "set-inverted", maskId: "mask", inverted: 1 },
		{ action: "remove", maskId: "" },
		...[
			null,
			[],
			{ id: "m", type: "freeform" },
			{ id: "m", type: "freeform", params: [] },
		].map((entry) => ({ action: "replace-list", masks: [entry] })),
		...[
			{ pixels: [0] },
			{ nested: [{ buffer: [] }] },
			{ nativeHandle: 2 },
			{ image: "DaTa:IMAGE/png;base64,AA" },
			{ nested: new Uint8Array([1]) },
			{ nested: new Date() },
			{ nested: NaN },
			{ nested: undefined },
		].map((vendor) => ({
			action: "replace-list",
			masks: [{ ...mask, vendor }],
		})),
	];
	for (const payload of invalid) {
		expect(parseTimelineEditCommand(wire(payload))).toBeNull();
		const doc = document();
		const before = structuredClone(doc);
		expect(execute(doc, payload)).toMatchObject({
			status: "rejected",
			reason: "payload-invalid",
		});
		expect(doc).toEqual(before);
	}
});

test("static mask edits preserve independent complete raw scene and adjacent gauge oracle", () => {
	for (const payload of actions.slice(0, 5)) {
		const expected = scene();
		const target = expected.tracks.main.elements[0];
		if (payload.action === "replace-list")
			target.masks = [structuredClone(mask)];
		if (payload.action === "remove") {
			target.masks = [];
			delete target.animations["masks.mask.params.centerX"];
		}
		if (payload.action === "set-inverted")
			Object.assign(target.masks[0].params, { inverted: true });
		if (payload.action === "params")
			Object.assign(target.masks[0].params, payload.params);
		if (payload.action === "delete-points")
			Object.assign(target.masks[0].params, {
				path: [point("b", 1), point("c", 2)],
				closed: false,
			});
		expect(applied(payload)).toEqual(expected);
	}
});

test("remove deletes only parsed numeric channels and removes empty animation maps", () => {
	const doc = document();
	doc.scenes[0].payload.scenePayload.tracks.main.elements[0].animations = {
		"masks.mask.params.centerX": { keys: [], futureChannel: true },
	};
	const result = execute(doc, actions[1]);
	expect(result.status).toBe("applied");
	if (result.status === "applied")
		expect(result.scenePayload).toMatchObject({
			tracks: {
				main: {
					elements: [
						expect.not.objectContaining({ animations: expect.anything() }),
					],
				},
			},
		});
});

test("source guards and duplicate target validation reject atomically", () => {
	for (const mutate of [
		(doc: FixtureDocument) => {
			doc.scenes[0].payload.scenePayload.tracks.main.id = "wrong";
		},
		(doc: FixtureDocument) => {
			doc.scenes[0].payload.scenePayload.tracks.main.elements.push({
				...structuredClone(
					doc.scenes[0].payload.scenePayload.tracks.main.elements[0],
				),
				type: "gauge",
			});
		},
		(doc: FixtureDocument) => {
			doc.scenes[0].payload.scenePayload.tracks.main.elements.push({
				...structuredClone(
					doc.scenes[0].payload.scenePayload.tracks.main.elements[0],
				),
				masks: [],
			});
		},
	]) {
		const doc = document();
		mutate(doc);
		const before = structuredClone(doc);
		expect(execute(doc, actions[1]).status).toBe("rejected");
		expect(doc).toEqual(before);
	}
});

test("reference requires canonical Rust for geometry and animated builtin params without mutation", () => {
	for (const payload of [
		actions[5],
		actions[6],
		{
			action: "params",
			maskId: "mask",
			params: { centerX: 0.25 },
			localTime: 0,
		},
	]) {
		const doc = document();
		const before = structuredClone(doc);
		expect(execute(doc, payload)).toMatchObject({
			status: "rejected",
			reason: "kind-unsupported",
			detail: expect.stringContaining("canonical Rust"),
		});
		expect(doc).toEqual(before);
	}
	for (const value of [null, "opaque", false, [1], { future: true }]) {
		const source = document();
		const before = structuredClone(source);
		expect(
			execute(source, {
				action: "params",
				maskId: "mask",
				params: { centerX: value },
				localTime: 0,
			}),
		).toMatchObject({ status: "rejected", reason: "payload-invalid" });
		expect(source).toEqual(before);
	}
	const doc = document();
	doc.scenes[0].payload.scenePayload.tracks.main.elements[0].masks[0] = {
		...mask,
		type: "plugin",
	};
	expect(
		execute(doc, {
			action: "params",
			maskId: "mask",
			params: { centerX: 0.25 },
			localTime: 0,
		}).status,
	).toBe("applied");
	expect(
		execute(doc, {
			action: "params",
			maskId: "mask",
			params: { centerX: { opaque: [1] } },
			localTime: 0,
		}).status,
	).toBe("applied");
	const staticBuiltin = document();
	staticBuiltin.scenes[0].payload.scenePayload.tracks.main.elements[0].animations =
		{};
	expect(
		execute(staticBuiltin, {
			action: "params",
			maskId: "mask",
			params: { centerX: { opaque: [1] } },
			localTime: 0,
		}).status,
	).toBe("applied");
});

test("portable parameter patches accept nested JSON but reject recursive runtime payloads", () => {
	for (const params of [
		{
			path: [point("p")],
			closed: false,
			plugin: { future: [null, { value: 2 }] },
		},
		{},
	]) {
		expect(
			parseTimelineEditCommand(
				wire({
					action: "params",
					maskId: "mask",
					params,
					localTime: Number.MAX_SAFE_INTEGER,
					keyframeIds: {},
				}),
			),
		).not.toBeNull();
	}
	for (const params of [
		{ plugin: { pixels: [1] } },
		{ path: [{ ...point("p"), nativeHandle: 2 }] },
		{ plugin: { poster: "data:video/mp4;base64,AA" } },
		{ plugin: { future: new Uint8Array([1]) } },
		{ plugin: { nested: Infinity } },
	]) {
		const payload = { action: "params", maskId: "mask", params, localTime: 0 };
		expect(parseTimelineEditCommand(wire(payload))).toBeNull();
		expect(execute(document(), payload)).toMatchObject({
			status: "rejected",
			reason: "payload-invalid",
		});
	}
	for (const key of [
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"action",
	]) {
		const input = wire(actions[0]);
		const payload: Record<string, unknown> = { ...input.payload };
		delete payload[key];
		expect(parseTimelineEditCommand({ ...input, payload })).toBeNull();
	}
});

test("all matching source records update without touching other tracks or opaque fields", () => {
	const doc = document();
	const source = doc.scenes[0].payload.scenePayload;
	source.tracks.main.elements.push({
		...structuredClone(source.tracks.main.elements[0]),
		type: "effect",
	});
	const expected = structuredClone(source);
	for (const element of expected.tracks.main.elements)
		Object.assign(element.masks[0].params, { inverted: true });
	const result = execute(doc, actions[2]);
	expect(result).toMatchObject({ status: "applied" });
	if (result.status === "applied")
		expect(result.scenePayload).toEqual(expected);
});

test("point deletion preserves closed paths with three survivors and is stable-ID based", () => {
	const doc = document();
	const source = doc.scenes[0].payload.scenePayload;
	Object.assign(source.tracks.main.elements[0].masks[0].params, {
		path: [point("a"), point("b"), point("c"), point("d")],
	});
	const expected = structuredClone(source);
	Object.assign(expected.tracks.main.elements[0].masks[0].params, {
		path: [point("a"), point("c"), point("d")],
		closed: true,
	});
	const result = execute(doc, {
		action: "delete-points",
		maskId: "mask",
		pointIds: ["b", "missing"],
	});
	if (result.status !== "applied") throw new Error(result.detail);
	expect(result.scenePayload).toEqual(expected);
	const untouched = execute(doc, {
		action: "delete-points",
		maskId: "mask",
		pointIds: [],
	});
	if (untouched.status !== "applied") throw new Error(untouched.detail);
	expect(untouched.scenePayload).toEqual(source);
});

test("mask capabilities match video image graphic effect and reject other types", () => {
	for (const type of [
		"video",
		"image",
		"graphic",
		"effect",
		"text",
		"sticker",
		"gauge",
		"audio",
	]) {
		const doc = document();
		doc.scenes[0].payload.scenePayload.tracks.main.elements[0].type = type;
		const result = execute(doc, actions[2]);
		expect(result.status).toBe(
			["video", "image", "graphic", "effect"].includes(type)
				? "applied"
				: "rejected",
		);
	}
});

test("invalid path storage and later duplicate targets reject without applying earlier targets", () => {
	for (const path of ["legacy-string", {}, null]) {
		const doc = document();
		const track = doc.scenes[0].payload.scenePayload.tracks.main;
		const duplicate = structuredClone(track.elements[0]);
		Object.assign(duplicate.masks[0].params, { path });
		track.elements.push(duplicate);
		const before = structuredClone(doc);
		expect(execute(doc, actions[4])).toMatchObject({
			status: "rejected",
			reason: "payload-invalid",
		});
		expect(doc).toEqual(before);
	}
});

test("insert-point accepts optional paired endpoint identities and rejects partial or cross-action identities", () => {
	const paired: TimelineEditMaskPayload = {
		payloadVersion: 1,
		elementId: "clip",
		sourceTrackId: "main",
		action: "insert-point",
		maskId: "mask",
		pointId: "new",
		segmentIndex: 0,
		canvasPoint: { x: 1, y: 2 },
		bounds,
		localTime: 0,
		segmentStartPointId: "a",
		segmentEndPointId: "b",
	};
	expect(parseTimelineEditCommand(wire(paired))).not.toBeNull();
	expect(parseTimelineEditCommand(wire(actions[5]))).not.toBeNull();
	for (const identities of [
		{ segmentStartPointId: "a" },
		{ segmentEndPointId: "b" },
		{ segmentStartPointId: "", segmentEndPointId: "b" },
		{ segmentStartPointId: "a", segmentEndPointId: "" },
		{ segmentStartPointId: 1, segmentEndPointId: "b" },
		{ segmentStartPointId: "a", segmentEndPointId: false },
		{ segmentStartPointId: null, segmentEndPointId: "b" },
		{ segmentStartPointId: "a", segmentEndPointId: undefined },
		{ segmentStartPointId: undefined, segmentEndPointId: undefined },
	])
		expect(
			parseTimelineEditCommand(wire({ ...actions[5], ...identities })),
		).toBeNull();
	for (const action of actions.filter(
		(action) => action.action !== "insert-point",
	)) {
		for (const identities of [
			{ segmentStartPointId: "a" },
			{ segmentEndPointId: "b" },
			{ segmentStartPointId: "a", segmentEndPointId: "b" },
		]) {
			expect(
				parseTimelineEditCommand(wire({ ...action, ...identities })),
			).toBeNull();
		}
	}
	expect(
		parseTimelineEditCommand({
			...wire(paired),
			kind: "timeline.batch",
			payload: {
				payloadVersion: 1,
				operations: [{ kind: "timeline.edit-mask", payload: paired }],
			},
		}),
	).not.toBeNull();
	const doc = document();
	const before = structuredClone(doc);
	expect(execute(doc, paired)).toMatchObject({
		status: "rejected",
		reason: "kind-unsupported",
		detail: expect.stringContaining("canonical Rust"),
	});
	expect(doc).toEqual(before);
});
