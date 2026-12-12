import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	type EditOutcome,
	type ProjectCommandKind,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import matrix from "../../../../../../packages/api/__tests__/fixtures/document-preservation-matrix.json";

type Entry = {
	name: string;
	inputDocument: ProjectDocument;
	expectedDocument: ProjectDocument;
	kind: string;
	payload: Record<string, unknown>;
	status: "applied" | "failed";
};
type Evidence = {
	name: string;
	applied: ProjectDocument;
	undone?: ProjectDocument;
	redone?: ProjectDocument;
};
const cases = matrix.cases as unknown as Entry[];
async function open(document: ProjectDocument) {
	return createInMemoryEngine({
		editExecutor: async (draft, edit) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(edit)),
			) as EditOutcome,
	}).openSession({ document: structuredClone(document) });
}
function noRevision(d: ProjectDocument) {
	const { revision: _, ...rest } = d;
	return rest;
}

test("actual WASM matches every fixed complete raw document and native SDK hash exactly", async () => {
	const path = process.env.RIMECUT_DOCUMENT_NATIVE_MATRIX;
	const evidence = path
		? (JSON.parse(await readFile(path, "utf8")) as Evidence[])
		: undefined;
	if (evidence) {
		expect(evidence).toHaveLength(cases.length);
		expect(evidence.map((x) => x.name).sort()).toEqual(
			cases.map((x) => x.name).sort(),
		);
	}
	expect(new Set(cases.map((x) => x.name)).size).toBe(cases.length);
	for (const [i, c] of cases.entries()) {
		const session = await open(c.inputDocument);
		try {
			const before = await session.snapshot();
			expect(before, `${c.name}: public SDK ingress`).toEqual(c.inputDocument);
			const command = {
				kind: c.kind,
				payload: c.payload,
				commandId: `matrix-${i}`,
				expectedRevision: before.revision.counter,
			};
			const semantic = c.kind.startsWith("timeline.");
			const edit = semantic
				? parseTimelineEditCommand({ ...command, sceneId: "scene-main" })
				: undefined;
			if (semantic && !edit)
				throw new Error(`Invalid semantic fixture: ${c.name}`);
			const result = semantic
				? await session.executeEdit(edit!)
				: await session.apply({
						...command,
						kind: c.kind as ProjectCommandKind,
					});
			expect(result.status, c.name).toBe(c.status);
			const applied = await session.snapshot();
			expect(
				noRevision(applied),
				`${c.name}: fixed whole-document oracle`,
			).toEqual(noRevision(c.expectedDocument));
			const native = evidence?.find((x) => x.name === c.name);
			if (evidence && !native)
				throw new Error(`Missing native evidence ${c.name}`);
			if (native)
				expect(
					applied,
					`${c.name}: strict entire native/WASM document including revision/hash`,
				).toEqual(native.applied);
			if (c.status === "failed") {
				expect(applied, `${c.name}: complete atomic rejection`).toEqual(before);
				continue;
			}
			expect(applied.revision.counter).toBe(before.revision.counter + 1);
			// Only the existing semantic edit API owns history in this foundation.
			if (semantic) {
				expect((await session.undoEdit()).status).toBe("applied");
				const undone = await session.snapshot();
				expect(noRevision(undone)).toEqual(noRevision(before));
				expect(undone.revision.counter).toBe(before.revision.counter + 2);
				expect((await session.redoEdit()).status).toBe("applied");
				const redone = await session.snapshot();
				expect(noRevision(redone)).toEqual(noRevision(applied));
				expect(redone.revision.counter).toBe(before.revision.counter + 3);
				if (native) {
					if (!native.undone || !native.redone)
						throw new Error(`Missing native history evidence: ${c.name}`);
					expect(undone).toEqual(native.undone);
					expect(redone).toEqual(native.redone);
				}
			}
			const saved = JSON.parse(JSON.stringify(applied)) as ProjectDocument;
			const reopened = await open(saved);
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

test("closed revision ingress rejects unknown authority fields with a structured error", async () => {
	const document = structuredClone(matrix.seed) as unknown as ProjectDocument;
	(document.revision as unknown as Record<string, unknown>).unexpected = true;
	try {
		const session = await open(document);
		await session.dispose();
		throw new Error("closed revision accepted");
	} catch (error) {
		expect(error).toMatchObject({ code: "session-invalid" });
	}
});

test("closed revision ingress rejects every malformed revision with a structured error", async () => {
	for (const invalid of matrix.invalidRevisions) {
		const document = structuredClone(matrix.seed) as unknown as ProjectDocument;
		(document as unknown as Record<string, unknown>).revision =
			invalid.revision;
		let rejected: unknown;
		try {
			const session = await open(document);
			await session.dispose();
		} catch (error) {
			rejected = error;
		}
		expect(rejected, invalid.name).toMatchObject({ code: "session-invalid" });
	}
});

test("revision ingress accepts an empty string hash", async () => {
	const seed = structuredClone(matrix.seed) as ProjectDocument;
	const document: ProjectDocument = {
		...seed,
		revision: { ...seed.revision, hash: "" },
	};
	const session = await open(document);
	try {
		expect((await session.snapshot()).revision).toEqual(document.revision);
	} finally {
		await session.dispose();
	}
});

test("actual WASM semantic no-op and replay remain valid at the portable revision maximum", async () => {
	const first = matrix.cases[0];
	if (!first?.expectedDocument)
		throw new Error(
			"semantic maximum case must include a complete document oracle",
		);
	const document = structuredClone(first.expectedDocument) as ProjectDocument;
	const session = await open({
		...document,
		revision: { counter: Number.MAX_SAFE_INTEGER, hash: "0".repeat(64) },
	});
	try {
		const before = await session.snapshot();
		const events: unknown[] = [];
		const subscription = session.subscribe((event) => events.push(event));
		try {
			const command = parseTimelineEditCommand({
				kind: "timeline.edit-retime",
				commandId: "maximum-noop",
				expectedRevision: Number.MAX_SAFE_INTEGER,
				sceneId: "scene-main",
				payload: first.payload,
			});
			if (!command || command.kind !== "timeline.edit-retime")
				throw new Error("maximum semantic fixture must be a retime command");
			const unchanged = await session.executeEdit(command);
			expect(unchanged.status).toBe("unchanged");
			expect(await session.executeEdit(command)).toEqual(unchanged);
			const changed = parseTimelineEditCommand({
				kind: "timeline.edit-retime",
				commandId: "maximum-change",
				expectedRevision: Number.MAX_SAFE_INTEGER,
				sceneId: "scene-main",
				payload: { ...command.payload, rate: 3 },
			});
			if (!changed) throw new Error("changed semantic fixture must be valid");
			expect(await session.executeEdit(changed)).toMatchObject({
				status: "failed",
				error: {
					code: "project-command-rejected",
					detail: { reason: "revision-exhausted" },
				},
			});
			expect(await session.snapshot()).toEqual(before);
			expect(events).toEqual([]);
		} finally {
			subscription.unsubscribe();
		}
	} finally {
		await session.dispose();
	}
});
