/**
 * TimelineEditCommand serde conformance (Task 0.2).
 *
 * Shares `fixtures/timeline-command.golden.json` with the Rust mirror
 * test `rust/crates/rimecut-headless/tests/timeline_command_serde.rs`:
 * every case must (a) round-trip through the TS parser + JSON
 * stringify byte-identically (canonical comparison) and (b) behave the
 * same on reject cases. Drift between the TS and Rust protocol mirrors
 * fails here or in the Rust twin — never silently.
 */
import { describe, expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	TIMELINE_COMMAND_KINDS,
	TIMELINE_COMMAND_PAYLOAD_VERSION,
	TIMELINE_COMMAND_PROTOCOL_VERSION,
} from "../src/headless/timeline-command";
// export wiring while the protocol is still freezing.
import fixture from "./fixtures/timeline-command.golden.json";
import boundary from "./fixtures/timeline-command-boundary.json";
import semanticMatrix from "./fixtures/timeline-animation-semantic-matrix.json";
import movementSemanticMatrix from "./fixtures/timeline-movement-semantic-matrix.json";
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

describe("timeline-command serde golden", () => {
	test("protocol version is 1.21.0 for element commands", () => {
		expect(TIMELINE_COMMAND_PROTOCOL_VERSION).toBe("1.21.0");
		expect(TIMELINE_COMMAND_PAYLOAD_VERSION).toBe(1);
		expect(fixture.protocolVersion).toBe(TIMELINE_COMMAND_PROTOCOL_VERSION);
	});

	for (const entry of fixture.cases) {
		const name: string = entry.name;
		const expectReject: boolean = entry.expectReject === true;

		test(`case ${name}: ${expectReject ? "rejects" : "round-trips"}`, () => {
			const parsed = parseTimelineEditCommand(entry.command);
			if (expectReject) {
				expect(parsed).toBeNull();
				return;
			}
			if (parsed === null) throw new Error("expected parse to succeed");
			// Round-trip: parsed object re-serialises to the identical
			// canonical form as the fixture input.
			expect(canonicalJson(parsed)).toBe(canonicalJson(entry.command));
			// Kind is in the frozen set.
			expect(TIMELINE_COMMAND_KINDS).toContain(parsed.kind);
			// StructuredClone-safety: wire commands must survive the
			// Worker boundary.
			expect(() => structuredClone(parsed)).not.toThrow();
		});
	}

	test("rejects malformed numeric precision contracts", () => {
		const continuous = fixture.cases.find(
			(entry) => entry.name === "edit-animation-continuous-precision-v1-21",
		);
		if (!continuous) throw new Error("missing continuous precision fixture");
		const command = structuredClone(continuous.command) as {
			payload: {
				descriptor: { value: Record<string, unknown> };
			};
		};
		const invalidPrecisions: unknown[] = ["fast", 7, null, true];
		for (const precision of invalidPrecisions) {
			const candidate = structuredClone(command);
			candidate.payload.descriptor.value.precision = precision;
			expect(parseTimelineEditCommand(candidate)).toBeNull();
		}
		for (const step of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const candidate = structuredClone(command);
			candidate.payload.descriptor.value.step = step;
			expect(parseTimelineEditCommand(candidate)).toBeNull();
		}
		const extraKey = structuredClone(command) as {
			payload: { descriptor: { value: Record<string, unknown> } };
		};
		extraKey.payload.descriptor.value.precisionMode = "continuous";
		expect(parseTimelineEditCommand(extraKey)).toBeNull();
	});

	test("rejects unknown kind", () => {
		expect(
			parseTimelineEditCommand({
				kind: "timeline.warp",
				commandId: "x",
				expectedRevision: 1,
				sceneId: "s",
				payload: { payloadVersion: 1 },
			}),
		).toBeNull();
	});

	test("rejects missing sceneId (no implicit current scene)", () => {
		expect(
			parseTimelineEditCommand({
				kind: "timeline.delete",
				commandId: "x",
				expectedRevision: 1,
				payload: { payloadVersion: 1, elementId: "e" },
			}),
		).toBeNull();
	});

	test("rejects wrong payloadVersion (forward incompat is loud)", () => {
		expect(
			parseTimelineEditCommand({
				kind: "timeline.delete",
				commandId: "x",
				expectedRevision: 1,
				sceneId: "s",
				payload: { payloadVersion: 2, elementId: "e" },
			}),
		).toBeNull();
	});

	test("rejects negative ticks", () => {
		expect(
			parseTimelineEditCommand({
				kind: "timeline.trim",
				commandId: "x",
				expectedRevision: 1,
				sceneId: "s",
				payload: { payloadVersion: 1, elementId: "e", duration: -5 },
			}),
		).toBeNull();
	});

	test("rejects non-integer startTime (ticks are integers)", () => {
		expect(
			parseTimelineEditCommand({
				kind: "timeline.trim",
				commandId: "x",
				expectedRevision: 1,
				sceneId: "s",
				payload: { payloadVersion: 1, elementId: "e", startTime: 1.5 },
			}),
		).toBeNull();
	});
	test("accepts only a non-empty source-qualified set-name intent", () => {
		const command = {
			kind: "timeline.edit-element",
			commandId: "rename",
			expectedRevision: 0,
			sceneId: "scene-main",
			payload: {
				payloadVersion: 1,
				sourceTrackId: "main",
				elementId: "el-1",
				action: "set-name",
				name: "New name",
			},
		};
		expect(parseTimelineEditCommand(command)).toEqual(command);
		expect(
			parseTimelineEditCommand({
				...command,
				payload: { ...command.payload, name: "" },
			}),
		).toBeNull();
	});
});

