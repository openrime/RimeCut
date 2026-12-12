import { describe, expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	trimScenePayload,
	type TimelineEditCommand,
	type TimelineSetElementStatePayload,
	type TimelineToggleSourceAudioPayload,
} from "../src/headless/host";

function wire(kind: string, payload: Record<string, unknown>) {
	return {
		kind,
		commandId: "element-state-intent",
		expectedRevision: 0,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, ...payload },
	};
}

function command(
	kind: string,
	payload: Record<string, unknown>,
): TimelineEditCommand {
	const parsed = parseTimelineEditCommand(wire(kind, payload));
	if (!parsed) throw new Error("expected valid element state intent");
	return parsed;
}

function fixture(type = "video", flag?: boolean) {
	const element: Record<string, unknown> = {
		id: "clip",
		type,
		name: "Full raw element",
		startTime: 123,
		duration: 456,
		trimStart: 12,
		trimEnd: 34,
		mediaId: "media",
		sourceDuration: 1000,
		params: { volume: -3, muted: false, custom: "preserved" },
		animations: {
			volume: [{ id: "key", time: 0, value: -3, future: [null, true] }],
		},
		effects: [{ id: "fx", vendor: { opaque: true } }],
		masks: [{ id: "mask" }],
		futureElement: { points: [1, null, true] },
	};
	if (flag !== undefined) element.isSourceAudioEnabled = flag;
	return {
		scenes: [
			{
				sceneId: "scene-main",
				payload: {
					id: "scene-main",
					futureScene: { retained: true },
					tracks: {
						main: {
							id: "main",
							type: "video",
							elements: [element],
							futureTrack: 42,
						},
						overlay: [
							{
								id: "overlay",
								type: "video",
								elements: [
									{ id: "clip", type: "video", future: "other track" },
								],
							},
						],
						audio: [
							{
								id: "audio",
								type: "audio",
								elements: [
									{ id: "detached", type: "audio", futureAudio: [1, 2] },
								],
							},
						],
						futureTracks: { opaque: true },
					},
					bookmarks: [{ time: 1, note: "preserve" }],
				},
			},
		],
	};
}

function state(
	document: Record<string, unknown>,
	payload: Record<string, unknown>,
) {
	return trimScenePayload(
		document,
		command("timeline.set-element-state", payload),
	);
}

function togglePayload(extra: Record<string, unknown> = {}) {
	return {
		elementId: "clip",
		sourceTrackId: "main",
		audioElementId: "unused-audio",
		newTrackId: "unused-track",
		mediaAvailable: false,
		...extra,
	};
}

function toggle(
	document: Record<string, unknown>,
	extra: Record<string, unknown> = {},
) {
	return trimScenePayload(
		document,
		command("timeline.toggle-source-audio", togglePayload(extra)),
	);
}

describe("element state strict wire", () => {
	for (const fields of [
		{ hidden: true },
		{ hidden: false },
		{ isSourceAudioEnabled: false },
		{ hidden: false, isSourceAudioEnabled: true, sourceTrackId: "main" },
	]) {
		test(`preserves explicit state ${JSON.stringify(fields)}`, () => {
			const payload: TimelineSetElementStatePayload = {
				payloadVersion: 1,
				elementId: "clip",
				...fields,
			};
			const input = wire("timeline.set-element-state", { ...payload });
			expect(parseTimelineEditCommand(input)).toEqual(input);
		});
	}
	for (const payload of [
		{ elementId: "clip" },
		{ hidden: true },
		{ elementId: "", hidden: true },
		{ elementId: null, hidden: true },
		{ elementId: "clip", hidden: null },
		{ elementId: "clip", hidden: 0 },
		{ elementId: "clip", hidden: "false" },
		{ elementId: "clip", hidden: true, isSourceAudioEnabled: null },
		{ elementId: "clip", isSourceAudioEnabled: 1 },
		{ elementId: "clip", hidden: true, sourceTrackId: "" },
		{ elementId: "clip", hidden: true, sourceTrackId: null },
		{ elementId: "clip", hidden: true, toggle: true },
	]) {
		test(`rejects malformed state ${JSON.stringify(payload)}`, () => {
			expect(
				parseTimelineEditCommand(wire("timeline.set-element-state", payload)),
			).toBeNull();
		});
	}
	test("omitted state and source guard remain absent", () => {
		const input = wire("timeline.set-element-state", {
			elementId: "clip",
			hidden: false,
		});
		const parsed = parseTimelineEditCommand(input);
		expect(parsed).toEqual(input);
		expect(parsed?.payload).not.toHaveProperty("isSourceAudioEnabled");
		expect(parsed?.payload).not.toHaveProperty("sourceTrackId");
	});
});

