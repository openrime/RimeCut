import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
	executeTimelineEditJson,
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	parseProjectTransactionPayload,
	type DocumentDelta,
	type HeadlessSession,
	type ProjectCommand,
	type ProjectCommandResult,
	type ProjectDocument,
	type ProjectTransactionOutcome,
	type ProjectTransactionOperation,
	type TimelineEditResult,
} from "@rimecut/api/headless/host";
import { canonicalJsonStringify } from "@rimecut/api/headless/host";
import fixture from "../../../../../../packages/api/__tests__/fixtures/project-transaction-matrix.json";

type Case = {
	name: string;
	inputDocument: ProjectDocument;
	expectedDocument: ProjectDocument;
	payload: unknown;
	status: ProjectCommandResult["status"];
	parserAccepts: boolean;
	operationIndex?: number;
	expectedDelta?: DocumentDelta;
};
type Evidence = {
	name: string;
	result: ProjectCommandResult;
	cached: ProjectCommandResult;
	applied: ProjectDocument;
	delta?: DocumentDelta;
	undoResult?: TimelineEditResult;
	undone?: ProjectDocument;
	redoResult?: TimelineEditResult;
	redone?: ProjectDocument;
};
const cases = fixture.cases as unknown as Case[];
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const noRevision = ({ revision: _, ...rest }: ProjectDocument) => rest;
function isRawPayload(value: unknown): value is ProjectCommand["payload"] {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
const OWNED_PATH: Record<string, true> = Object.fromEntries(
	[
		"/scenes",
		"/currentSceneId",
		"/timeline/durationMicroseconds",
		"/timeline/frameRateNumerator",
		"/timeline/frameRateDenominator",
		"/metadata/title",
		"/metadata/updatedAtMs",
		"/renderSettings",
		...[
			"width",
			"height",
			"background",
			"canvasSizeMode",
			"lastCustomCanvasSize",
			"originalCanvasSize",
			"extensions",
		].map((key) => `/renderSettings/${key}`),
	].map((path) => [path, true] as const),
);
async function open(document = fixture.seed as unknown as ProjectDocument) {
	return createInMemoryEngine({
		editExecutor: async (draft, edit) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(edit)),
			),
		projectTransactionExecutor: async (draft, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(draft),
					JSON.stringify(payload),
				),
			),
		projectTransactionHistoryExecutor: async (draft, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(draft),
					JSON.stringify(delta),
					direction,
				),
			),
	}).openSession({ document: structuredClone(document) });
}
async function tx(
	s: HeadlessSession,
	id: string,
	operations: unknown[],
	history = "record",
) {
	return s.apply({
		kind: "project.transaction",
		commandId: id,
		expectedRevision: (await s.snapshot()).revision.counter,
		payload: { payloadVersion: 1, history, operations },
	});
}
function applied(result: { status: string }) {
	expect(result.status).toBe("applied");
}

