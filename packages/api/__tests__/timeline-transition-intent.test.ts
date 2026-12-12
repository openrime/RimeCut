import { describe, expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	trimScenePayload,
	type TimelineEditCommand,
} from "../src/headless/host";

const payload = (action: string, fields: Record<string, unknown> = {}) => ({
	payloadVersion: 1,
	action,
	...fields,
});
const wire = (action: string, fields: Record<string, unknown> = {}) => ({
	kind: "timeline.edit-transition",
	commandId: "transition-intent",
	expectedRevision: 0,
	sceneId: "scene",
	payload: payload(action, fields),
});
const exact = { mode: "exact", sourceTrackId: "main", transitionId: "tx" };
const params = { nested: [null, true, 3, { value: "opaque" }] };
const parse = (input: unknown) => parseTimelineEditCommand(input);

function fixture() {
	return {
		scenes: [
			{
				sceneId: "scene",
				payload: {
					id: "scene",
					futureScene: { retained: true },
					tracks: {
						main: {
							id: "main",
							type: "video",
							futureTrack: 9,
							elements: [
								{ id: "a", type: "video", startTime: 0, duration: 100 },
								{ id: "b", type: "image", startTime: 100, duration: 100 },
							],
							transitions: [
								{
									id: "tx",
									type: "wipe",
									duration: 30,
									params: { old: 1 },
									enabled: false,
									elementAId: "a",
									elementBId: "b",
									future: { raw: true },
								},
								{
									id: "tx",
									type: "wipe",
									duration: 31,
									params: {},
									elementAId: "a",
									elementBId: "b",
									futureDuplicate: true,
								},
							],
						},
						overlay: [],
						audio: [],
					},
				},
			},
		],
	};
}
function command(input: unknown): TimelineEditCommand {
	const parsed = parse(input);
	if (!parsed) throw new Error("invalid transition command fixture");
	return parsed;
}

describe("transition intent strict schema", () => {
	test("accepts all six action shapes with portable nested params", () => {
		const cases = [
			wire("add", {
				sourceTrackId: "main",
				elementAId: "a",
				elementBId: "b",
				transitionId: "new",
				type: "wipe",
				params,
				duration: 10,
			}),
			wire("apply", {
				transitionId: "new",
				type: "wipe",
				params,
				duration: 10,
				selection: [
					{ trackId: "main", elementId: "a" },
					{ trackId: "main", elementId: "b" },
				],
				playheadTime: 10,
				existingPolicy: "change-type",
			}),
			wire("change-type", { target: exact, type: "fade", params }),
			wire("set-duration", { target: exact, duration: 12, policy: "direct" }),
			wire("set-params", { target: exact, params }),
			wire("remove", { target: exact }),
		];
		for (const selection of [
			[],
			[{ trackId: "main", elementId: "a" }],
			[
				{ trackId: "main", elementId: "a" },
				{ trackId: "main", elementId: "b" },
				{ trackId: "main", elementId: "c" },
			],
		]) {
			expect(
				parse(
					wire("apply", {
						transitionId: "new",
						type: "wipe",
						params,
						duration: 10,
						selection,
						playheadTime: 10,
						existingPolicy: "change-type",
					}),
				),
			).not.toBeNull();
		}
		for (const input of cases) expect(parse(input)).toEqual(input);
	});
	for (const input of [
		wire("remove", { target: { ...exact, extra: true } }),
		wire("remove", {
			target: { mode: "first-match", query: "x", extra: true },
		}),
		wire("remove", { target: { mode: "other", query: "x" } }),
		wire("change-type", { target: exact, type: "x", params, rogue: true }),
		wire("set-duration", { target: exact, duration: 0, policy: "direct" }),
		wire("set-duration", {
			target: exact,
			duration: Number.MAX_SAFE_INTEGER + 1,
			policy: "drag",
		}),
		wire("set-duration", {
			target: exact,
			duration: Infinity,
			policy: "properties",
		}),
		wire("apply", {
			transitionId: "t",
			type: "x",
			params,
			duration: 3,
			selection: [{ trackId: "a" }],
			playheadTime: 0,
			existingPolicy: "change-type",
		}),
		wire("apply", {
			transitionId: "t",
			type: "x",
			params,
			duration: 3,
			selection: [{ trackId: "a", elementId: "b", extra: true }],
			playheadTime: 0,
			existingPolicy: "change-type",
		}),
		wire("apply", {
			transitionId: "t",
			type: "x",
			params,
			duration: 3,
			selection: [],
			playheadTime: -1,
			existingPolicy: "change-type",
		}),
		wire("set-params", { target: exact, params: { pixels: [1, 2] } }),
		wire("set-params", {
			target: exact,
			params: { url: "data:image/png;base64,AA==" },
		}),
	])
		test("rejects malformed and nonportable metadata", () =>
			expect(parse(input)).toBeNull());
	test("all six actions are valid batch leaves", () => {
		const operations = [
			{
				kind: "timeline.edit-transition",
				payload: payload("add", {
					sourceTrackId: "main",
					elementAId: "a",
					elementBId: "b",
					transitionId: "new",
					type: "wipe",
					params,
					duration: 10,
				}),
			},
			{
				kind: "timeline.edit-transition",
				payload: payload("apply", {
					transitionId: "new",
					type: "wipe",
					params,
					duration: 10,
					selection: [
						{ trackId: "main", elementId: "a" },
						{ trackId: "main", elementId: "b" },
					],
					playheadTime: 10,
					existingPolicy: "change-type",
				}),
			},
			{
				kind: "timeline.edit-transition",
				payload: payload("change-type", {
					target: exact,
					type: "fade",
					params,
				}),
			},
			{
				kind: "timeline.edit-transition",
				payload: payload("set-duration", {
					target: exact,
					duration: 12,
					policy: "direct",
				}),
			},
			{
				kind: "timeline.edit-transition",
				payload: payload("set-params", { target: exact, params }),
			},
			{
				kind: "timeline.edit-transition",
				payload: payload("remove", { target: exact }),
			},
		];
		expect(
			parse({
				kind: "timeline.batch",
				commandId: "batch",
				expectedRevision: 0,
				sceneId: "scene",
				payload: { payloadVersion: 1, operations },
			}),
		).not.toBeNull();
	});
});

