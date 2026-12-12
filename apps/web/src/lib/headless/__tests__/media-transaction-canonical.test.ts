import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import {
	createInMemoryEngine,
	parseProjectTransactionPayload,
	type ProjectDocument,
	type ProjectTransactionOutcome,
	type ProjectCommandResult,
	type TimelineEditResult,
} from "@rimecut/api/headless/host";
import fixture from "../../../../../../packages/api/__tests__/fixtures/media-transaction-matrix.json";
type MatrixCase = {
	name: string;
	inputDocument: ProjectDocument;
	payload: unknown;
	parserAccepts: boolean;
	status: "applied" | "failed";
	expectedDocument: ProjectDocument;
};
type Evidence = {
	name: string;
	result: ProjectCommandResult;
	cached: ProjectCommandResult;
	applied: ProjectDocument;
	undoResult?: TimelineEditResult;
	undone?: ProjectDocument;
	redoResult?: TimelineEditResult;
	redone?: ProjectDocument;
};
const cases = fixture.cases as unknown as MatrixCase[];
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const content = ({ revision: _revision, ...document }: ProjectDocument) =>
	document;
test("actual WASM media transactions match eleven independent complete documents and strict native history evidence", async () => {
	const path = process.env.RIMECUT_MEDIA_TRANSACTION_NATIVE_MATRIX;
	const native: Evidence[] | undefined = path
		? JSON.parse(await readFile(path, "utf8"))
		: undefined;
	if (native)
		expect(native.map((e) => e.name).sort()).toEqual(
			cases.map((c) => c.name).sort(),
		);
	const engine = createInMemoryEngine({
		projectTransactionExecutor: async (document, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(document),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (document, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(document),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
	});
	for (const [index, c] of cases.entries()) {
		const session = await engine.openSession({
			document: structuredClone(c.inputDocument),
		});
		try {
			const before = await session.snapshot();
			expect(before).toEqual(c.inputDocument);
			expect(parseProjectTransactionPayload(c.payload) !== null, c.name).toBe(
				c.parserAccepts,
			);
			const command = {
				kind: "project.transaction" as const,
				commandId: `media-matrix-${index}`,
				expectedRevision: before.revision.counter,
				payload: c.payload as Readonly<Record<string, unknown>>,
			};
			const result = await session.apply(command);
			expect(result.status, `${c.name}: ${JSON.stringify(result)}`).toBe(
				c.status,
			);
			const applied = await session.snapshot();
			expect(content(applied), c.name).toEqual(content(c.expectedDocument));
			expect(applied.revision.counter).toBe(
				before.revision.counter + (c.status === "applied" ? 1 : 0),
			);
			if (c.status === "failed") expect(applied).toEqual(before);
			const cached = await session.apply(command);
			expect(json(cached)).toEqual(json(result));
			expect(await session.snapshot()).toEqual(applied);
			const evidence = native?.find((e) => e.name === c.name);
			if (native && !evidence)
				throw new Error(`Missing native media case ${c.name}`);
			if (evidence) {
				expect(json(result)).toEqual(evidence.result);
				expect(json(cached)).toEqual(evidence.cached);
				expect(applied).toEqual(evidence.applied);
			}
			if (c.status === "applied") {
				const undoResult = await session.undoEdit();
				expect(undoResult.status).toBe("applied");
				const undone = await session.snapshot();
				expect(content(undone)).toEqual(content(before));
				const redoResult = await session.redoEdit();
				expect(redoResult.status).toBe("applied");
				const redone = await session.snapshot();
				expect(content(redone)).toEqual(content(applied));
				expect(redone.revision.counter).toBe(before.revision.counter + 3);
				if (evidence) {
					if (
						!evidence.undoResult ||
						!evidence.undone ||
						!evidence.redoResult ||
						!evidence.redone
					)
						throw new Error(`Missing native media history ${c.name}`);
					expect(json(undoResult)).toEqual(evidence.undoResult);
					expect(undone).toEqual(evidence.undone);
					expect(json(redoResult)).toEqual(evidence.redoResult);
					expect(redone).toEqual(evidence.redone);
				}
			} else expect((await session.undoEdit()).status).toBe("failed");
			const reopened = await engine.openSession({ document: applied });
			try {
				expect(await reopened.snapshot()).toEqual(applied);
			} finally {
				await reopened.dispose();
			}
		} finally {
			await session.dispose();
		}
	}
});

test("actual WASM media import owns fractional FPS policy and undo restores catalog and project rate atomically", async () => {
	for (const [fps, numerator, denominator] of [
		[59.94, 60000, 1001],
		[47.5, 95, 2],
		[24, 30, 1],
	]) {
		const engine = createInMemoryEngine({
			projectTransactionExecutor: async (document, payload) =>
				JSON.parse(
					executeProjectTransactionJson(
						JSON.stringify(document),
						JSON.stringify(payload),
					),
				) as ProjectTransactionOutcome,
			projectTransactionHistoryExecutor: async (document, delta, direction) =>
				JSON.parse(
					reapplyProjectDocumentDeltaJson(
						JSON.stringify(document),
						JSON.stringify(delta),
						direction,
					),
				) as ProjectTransactionOutcome,
		});
		const before = structuredClone(cases[0].inputDocument);
		const session = await engine.openSession({ document: before });
		try {
			const result = await session.apply({
				kind: "project.transaction",
				commandId: "video-fps",
				expectedRevision: 0,
				payload: {
					payloadVersion: 2,
					history: "record",
					operations: [
						{
							op: "media.import",
							media: {
								mediaId: "fps-source",
								descriptorVersion: 1,
								metadata: { type: "video", fps },
							},
						},
					],
				},
			});
			expect(result.status).toBe("applied");
			const applied = await session.snapshot();
			expect(applied.timeline).toMatchObject({
				frameRateNumerator: numerator,
				frameRateDenominator: denominator,
			});
			expect(applied.media).toHaveLength((before.media?.length ?? 0) + 1);
			expect((await session.undoEdit()).status).toBe("applied");
			const undone = await session.snapshot();
			expect(content(undone)).toEqual(content(before));
			expect((await session.redoEdit()).status).toBe("applied");
			expect(content(await session.snapshot())).toEqual(content(applied));
		} finally {
			await session.dispose();
		}
	}
});