describe("source audio strict wire", () => {
	for (const fields of [
		{},
		{ mediaHasAudio: false },
		{ mediaAvailable: true, mediaHasAudio: true },
	]) {
		test(`preserves availability metadata ${JSON.stringify(fields)}`, () => {
			const payload: TimelineToggleSourceAudioPayload = {
				payloadVersion: 1,
				elementId: "clip",
				sourceTrackId: "main",
				audioElementId: "audio",
				newTrackId: "track",
				mediaAvailable: false,
				...fields,
			};
			const input = wire("timeline.toggle-source-audio", { ...payload });
			expect(parseTimelineEditCommand(input)).toEqual(input);
			if (!("mediaHasAudio" in fields))
				expect(parseTimelineEditCommand(input)?.payload).not.toHaveProperty(
					"mediaHasAudio",
				);
		});
	}
	for (const field of [
		"elementId",
		"sourceTrackId",
		"audioElementId",
		"newTrackId",
		"mediaAvailable",
	]) {
		test(`requires ${field} even for recovery`, () => {
			const payload: Record<string, unknown> = togglePayload();
			delete payload[field];
			expect(
				parseTimelineEditCommand(wire("timeline.toggle-source-audio", payload)),
			).toBeNull();
		});
	}
	for (const field of [
		"elementId",
		"sourceTrackId",
		"audioElementId",
		"newTrackId",
	]) {
		for (const value of ["", null, 0]) {
			test(`rejects ${field}=${JSON.stringify(value)}`, () => {
				expect(
					parseTimelineEditCommand(
						wire(
							"timeline.toggle-source-audio",
							togglePayload({ [field]: value }),
						),
					),
				).toBeNull();
			});
		}
	}
	for (const field of ["mediaAvailable", "mediaHasAudio"]) {
		for (const value of [null, 0, "false", {}]) {
			test(`rejects ${field}=${JSON.stringify(value)}`, () => {
				expect(
					parseTimelineEditCommand(
						wire(
							"timeline.toggle-source-audio",
							togglePayload({ [field]: value }),
						),
					),
				).toBeNull();
			});
		}
	}
	test("rejects unknown metadata instead of inferring extraction behavior", () => {
		expect(
			parseTimelineEditCommand(
				wire("timeline.toggle-source-audio", togglePayload({ volume: 1 })),
			),
		).toBeNull();
	});
	test("both new kinds are valid independent batch leaves", () => {
		const input = wire("timeline.batch", {
			operations: [
				{
					kind: "timeline.set-element-state",
					payload: {
						payloadVersion: 1,
						elementId: "clip",
						isSourceAudioEnabled: false,
					},
				},
				{
					kind: "timeline.toggle-source-audio",
					payload: { payloadVersion: 1, ...togglePayload() },
				},
			],
		});
		expect(parseTimelineEditCommand(input)).toEqual(input);
	});
});

