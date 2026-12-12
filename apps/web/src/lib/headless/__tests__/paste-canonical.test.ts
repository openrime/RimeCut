import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	type EditOutcome,
	type HeadlessSession,
	type ProjectDocument,
	type TimelineEditCommand,
	type TimelineEditResult,
} from "@rimecut/api/headless/host";
import fixture from "../../../../../../packages/api/__tests__/fixtures/paste-elements-matrix.json";

type Case = {
	name: string;
	sceneId: string;
	inputDocument: ProjectDocument;
	payload: unknown;
	status: "applied" | "failed";
	parserAccepts: boolean;
	expectedDocument: ProjectDocument;
};
type Evidence = {
	name: string;
	result: TimelineEditResult;
	cached: TimelineEditResult;
	applied: ProjectDocument;
	undoResult?: TimelineEditResult;
	undone?: ProjectDocument;
	redoResult?: TimelineEditResult;
	redone?: ProjectDocument;
};
const cases = fixture.cases as unknown as Case[];
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const withoutRevision = (document: ProjectDocument) => {
	const { revision: _revision, ...rest } = document;
	return rest;
};
async function open(document: ProjectDocument): Promise<HeadlessSession> {
	return createInMemoryEngine({
		editExecutor: async (draft, edit) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(edit)),
			) as EditOutcome,
	}).openSession({ document: structuredClone(document) });
}
function command(
	payload: unknown,
	commandId: string,
	revision: number,
	sceneId: string,
): TimelineEditCommand | null {
	return parseTimelineEditCommand({
		kind: "timeline.paste",
		commandId,
		expectedRevision: revision,
		sceneId,
		payload,
	});
}

test("actual Rust WASM paste matches 15 fixed full-document oracles and strict native evidence", async () => {
	expect(cases).toHaveLength(15);
	const evidencePath = process.env.RIMECUT_PASTE_NATIVE_MATRIX;
	const evidence: Evidence[] | undefined = evidencePath
		? JSON.parse(await readFile(evidencePath, "utf8"))
		: undefined;
	if (evidence)
		expect(evidence.map((entry) => entry.name).sort()).toEqual(
			cases.map((entry) => entry.name).sort(),
		);
	for (const [index, entry] of cases.entries()) {
		const session = await open(entry.inputDocument);
		try {
			const before = await session.snapshot();
			expect(before).toEqual(entry.inputDocument);
			const edit = command(
				entry.payload,
				`paste-matrix-${index}`,
				before.revision.counter,
				entry.sceneId,
			);
			expect(edit !== null, `${entry.name}: public parser`).toBe(
				entry.parserAccepts,
			);
			if (!edit) {
				expect(entry.status).toBe("failed");
				expect(await session.snapshot()).toEqual(before);
				const native = evidence?.find((value) => value.name === entry.name) as
					| (Evidence & { parserAccepts?: boolean })
					| undefined;
				if (native) {
					expect(native.parserAccepts).toBe(false);
					expect(native.applied).toEqual(before);
				}
				continue;
			}
			const result = await session.executeEdit(edit);
			expect(result.status, entry.name).toBe(entry.status);
			const applied = await session.snapshot();
			expect(
				withoutRevision(applied),
				`${entry.name}: independent full document`,
			).toEqual(withoutRevision(entry.expectedDocument));
			const cached = await session.executeEdit(edit);
			expect(json(cached)).toEqual(json(result));
			expect(await session.snapshot()).toEqual(applied);
			const native = evidence?.find((value) => value.name === entry.name);
			if (native) {
				expect(applied).toEqual(native.applied);
				expect(json(result)).toEqual(native.result);
				expect(json(cached)).toEqual(native.cached);
			}
			if (entry.status === "applied") {
				const undoResult = await session.undoEdit();
				const undone = await session.snapshot();
				expect(undoResult.status).toBe("applied");
				expect(withoutRevision(undone)).toEqual(withoutRevision(before));
				const redoResult = await session.redoEdit();
				const redone = await session.snapshot();
				expect(redoResult.status).toBe("applied");
				expect(withoutRevision(redone)).toEqual(withoutRevision(applied));
				if (native) {
					if (
						!native.undoResult ||
						!native.undone ||
						!native.redoResult ||
						!native.redone
					)
						throw new Error(
							`Missing native paste history evidence: ${entry.name}`,
						);
					expect(json(undoResult)).toEqual(native.undoResult);
					expect(undone).toEqual(native.undone);
					expect(json(redoResult)).toEqual(native.redoResult);
					expect(redone).toEqual(native.redone);
				}
			}
		} finally {
			await session.dispose();
		}
	}
});

test("public paste parser rejects malformed fixture payloads without executor fallback", () => {
	for (const entry of cases.filter((value) => !value.parserAccepts))
		expect(
			command(entry.payload, "paste-invalid", 0, entry.sceneId),
			entry.name,
		).toBeNull();
});