test("24 independent full-document oracles through real WASM and public session.apply, strict native evidence", async () => {
	const path = process.env.RIMECUT_PROJECT_TRANSACTION_NATIVE_MATRIX;
	const evidence: Evidence[] | undefined = path
		? JSON.parse(await readFile(path, "utf8"))
		: undefined;
	if (evidence)
		expect(evidence.map((x) => x.name).sort()).toEqual(
			cases.map((x) => x.name).sort(),
		);
	expect(new Set(cases.map((x) => x.name)).size).toBe(24);
	for (const [index, c] of cases.entries()) {
		const s = await open(c.inputDocument);
		try {
			const before = await s.snapshot();
			expect(before, c.name).toEqual(c.inputDocument);
			const parsedPayload = parseProjectTransactionPayload(c.payload);
			expect(parsedPayload !== null, c.name).toBe(c.parserAccepts);
			const execution = JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(before),
					JSON.stringify(c.payload),
				),
			) as ProjectTransactionOutcome;
			if (execution.status === "changed") {
				if (!c.expectedDelta)
					throw new Error(`Missing expected delta ${c.name}`);
				expect(execution.delta, c.name).toEqual(c.expectedDelta);
				for (const change of execution.delta.changes) {
					expect(OWNED_PATH[change.path], change.path).toBe(true);
					for (const presence of [change.before, change.after])
						expect(Object.keys(presence).sort()).toEqual(
							presence.present ? ["present", "value"] : ["present"],
						);
				}
			}
			if (!isRawPayload(c.payload))
				throw new Error(`Invalid fixture payload object ${c.name}`);
			const command = {
				kind: "project.transaction" as const,
				commandId: `matrix-${index}`,
				expectedRevision: before.revision.counter,
				payload: c.payload,
			};
			const result = await s.apply(command);
			expect(result.status, c.name).toBe(c.status);
			if (c.parserAccepts && c.operationIndex !== undefined)
				expect(result).toMatchObject({
					status: "failed",
					error: { detail: { operationIndex: c.operationIndex } },
				});
			const actual = await s.snapshot();
			expect(
				noRevision(actual),
				`${c.name}: independent entire raw document`,
			).toEqual(noRevision(c.expectedDocument));
			expect(actual.revision.counter).toBe(
				before.revision.counter + (c.status === "applied" ? 1 : 0),
			);
			if (c.status !== "applied") expect(actual).toEqual(before);
			const cached = await s.apply(command);
			expect(cached).toEqual(result);
			expect(await s.snapshot()).toEqual(actual);
			const native = evidence?.find((x) => x.name === c.name);
			if (evidence && !native)
				throw new Error(`Missing native evidence ${c.name}`);
			if (native) {
				expect(actual, `${c.name}: full revision/hash`).toEqual(native.applied);
				expect(json(result), `${c.name}: full serialized result`).toEqual(
					native.result,
				);
				expect(json(cached)).toEqual(native.cached);
				if (execution.status === "changed") {
					if (!native.delta) throw new Error(`Missing native delta ${c.name}`);
					expect(execution.delta).toEqual(native.delta);
				}
			}
			if (c.status === "applied" && parsedPayload?.history === "record") {
				expect(result).toMatchObject({
					undoToken: `undo-matrix-${index}`,
					history: {
						undoDepth: 1,
						redoDepth: 0,
						undoToken: `undo-matrix-${index}`,
					},
				});
				const undoResult = await s.undoEdit();
				applied(undoResult);
				const undone = await s.snapshot();
				expect(noRevision(undone)).toEqual(noRevision(before));
				const redoResult = await s.redoEdit();
				applied(redoResult);
				const redone = await s.snapshot();
				expect(noRevision(redone)).toEqual(noRevision(actual));
				expect(redone.revision.counter).toBe(before.revision.counter + 3);
				if (native) {
					if (
						!native.undoResult ||
						!native.undone ||
						!native.redoResult ||
						!native.redone
					)
						throw new Error(`Missing native history evidence ${c.name}`);
					expect(json(undoResult)).toEqual(native.undoResult);
					expect(undone).toEqual(native.undone);
					expect(json(redoResult)).toEqual(native.redoResult);
					expect(redone).toEqual(native.redone);
				}
			}
			const reopened = await open(actual);
			try {
				expect(await reopened.snapshot()).toEqual(actual);
			} finally {
				await reopened.dispose();
			}
		} finally {
			await s.dispose();
		}
	}
});

test("nine distinct strict operation serializers reject caller patches and unknown envelope fields", () => {
	const representatives = new Map<string, ProjectTransactionOperation>();
	for (const c of cases.filter((c) => c.parserAccepts)) {
		const parsed = parseProjectTransactionPayload(c.payload);
		if (!parsed) throw new Error(`Invalid accepted fixture payload ${c.name}`);
		for (const op of parsed.operations) representatives.set(op.op, op);
	}
	expect(representatives.size).toBe(9);
	for (const op of representatives.values()) {
		const payload = { payloadVersion: 1, history: "record", operations: [op] };
		const parsed = parseProjectTransactionPayload(json(payload));
		if (!parsed) throw new Error(`Invalid representative payload ${op.op}`);
		expect(canonicalJsonStringify(parsed)).toBe(
			canonicalJsonStringify(payload),
		);
		expect(
			parseProjectTransactionPayload({ ...payload, changes: [] }),
		).toBeNull();
		expect(
			parseProjectTransactionPayload({
				...payload,
				operations: [{ ...op, patch: [] }],
			}),
		).toBeNull();
	}
});

test("mixed real timeline, settings, deletion history preserves the earlier deleted-scene entry", async () => {
	const s = await open();
	try {
		const seed = await s.snapshot();
		const edit = parseTimelineEditCommand({
			kind: "timeline.trim",
			commandId: "trim-B",
			expectedRevision: 0,
			sceneId: "B",
			payload: { payloadVersion: 1, elementId: "video-B", duration: 60000 },
		});
		if (!edit) throw new Error("invalid fixed trim intent");
		const trim = await s.executeEdit(edit);
		applied(trim);
		expect(trim).toMatchObject({
			history: { undoDepth: 1, redoDepth: 0, undoToken: "undo-trim-B" },
		});
		const afterTrim = await s.snapshot();
		applied(
			await tx(s, "settings", [
				{ op: "project.update-settings", updates: { frameRateNumerator: 24 } },
			]),
		);
		const afterSettings = await s.snapshot();
		applied(await tx(s, "remove", [{ op: "scene.remove", sceneIds: ["B"] }]));
		const afterRemove = await s.snapshot();
		for (const expected of [afterSettings, afterTrim, seed]) {
			applied(await s.undoEdit());
			expect(noRevision(await s.snapshot())).toEqual(noRevision(expected));
		}
		for (const expected of [afterTrim, afterSettings, afterRemove]) {
			applied(await s.redoEdit());
			expect(noRevision(await s.snapshot())).toEqual(noRevision(expected));
		}
		expect((await s.snapshot()).revision.counter).toBe(9);
	} finally {
		await s.dispose();
	}
});

