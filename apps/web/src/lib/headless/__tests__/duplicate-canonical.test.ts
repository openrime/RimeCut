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
import fixture from "../../../../../../packages/api/__tests__/fixtures/duplicate-elements-matrix.json";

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
		kind: "timeline.duplicate",
		commandId,
		expectedRevision: revision,
		sceneId,
		payload,
	});
}

test("actual Rust WASM duplicate matches 11 fixed full-document oracles and strict native evidence", async () => {
	const evidencePath = process.env.RIMECUT_DUPLICATE_NATIVE_MATRIX;
	const evidence: Evidence[] | undefined = evidencePath
		? JSON.parse(await readFile(evidencePath, "utf8"))
		: undefined;
	const names = Object.create(null) as Record<string, true>;
	for (const entry of cases) {
		expect(
			names[entry.name],
			`unique fixture name ${entry.name}`,
		).toBeUndefined();
		names[entry.name] = true;
	}
	if (evidence)
		expect(evidence.map((entry) => entry.name).sort()).toEqual(
			cases.map((entry) => entry.name).sort(),
		);

	for (const [index, entry] of cases.entries()) {
		const session = await open(entry.inputDocument);
		try {
			const before = await session.snapshot();
			expect(before, `${entry.name}: ingress`).toEqual(entry.inputDocument);
			const edit = command(
				entry.payload,
				`duplicate-matrix-${index}`,
				before.revision.counter,
				entry.sceneId,
			);
			expect(edit !== null, `${entry.name}: public parser`).toBe(
				entry.parserAccepts,
			);
			if (!edit) {
				expect(entry.status).toBe("failed");
				expect(await session.snapshot()).toEqual(before);
				continue;
			}
			const result = await session.executeEdit(edit);
			expect(result.status, entry.name).toBe(entry.status);
			const applied = await session.snapshot();
			expect(
				withoutRevision(applied),
				`${entry.name}: independent entire raw document`,
			).toEqual(withoutRevision(entry.expectedDocument));
			expect(applied.revision.counter).toBe(
				before.revision.counter + (entry.status === "applied" ? 1 : 0),
			);
			if (entry.status === "failed") expect(applied).toEqual(before);
			const cached = await session.executeEdit(edit);
			expect(json(cached), `${entry.name}: replay result`).toEqual(
				json(result),
			);
			expect(await session.snapshot()).toEqual(applied);

			const native = evidence?.find((value) => value.name === entry.name);
			if (evidence && !native)
				throw new Error(`Missing native evidence ${entry.name}`);
			if (native) {
				expect(applied, `${entry.name}: full revision/hash`).toEqual(
					native.applied,
				);
				expect(json(result), `${entry.name}: full result`).toEqual(
					native.result,
				);
				expect(json(cached), `${entry.name}: cached result`).toEqual(
					native.cached,
				);
			}

			if (entry.status === "applied") {
				const undoResult = await session.undoEdit();
				expect(undoResult.status, `${entry.name}: undo`).toBe("applied");
				const undone = await session.snapshot();
				expect(withoutRevision(undone)).toEqual(withoutRevision(before));
				const redoResult = await session.redoEdit();
				expect(redoResult.status, `${entry.name}: redo`).toBe("applied");
				const redone = await session.snapshot();
				expect(withoutRevision(redone)).toEqual(withoutRevision(applied));
				expect(redone.revision.counter).toBe(before.revision.counter + 3);
				if (native) {
					if (
						!native.undoResult ||
						!native.undone ||
						!native.redoResult ||
						!native.redone
					)
						throw new Error(`Missing native history evidence ${entry.name}`);
					expect(json(undoResult)).toEqual(native.undoResult);
					expect(undone).toEqual(native.undone);
					expect(json(redoResult)).toEqual(native.redoResult);
					expect(redone).toEqual(native.redone);
				}
			}
			const reopened = await open(applied);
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

test("public duplicate parser rejects malformed fixture payloads without private executor fallback", () => {
	for (const entry of cases.filter((value) => !value.parserAccepts)) {
		expect(
			command(entry.payload, "invalid", 0, entry.sceneId),
			entry.name,
		).toBeNull();
	}
});
