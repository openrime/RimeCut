import { describe, expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	trimScenePayload,
	type TimelineEditCommand,
	type TimelineSetTrackStatePayload,
} from "../src/headless/host";

function wire(kind: string, payload: Record<string, unknown>) {
	return {
		kind,
		commandId: "track-intent",
		expectedRevision: 0,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, ...payload },
	};
}

function requireCommand(input: unknown): TimelineEditCommand {
	const command = parseTimelineEditCommand(input);
	if (!command) throw new Error("expected a valid track intent");
	return command;
}

function fixture() {
	return {
		scenes: [
			{
				sceneId: "scene-main",
				payload: {
					id: "scene-main",
					futureScene: { preserved: [1, null, true] },
					tracks: {
						main: {
							id: "main",
							type: "video",
							name: "Main",
							muted: false,
							hidden: false,
							elements: [
								{ id: "clip", type: "video", futureElement: { nested: true } },
							],
							futureTrack: { retained: "main" },
						},
						overlay: ["video", "text", "graphic", "effect"].map((type) => ({
							id: type,
							type,
							hidden: false,
							elements: [],
							futureTrack: [type],
							...(type === "video" ? { muted: false } : {}),
						})),
						audio: [
							{
								id: "audio",
								type: "audio",
								muted: false,
								elements: [],
								futureTrack: 42,
							},
						],
						futureTracks: { preserved: true },
					},
					bookmarks: [{ time: 1, note: "keep" }],
				},
			},
		],
	};
}

function setState(
	document: Record<string, unknown>,
	payload: Record<string, unknown>,
) {
	return trimScenePayload(
		document,
		requireCommand(wire("timeline.set-track-state", payload)),
	);
}

describe("track state intent wire", () => {
	for (const state of [
		{ muted: true },
		{ hidden: false },
		{ muted: false, hidden: true },
	]) {
		test(`preserves explicit state ${JSON.stringify(state)}`, () => {
			const payload: TimelineSetTrackStatePayload = {
				payloadVersion: 1,
				trackId: "main",
				...state,
			};
			const input = wire(
				"timeline.set-track-state",
				payload as unknown as Record<string, unknown>,
			);
			expect(parseTimelineEditCommand(input)).toEqual(input);
		});
	}

	for (const payload of [
		{ trackId: "main" },
		{ muted: true },
		{ trackId: "", muted: true },
		{ trackId: null, muted: true },
		{ trackId: "main", muted: null },
		{ trackId: "main", hidden: null, muted: true },
		{ trackId: "main", muted: "false" },
		{ trackId: "main", hidden: 0 },
		{ trackId: "main", muted: true, sourceTrackId: "main" },
		{ trackId: "main", hidden: true, toggle: true },
	]) {
		test(`rejects malformed state ${JSON.stringify(payload)}`, () => {
			expect(
				parseTimelineEditCommand(wire("timeline.set-track-state", payload)),
			).toBeNull();
		});
	}

	test("accepts state intent in a structural batch", () => {
		const input = wire("timeline.batch", {
			operations: [
				{
					kind: "timeline.set-track-state",
					payload: { payloadVersion: 1, trackId: "main", muted: false },
				},
			],
		});
		expect(parseTimelineEditCommand(input)).toEqual(input);
	});
});

describe("default track placement wire", () => {
	for (const type of ["video", "audio", "text", "graphic", "effect"]) {
		for (const extra of [
			{},
			{ displayIndex: 0 },
			{ displayIndex: Number.MAX_SAFE_INTEGER, name: "Explicit" },
		]) {
			test(`preserves default ${type} placement ${JSON.stringify(extra)}`, () => {
				const input = wire("timeline.add-track", {
					trackId: "new",
					type,
					placement: "default",
					...extra,
				});
				expect(parseTimelineEditCommand(input)).toEqual(input);
			});
		}
	}

	for (const placement of [null, "auto", "append", 0, {}, []]) {
		test(`rejects unsupported placement ${JSON.stringify(placement)}`, () => {
			expect(
				parseTimelineEditCommand(
					wire("timeline.add-track", {
						trackId: "new",
						type: "video",
						placement,
					}),
				),
			).toBeNull();
		});
	}

	test("omission stays absent and legacy creation stays unchanged", () => {
		const input = wire("timeline.add-track", {
			trackId: "legacy",
			type: "text",
		});
		const command = requireCommand(input);
		expect(command).toEqual(input);
		expect(command.payload).not.toHaveProperty("placement");
		const outcome = trimScenePayload(fixture(), command);
		expect(outcome.status).toBe("applied");
		if (outcome.status !== "applied")
			throw new Error("legacy creation must apply");
		const tracks = outcome.scenePayload.tracks as { overlay: unknown[] };
		expect(tracks.overlay.at(-1)).toEqual({
			id: "legacy",
			type: "text",
			name: "Track",
			muted: false,
			hidden: false,
			elements: [],
		});
	});

	test("reference executor requires canonical Rust for default placement", () => {
		const document = fixture();
		const baseline = structuredClone(document);
		const outcome = trimScenePayload(
			document,
			requireCommand(
				wire("timeline.add-track", {
					trackId: "new",
					type: "effect",
					placement: "default",
				}),
			),
		);
		expect(outcome).toMatchObject({
			status: "rejected",
			reason: "kind-unsupported",
		});
		if (outcome.status !== "rejected")
			throw new Error("default placement requires Rust");
		expect(outcome.detail).toContain("canonical Rust");
		expect(document).toEqual(baseline);
	});
});