describe("raw element state reference", () => {
	for (const type of [
		"video",
		"image",
		"text",
		"sticker",
		"gauge",
		"graphic",
	]) {
		test(`${type} supports hidden with full raw preservation`, () => {
			const document = fixture(type);
			const baseline = structuredClone(document);
			const expected = structuredClone(document.scenes[0].payload);
			expected.tracks.main.elements[0].hidden = true;
			expect(state(document, { elementId: "clip", hidden: true })).toEqual({
				status: "applied",
				sceneId: "scene-main",
				scenePayload: expected,
			});
			expect(document).toEqual(baseline);
		});
	}
	test("only video supports source audio state and explicit false is retained", () => {
		const document = fixture();
		const expected = structuredClone(document.scenes[0].payload);
		expected.tracks.main.elements[0].hidden = false;
		expected.tracks.main.elements[0].isSourceAudioEnabled = false;
		expect(
			state(document, {
				elementId: "clip",
				hidden: false,
				isSourceAudioEnabled: false,
			}),
		).toEqual({
			status: "applied",
			sceneId: "scene-main",
			scenePayload: expected,
		});
	});
	for (const type of ["audio", "effect", "template-clip", "future"]) {
		test(`${type} rejects visibility atomically`, () => {
			const document = fixture(type);
			const baseline = structuredClone(document);
			expect(
				state(document, { elementId: "clip", hidden: true }),
			).toMatchObject({ status: "rejected", reason: "payload-invalid" });
			expect(document).toEqual(baseline);
		});
	}
	for (const type of [
		"image",
		"text",
		"sticker",
		"gauge",
		"graphic",
		"audio",
		"effect",
		"template-clip",
		"future",
	]) {
		test(`${type} rejects source audio state`, () => {
			const document = fixture(type);
			const baseline = structuredClone(document);
			expect(
				state(document, {
					elementId: "clip",
					hidden: true,
					isSourceAudioEnabled: true,
				}),
			).toMatchObject({ status: "rejected", reason: "payload-invalid" });
			expect(document).toEqual(baseline);
		});
	}
	test("source guard resolves the requested track before duplicate element IDs", () => {
		const document = fixture();
		const expected = structuredClone(document.scenes[0].payload);
		Object.assign(expected.tracks.overlay[0].elements[0], { hidden: true });
		expect(
			state(document, {
				elementId: "clip",
				sourceTrackId: "overlay",
				hidden: true,
			}),
		).toEqual({
			status: "applied",
			sceneId: "scene-main",
			scenePayload: expected,
		});
	});
	test("all same-ID matches in the resolved track update, other tracks do not", () => {
		const document = fixture();
		document.scenes[0].payload.tracks.main.elements.push({
			id: "clip",
			type: "gauge",
			vendor: [1],
		});
		const expected = structuredClone(document.scenes[0].payload);
		for (const element of expected.tracks.main.elements) element.hidden = true;
		expect(state(document, { elementId: "clip", hidden: true })).toEqual({
			status: "applied",
			sceneId: "scene-main",
			scenePayload: expected,
		});
	});
	test("a late unsupported duplicate rejects before publishing state", () => {
		const document = fixture();
		document.scenes[0].payload.tracks.main.elements.push({
			id: "clip",
			type: "audio",
		});
		const baseline = structuredClone(document);
		expect(state(document, { elementId: "clip", hidden: true })).toMatchObject({
			status: "rejected",
			reason: "payload-invalid",
		});
		expect(document).toEqual(baseline);
	});
	for (const payload of [
		{ elementId: "missing", hidden: true },
		{ elementId: "clip", sourceTrackId: "missing", hidden: true },
		{ elementId: "clip", sourceTrackId: "audio", hidden: true },
	]) {
		test(`rejects missing guarded target ${JSON.stringify(payload)}`, () => {
			expect(state(fixture(), payload)).toMatchObject({
				status: "rejected",
				reason: "element-not-found",
			});
		});
	}
	test("missing scene is structured", () => {
		expect(
			state({ scenes: [] }, { elementId: "clip", hidden: true }),
		).toMatchObject({ status: "rejected", reason: "scene-not-found" });
	});
});