describe("transition raw reference", () => {
	test("explicit add appends and preserves the whole raw scene", () => {
		const document = fixture();
		const before = structuredClone(document);
		const expected = structuredClone(document.scenes[0].payload);
		expected.tracks.main.transitions.push({
			id: "new",
			type: "fade",
			params,
			duration: 9,
			enabled: true,
			elementAId: "a",
			elementBId: "b",
		});
		const input = wire("add", {
			sourceTrackId: "main",
			elementAId: "a",
			elementBId: "b",
			transitionId: "new",
			type: "fade",
			params,
			duration: 9,
		});
		const outcome = trimScenePayload(document, command(input));
		expect(outcome).toMatchObject({
			status: "applied",
			scenePayload: expected,
		});
		expect(document).toEqual(before);
	});
	test("exact change-type preserves transition metadata and updates duplicate IDs", () => {
		const document = fixture();
		const input = wire("change-type", { target: exact, type: "fade", params });
		const outcome = trimScenePayload(document, command(input));
		expect(outcome.status).toBe("applied");
		if (outcome.status === "applied") {
			const transitions = outcome.scenePayload.tracks.main.transitions;
			expect(transitions[0]).toEqual({
				id: "tx",
				type: "fade",
				duration: 30,
				params,
				enabled: false,
				elementAId: "a",
				elementBId: "b",
				future: { raw: true },
			});
			expect(transitions[1]).toEqual({
				id: "tx",
				type: "fade",
				duration: 31,
				params,
				elementAId: "a",
				elementBId: "b",
				futureDuplicate: true,
			});
		}
	});
	test("identical type rejects with canonical unchanged detail", () => {
		const outcome = trimScenePayload(
			fixture(),
			command(wire("change-type", { target: exact, type: "wipe", params })),
		);
		expect(outcome).toMatchObject({
			status: "rejected",
			reason: "payload-invalid",
			detail: "transition type unchanged",
		});
	});
	test("exact remove filters duplicate IDs and preserves the whole raw scene", () => {
		const document = fixture();
		const expected = structuredClone(document.scenes[0].payload);
		expected.tracks.main.transitions = [];
		const outcome = trimScenePayload(
			document,
			command(wire("remove", { target: exact })),
		);
		expect(outcome).toMatchObject({
			status: "applied",
			scenePayload: expected,
		});
	});
});