test("later navigation and timestamps survive replay, invalid navigation falls back, business forks redo", async () => {
	const s = await open();
	try {
		applied(
			await tx(s, "title", [
				{
					op: "project.update-metadata",
					updates: { title: "After", updatedAtMs: 1 },
				},
			]),
		);
		applied(
			await tx(
				s,
				"later-navigation",
				[
					{ op: "scene.set-current", sceneId: "B" },
					{ op: "project.update-metadata", updates: { updatedAtMs: 2 } },
				],
				"none",
			),
		);
		applied(await s.undoEdit());
		expect(await s.snapshot()).toMatchObject({
			currentSceneId: "B",
			metadata: { title: "Before", updatedAtMs: 2 },
		});
		applied(
			await tx(
				s,
				"navigate-with-redo",
				[{ op: "scene.set-current", sceneId: "A" }],
				"none",
			),
		);
		applied(await s.redoEdit());
		expect(await s.snapshot()).toMatchObject({
			currentSceneId: "A",
			metadata: { title: "After", updatedAtMs: 2 },
		});
		applied(await tx(s, "remove", [{ op: "scene.remove", sceneIds: ["B"] }]));
		applied(await s.undoEdit());
		applied(
			await tx(
				s,
				"select-restored",
				[{ op: "scene.set-current", sceneId: "B" }],
				"none",
			),
		);
		applied(await s.redoEdit());
		expect((await s.snapshot()).currentSceneId).toBe("A");
		applied(await s.undoEdit());
		applied(
			await tx(
				s,
				"business-fork",
				[{ op: "project.update-settings", updates: { width: 777 } }],
				"none",
			),
		);
		expect((await s.redoEdit()).status).toBe("failed");
	} finally {
		await s.dispose();
	}
});

test("preimage conflicts are atomic and retryable; recorded transactions reject even empty groups", async () => {
	const s = await open();
	try {
		applied(
			await tx(s, "record", [
				{ op: "project.update-metadata", updates: { title: "After" } },
			]),
		);
		applied(
			await tx(
				s,
				"conflict",
				[{ op: "project.update-metadata", updates: { title: "Conflict" } }],
				"none",
			),
		);
		const before = await s.snapshot();
		expect((await s.undoEdit()).status).toBe("failed");
		expect(await s.snapshot()).toEqual(before);
		applied(
			await tx(
				s,
				"restore",
				[{ op: "project.update-metadata", updates: { title: "After" } }],
				"none",
			),
		);
		applied(await s.undoEdit());
		expect((await s.snapshot()).metadata.title).toBe("Before");
		await s.beginEditGroup("empty");
		const grouped = await s.snapshot();
		expect(
			(await tx(s, "group-record", [{ op: "scene.set-current", sceneId: "A" }]))
				.status,
		).toBe("failed");
		expect(await s.snapshot()).toEqual(grouped);
		await s.endEditGroup();
		applied(await s.redoEdit());
		expect((await s.snapshot()).metadata.title).toBe("After");
	} finally {
		await s.dispose();
	}
});

test("new-kind unchanged cache precedes stale checks; conflicting IDs, stale revisions and safe maximum are atomic", async () => {
	const seed = structuredClone(fixture.seed) as unknown as ProjectDocument;
	const s = await open({
		...seed,
		revision: { counter: Number.MAX_SAFE_INTEGER - 1, hash: "0".repeat(64) },
	});
	try {
		const command = {
			kind: "project.transaction" as const,
			commandId: "noop",
			expectedRevision: Number.MAX_SAFE_INTEGER - 1,
			payload: {
				payloadVersion: 1,
				history: "record",
				operations: [{ op: "scene.set-current", sceneId: "A" }],
			},
		};
		const noop = await s.apply(command);
		expect(noop.status).toBe("unchanged");
		applied(
			await tx(s, "last", [
				{ op: "project.update-metadata", updates: { title: "Last" } },
			]),
		);
		const before = await s.snapshot();
		expect(await s.apply(command)).toEqual(noop);
		expect(
			(
				await s.apply({
					...command,
					payload: {
						...command.payload,
						operations: [{ op: "scene.set-current", sceneId: "B" }],
					},
				})
			).status,
		).toBe("failed");
		expect((await s.apply({ ...command, commandId: "stale" })).status).toBe(
			"failed",
		);
		expect(
			(
				await tx(s, "overflow", [
					{ op: "project.update-metadata", updates: { title: "Overflow" } },
				])
			).status,
		).toBe("failed");
		expect((await s.undoEdit()).status).toBe("failed");
		expect(await s.snapshot()).toEqual(before);
		const maximumNoop = await tx(s, "maximum-noop", [
			{ op: "scene.set-current", sceneId: "A" },
		]);
		expect(maximumNoop.status).toBe("unchanged");
		expect(await s.snapshot()).toEqual(before);
	} finally {
		await s.dispose();
	}
});