type BoundaryMutation = {
	readonly kind: string;
	readonly path: readonly string[];
	readonly value?: unknown;
	readonly omit?: boolean;
};

function boundaryCommand(kind: string): Record<string, unknown> {
	const payload = boundary.payloads[kind as keyof typeof boundary.payloads];
	if (!payload) throw new Error(`missing base payload for ${kind}`);
	return structuredClone({ ...boundary.envelope, kind, payload });
}

function mutatedCommand(mutation: BoundaryMutation): Record<string, unknown> {
	const command = boundaryCommand(mutation.kind);
	let parent = command;
	for (const segment of mutation.path.slice(0, -1)) {
		const child = parent[segment];
		if (child === null || typeof child !== "object" || Array.isArray(child)) {
			throw new Error(`invalid fixture path ${mutation.path.join(".")}`);
		}
		parent = child as Record<string, unknown>;
	}
	const key = mutation.path[mutation.path.length - 1];
	if (key === undefined) throw new Error("fixture mutation requires a path");
	if (mutation.omit) delete parent[key];
	else parent[key] = structuredClone(mutation.value);
	return command;
}

describe("shared timeline-command structural boundaries", () => {
	test("covers every public kind without changing valid wire content", () => {
		expect(Object.keys(boundary.payloads).sort()).toEqual(
			[...TIMELINE_COMMAND_KINDS].sort(),
		);
		for (const kind of TIMELINE_COMMAND_KINDS) {
			const command = boundaryCommand(kind);
			expect(canonicalJson(parseTimelineEditCommand(command))).toBe(
				canonicalJson(command),
			);
		}
	});
	for (const entry of boundary.reject) {
		test(`rejects malformed ${entry.name}`, () => {
			expect(parseTimelineEditCommand(mutatedCommand(entry))).toBeNull();
		});
	}
	for (const entry of boundary.accept) {
		test(`preserves ${entry.name}`, () => {
			const command = mutatedCommand(entry);
			expect(canonicalJson(parseTimelineEditCommand(command))).toBe(
				canonicalJson(command),
			);
		});
	}
	for (const kind of TIMELINE_COMMAND_KINDS) {
		test(`${kind} rejects unknown fields and wrong payload versions`, () => {
			for (const mutation of [
				{ kind, path: ["extra"], value: true },
				{ kind, path: ["payload", "extra"], value: true },
				{ kind, path: ["payload", "payloadVersion"], value: 2 },
				{ kind, path: ["payload", "payloadVersion"], omit: true },
			]) {
				expect(parseTimelineEditCommand(mutatedCommand(mutation))).toBeNull();
			}
			for (const field of boundary.requiredPayloadFields[kind] ?? []) {
				expect(
					parseTimelineEditCommand(
						mutatedCommand({ kind, path: ["payload", field], omit: true }),
					),
				).toBeNull();
			}
		});
	}
	test("optional fields remain absent rather than being canonicalized", () => {
		const command = boundaryCommand("timeline.add-track");
		delete (command.payload as Record<string, unknown>).name;
		expect(canonicalJson(parseTimelineEditCommand(command))).toBe(
			canonicalJson(command),
		);
		expect(command).not.toHaveProperty("mergeKey");
	});
	test("duplicate requires bounded unique nested identities", () => {
		const valid = boundaryCommand("timeline.duplicate");
		expect(parseTimelineEditCommand(valid)).not.toBeNull();
		const payload = valid.payload as { tracks: Array<Record<string, unknown>> };
		const baseTrack = payload.tracks[0];
		if (!baseTrack) throw new Error("duplicate fixture must contain one track");
		const cases: Record<string, unknown>[] = [
			{ ...payload, tracks: [] },
			{
				...payload,
				tracks: [
					{
						...baseTrack,
						elements: Array.from({ length: 1025 }, (_, index) => ({
							elementId: `element-${index}`,
							newElementId: `duplicate-${index}`,
						})),
					},
				],
			},
			{ ...payload, tracks: [baseTrack, { ...baseTrack, newTrackId: "next" }] },
			{
				...payload,
				tracks: [baseTrack, { ...baseTrack, sourceTrackId: "other" }],
			},
			{
				...payload,
				tracks: [
					baseTrack,
					{
						...baseTrack,
						sourceTrackId: "other",
						newTrackId: "next",
						elements: [{ elementId: "clip", newElementId: "duplicate-clip" }],
					},
				],
			},
			{
				...payload,
				tracks: [
					{
						...baseTrack,
						elements: [
							{ elementId: "clip", newElementId: "one" },
							{ elementId: "clip", newElementId: "two" },
						],
					},
				],
			},
			{
				...payload,
				tracks: [
					{ ...baseTrack, elements: [{ elementId: "clip", newElementId: "" }] },
				],
			},
			{ ...payload, tracks: [{ ...baseTrack, unsupported: true }] },
		];
		for (const duplicate of cases) {
			expect(
				parseTimelineEditCommand({ ...valid, payload: duplicate }),
			).toBeNull();
		}
	});
	test("paste accepts signed safe ticks and rejects cardinality or snapshot boundary violations", () => {
		const valid = boundaryCommand("timeline.paste");
		expect(parseTimelineEditCommand(valid)).not.toBeNull();
		const payload = valid.payload as Record<string, unknown>;
		for (const time of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
			expect(
				parseTimelineEditCommand({ ...valid, payload: { ...payload, time } }),
			).not.toBeNull();
		}
		for (const time of [
			Number.MIN_SAFE_INTEGER - 1,
			Number.MAX_SAFE_INTEGER + 1,
			1.5,
		]) {
			expect(
				parseTimelineEditCommand({ ...valid, payload: { ...payload, time } }),
			).toBeNull();
		}
		const tracks = payload.tracks as Array<Record<string, unknown>>;
		const group = tracks[0];
		if (!group) throw new Error("paste fixture must contain a group");
		const element = (group.elements as Array<Record<string, unknown>>)[0];
		if (!element) throw new Error("paste fixture must contain an element");
		const badData = {
			...(element.elementData as Record<string, unknown>),
			id: "forbidden",
		};
		expect(
			parseTimelineEditCommand({
				...valid,
				payload: {
					...payload,
					tracks: [
						{ ...group, elements: [{ ...element, elementData: badData }] },
					],
				},
			}),
		).toBeNull();
	});
	test("rejects non-JSON values without narrowing opaque JSON schemas", () => {
		for (const mutation of [
			{
				kind: "timeline.set-params",
				path: ["payload", "params", "value"],
				value: Number.NaN,
			},
			{
				kind: "timeline.set-effect",
				path: ["payload", "effect", "params", "value"],
				value: Number.POSITIVE_INFINITY,
			},
			{
				kind: "timeline.set-mask",
				path: ["payload", "mask", "params"],
				value: { callback: () => 1 },
			},
			{
				kind: "timeline.set-animation",
				path: ["payload", "keyframes"],
				value: [undefined],
			},
		]) {
			const command = boundaryCommand(mutation.kind);
			let parent = command;
			for (const segment of mutation.path.slice(0, -1)) {
				parent = parent[segment] as Record<string, unknown>;
			}
			const key = mutation.path[mutation.path.length - 1];
			if (key === undefined) throw new Error("missing mutation target");
			parent[key] = mutation.value;
			expect(parseTimelineEditCommand(command)).toBeNull();
		}
	});
	test("public typed envelopes round-trip all fourteen animation and retime actions", () => {
		const semanticCases = semanticMatrix.cases as {
			name: string;
			kind: string;
			payload: Record<string, unknown>;
		}[];
		expect(semanticCases.length).toBeGreaterThanOrEqual(14);
		const actions = new Set(
			semanticCases.map((entry) => `${entry.kind}:${entry.payload.action}`),
		);
		expect(actions.size).toBe(14);
		for (const [index, entry] of semanticCases.entries()) {
			const command = {
				kind: entry.kind,
				commandId: `serde-semantic-${index}`,
				expectedRevision: index,
				sceneId: "scene-main",
				payload: entry.payload,
			};
			const parsed = parseTimelineEditCommand(command);
			expect(parsed, entry.name).not.toBeNull();
			expect(canonicalJson(parsed), entry.name).toBe(canonicalJson(command));
		}
	});
	test("public typed envelopes round-trip all six movement actions", () => {
		const movementCases = movementSemanticMatrix.cases.filter(
			(entry) => entry.status === "applied",
		);
		const actions = new Set(movementCases.map((entry) => entry.payload.action));
		expect(actions.size).toBe(6);
		for (const [index, entry] of movementCases.entries()) {
			const command = {
				kind: entry.kind,
				commandId: `serde-movement-${index}`,
				expectedRevision: index,
				sceneId: "scene-main",
				payload: entry.payload,
			};
			const parsed = parseTimelineEditCommand(command);
			expect(parsed, entry.name).not.toBeNull();
			expect(canonicalJson(parsed), entry.name).toBe(canonicalJson(command));
		}
	});
	test("movement custom presets preserve empty labels and channels and unknown duplicate relatives", () => {
		const command = {
			kind: "timeline.edit-movement",
			commandId: "empty-custom-preset",
			expectedRevision: 0,
			sceneId: "scene-main",
			payload: {
				payloadVersion: 1,
				sourceTrackId: "main",
				elementId: "clip",
				movementId: "movement-1",
				action: "apply-preset",
				startTime: 0,
				preset: {
					id: "custom",
					label: "",
					duration: 100,
					channels: {},
					params: {},
					relativeChannels: ["future", "future"],
				},
			},
		};
		expect(canonicalJson(parseTimelineEditCommand(command))).toBe(
			canonicalJson(command),
		);
	});
	test("semantic envelope optionals omit cleanly and curve handles preserve explicit null", () => {
		const semanticCases = semanticMatrix.cases as {
			kind: string;
			payload: Record<string, unknown>;
		}[];
		const firstCase = semanticCases[0];
		if (!firstCase) throw new Error("Missing semantic upsert fixture");
		const upsert = structuredClone(firstCase.payload);
		delete upsert.ripple;
		const envelope = {
			kind: "timeline.edit-animation",
			commandId: "optional",
			expectedRevision: 0,
			sceneId: "scene-main",
			payload: upsert,
		};
		const parsed = parseTimelineEditCommand(envelope);
		expect(canonicalJson(parsed)).toBe(canonicalJson(envelope));
		expect(parsed).not.toHaveProperty("mergeKey");
		expect(parsed).not.toHaveProperty("recordHistory");
		const curveCase = semanticCases.find(
			(entry) => entry.payload.action === "curve",
		);
		if (!curveCase) throw new Error("Missing semantic curve fixture");
		const curve = structuredClone(curveCase.payload);
		const command = { ...envelope, commandId: "null-handle", payload: curve };
		const roundTrip = parseTimelineEditCommand(command);
		expect(roundTrip).not.toBeNull();
		if (!roundTrip) throw new Error("Semantic curve envelope rejected");
		expect(roundTrip.payload).toEqual(curve);
	});
});