describe("source audio recovery-only reference", () => {
	test("recovery preserves complete raw scene and detached audio without media", () => {
		const document = fixture("video", false);
		const baseline = structuredClone(document);
		const expected = structuredClone(document.scenes[0].payload);
		expected.tracks.main.elements[0].isSourceAudioEnabled = true;
		expect(
			toggle(document, {
				mediaHasAudio: false,
				audioElementId: "detached",
				newTrackId: "audio",
			}),
		).toEqual({
			status: "applied",
			sceneId: "scene-main",
			scenePayload: expected,
		});
		expect(document).toEqual(baseline);
	});
	test("recovery updates all same-ID videos in the guarded track", () => {
		const document = fixture("video", false);
		document.scenes[0].payload.tracks.main.elements.push({
			id: "clip",
			type: "video",
			isSourceAudioEnabled: true,
			future: "duplicate",
		});
		const expected = structuredClone(document.scenes[0].payload);
		for (const element of expected.tracks.main.elements)
			element.isSourceAudioEnabled = true;
		expect(toggle(document)).toEqual({
			status: "applied",
			sceneId: "scene-main",
			scenePayload: expected,
		});
	});
	for (const flag of [undefined, true]) {
		test(`enabled extraction (${String(flag)}) explicitly requires canonical Rust`, () => {
			const document = fixture("video", flag);
			const baseline = structuredClone(document);
			const outcome = toggle(document, {
				mediaAvailable: true,
				mediaHasAudio: true,
			});
			expect(outcome).toMatchObject({
				status: "rejected",
				reason: "kind-unsupported",
			});
			if (outcome.status !== "rejected")
				throw new Error("TS must not extract audio");
			expect(outcome.detail).toContain("canonical Rust");
			expect(document).toEqual(baseline);
		});
	}
	for (const type of ["image", "audio", "gauge", "template-clip"]) {
		test(`${type} cannot recover source audio`, () => {
			const document = fixture(type, false);
			const baseline = structuredClone(document);
			expect(toggle(document)).toMatchObject({
				status: "rejected",
				reason: "payload-invalid",
			});
			expect(document).toEqual(baseline);
		});
	}
	test("late nonvideo duplicate prevents recovery atomically", () => {
		const document = fixture("video", false);
		document.scenes[0].payload.tracks.main.elements.push({
			id: "clip",
			type: "image",
		});
		const baseline = structuredClone(document);
		expect(toggle(document)).toMatchObject({
			status: "rejected",
			reason: "payload-invalid",
		});
		expect(document).toEqual(baseline);
	});
	test("missing guarded track/element and scene reject", () => {
		expect(
			toggle(fixture("video", false), { sourceTrackId: "missing" }),
		).toMatchObject({ status: "rejected", reason: "element-not-found" });
		expect(
			toggle(fixture("video", false), { sourceTrackId: "audio" }),
		).toMatchObject({ status: "rejected", reason: "element-not-found" });
		expect(toggle({ scenes: [] })).toMatchObject({
			status: "rejected",
			reason: "scene-not-found",
		});
	});
	test("late batch extraction rejection leaves an earlier visibility change unpublished", () => {
		const document = fixture();
		const baseline = structuredClone(document);
		const outcome = trimScenePayload(
			document,
			command("timeline.batch", {
				operations: [
					{
						kind: "timeline.set-element-state",
						payload: { payloadVersion: 1, elementId: "clip", hidden: true },
					},
					{
						kind: "timeline.toggle-source-audio",
						payload: {
							payloadVersion: 1,
							...togglePayload({ mediaAvailable: true }),
						},
					},
				],
			}),
		);
		expect(outcome).toMatchObject({
			status: "rejected",
			reason: "kind-unsupported",
		});
		expect(document).toEqual(baseline);
	});
});