describe("track state reference parity", () => {
	test("updates main video explicitly and preserves every unrelated field", () => {
		const document = fixture();
		const baseline = structuredClone(document);
		const expected = structuredClone(document.scenes[0].payload);
		expected.tracks.main.muted = true;
		expected.tracks.main.hidden = true;
		expect(
			setState(document, { trackId: "main", muted: true, hidden: true }),
		).toEqual({
			status: "applied",
			sceneId: "scene-main",
			scenePayload: expected,
		});
		expect(document).toEqual(baseline);
	});

	for (const [trackId, field] of [
		["video", "muted"],
		["audio", "muted"],
		["video", "hidden"],
		["text", "hidden"],
		["graphic", "hidden"],
		["effect", "hidden"],
	] as const) {
		test(`${trackId} supports explicit ${field} without synthesizing other state`, () => {
			const document = fixture();
			const expected = structuredClone(document.scenes[0].payload);
			const tracks = [
				...expected.tracks.overlay,
				...expected.tracks.audio,
			] as Record<string, unknown>[];
			const target = tracks.find((track) => track.id === trackId);
			if (!target) throw new Error("missing fixture track");
			target[field] = true;
			expect(setState(document, { trackId, [field]: true })).toEqual({
				status: "applied",
				sceneId: "scene-main",
				scenePayload: expected,
			});
		});
	}

	for (const payload of [
		{ trackId: "audio", muted: true, hidden: true },
		{ trackId: "text", hidden: true, muted: true },
		{ trackId: "graphic", muted: false },
		{ trackId: "effect", muted: true },
	]) {
		test(`rejects unsupported capabilities atomically ${JSON.stringify(payload)}`, () => {
			const document = fixture();
			const baseline = structuredClone(document);
			expect(setState(document, payload)).toMatchObject({
				status: "rejected",
				reason: "payload-invalid",
			});
			expect(document).toEqual(baseline);
		});
	}

	test("rejects unknown track types instead of inventing capabilities", () => {
		const document = fixture();
		document.scenes[0].payload.tracks.main.type = "future";
		expect(setState(document, { trackId: "main", hidden: true })).toMatchObject(
			{ status: "rejected", reason: "payload-invalid" },
		);
	});

	test("missing tracks and scenes use structured rejections", () => {
		expect(
			setState(fixture(), { trackId: "missing", muted: true }),
		).toMatchObject({ status: "rejected", reason: "element-not-found" });
		expect(
			setState({ scenes: [] }, { trackId: "main", muted: true }),
		).toMatchObject({ status: "rejected", reason: "scene-not-found" });
	});

	test("setting the existing explicit value preserves the complete scene", () => {
		const document = fixture();
		expect(setState(document, { trackId: "main", muted: false })).toEqual({
			status: "applied",
			sceneId: "scene-main",
			scenePayload: document.scenes[0].payload,
		});
	});

	test("a late batch capability failure leaves earlier track edits unpublished", () => {
		const document = fixture();
		const baseline = structuredClone(document);
		const command = requireCommand(
			wire("timeline.batch", {
				operations: [
					{
						kind: "timeline.set-track-state",
						payload: { payloadVersion: 1, trackId: "main", muted: true },
					},
					{
						kind: "timeline.set-track-state",
						payload: { payloadVersion: 1, trackId: "audio", hidden: true },
					},
				],
			}),
		);
		expect(trimScenePayload(document, command)).toMatchObject({
			status: "rejected",
			reason: "payload-invalid",
		});
		expect(document).toEqual(baseline);
	});
});
