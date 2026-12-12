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
} from "@rimecut/api/headless/host";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-parity-matrix.golden.json";
import matrix from "../../../../../../packages/api/__tests__/fixtures/timeline-animation-semantic-matrix.json";

type Check = {
	pointer: string;
	equals?: unknown;
	absent?: true;
	absoluteTolerance?: number;
};
type Case = {
	name: string;
	kind: string;
	payload: Record<string, unknown>;
	setup?: { kind: string; payload: Record<string, unknown> }[];
	checks: Check[];
};

async function openSession(): Promise<HeadlessSession> {
	const document: ProjectDocument = {
		...structuredClone(seed.seed),
		media: [],
	};
	const payload = document.scenes[0]!.payload as Record<string, unknown>;
	const tracks = payload.tracks as Record<string, unknown>;
	const main = tracks.main as Record<string, unknown>;
	const elements = main.elements as Record<string, unknown>[];
	const params = elements[0]!.params as Record<string, unknown>;
	params.gain = 0.2;
	return createInMemoryEngine({
		editExecutor: async (draft, edit) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(edit)),
			) as EditOutcome,
	}).openSession({ document });
}
function command(
	kind: string,
	payload: Record<string, unknown>,
	id: string,
	revision: number,
): TimelineEditCommand {
	const parsed = parseTimelineEditCommand({
		kind,
		commandId: id,
		expectedRevision: revision,
		sceneId: "scene-main",
		payload,
	});
	if (!parsed)
		throw new Error(`semantic matrix command failed to parse: ${kind}`);
	return parsed;
}

async function runSetup(
	session: HeadlessSession,
	setup: Case["setup"],
): Promise<void> {
	for (const [index, step] of (setup ?? []).entries()) {
		const revision = (await session.snapshot()).revision.counter;
		const result = await session.executeEdit(
			command(step.kind, step.payload, `setup-${index}`, revision),
		);
		expect(result.status).toBe("applied");
	}
}

function assertChecks(payload: unknown, checks: Check[]): void {
	for (const check of checks) {
		let value: unknown = payload;
		let present = true;
		for (const segment of check.pointer.slice(1).split("/")) {
			const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
			if (
				typeof value !== "object" ||
				value === null ||
				!Object.hasOwn(value, key)
			) {
				present = false;
				break;
			}
			value = (value as Record<string, unknown>)[key];
		}
		if (check.absent) expect(present, check.pointer).toBe(false);
		else {
			expect(present, check.pointer).toBe(true);
			if (check.absoluteTolerance !== undefined) {
				if (typeof value !== "number" || typeof check.equals !== "number")
					throw new Error(`Non-numeric floating reference at ${check.pointer}`);
				expect(
					Math.abs(value - check.equals),
					check.pointer,
				).toBeLessThanOrEqual(check.absoluteTolerance);
			} else expect(value, check.pointer).toEqual(check.equals);
		}
	}
}

test("real Rust WASM executes every animation and retime semantic action through Session history", async () => {
	const cases = matrix.cases as Case[];
	const nativeEvidencePath = process.env.RIMECUT_ANIMATION_NATIVE_MATRIX;
	const nativeEvidence:
		| { name: string; applied: ProjectDocument }[]
		| undefined = nativeEvidencePath
		? JSON.parse(await readFile(nativeEvidencePath, "utf8"))
		: undefined;
	expect(cases.length).toBeGreaterThanOrEqual(14);
	expect(new Set(cases.slice(0, 14).map(({ name }) => name)).size).toBe(14);
	expect(
		new Set(cases.map((entry) => `${entry.kind}:${entry.payload.action}`)).size,
	).toBe(14);
	expect(
		new Set([
			...seed.kinds.map((entry) => entry.kind),
			...cases.map((entry) => entry.kind),
		]).size,
	).toBe(27);
	for (const [index, entry] of cases.entries()) {
		const session = await openSession();
		try {
			await runSetup(session, entry.setup);
			const before = await session.snapshot();
			const result = await session.executeEdit(
				command(
					entry.kind,
					entry.payload,
					`semantic-${index}`,
					before.revision.counter,
				),
			);
			expect(result.status, `${entry.name} applies`).toBe("applied");
			const applied = await session.snapshot();
			if (nativeEvidence) {
				const native = nativeEvidence.find(({ name }) => name === entry.name);
				if (!native)
					throw new Error(`Missing native SDK evidence for ${entry.name}`);
				expect(
					applied,
					`${entry.name} exact native/WASM document and revision`,
				).toEqual(native.applied);
			}
			assertChecks(applied.scenes[0].payload, entry.checks);
			const undo = await session.undoEdit();
			expect(undo.status, `${entry.name} undo`).toBe("applied");
			const { revision: undoneRevision, ...undoneDocument } =
				await session.snapshot();
			const { revision: beforeRevision, ...originalDocument } = before;
			expect(undoneDocument, `${entry.name} full undo`).toEqual(
				originalDocument,
			);
			expect(undoneRevision.counter).toBe(beforeRevision.counter + 2);
			const redo = await session.redoEdit();
			expect(redo.status, `${entry.name} redo`).toBe("applied");
			const { revision: redoneRevision, ...redoneDocument } =
				await session.snapshot();
			const { revision: appliedRevision, ...appliedDocument } = applied;
			expect(redoneDocument, `${entry.name} full redo`).toEqual(
				appliedDocument,
			);
			expect(redoneRevision.counter).toBe(appliedRevision.counter + 2);
		} finally {
			await session.dispose();
		}
	}
});

test("real Rust WASM rejects a late missing semantic batch target atomically", async () => {
	const session = await openSession();
	try {
		const before = await session.snapshot();
		const raw = {
			kind: "timeline.batch",
			commandId: "semantic-late-missing",
			expectedRevision: before.revision.counter,
			sceneId: "scene-main",
			payload: {
				payloadVersion: 1,
				operations: [
					{
						kind: "timeline.edit-animation",
						payload: (matrix.cases as Case[])[0]!.payload,
					},
					{
						kind: "timeline.edit-retime",
						payload: {
							payloadVersion: 1,
							sourceTrackId: "main",
							elementId: "missing",
							action: "set-constant",
							rate: 2,
						},
					},
				],
			},
		};
		const parsed = parseTimelineEditCommand(raw);
		expect(parsed).not.toBeNull();
		if (!parsed) return;
		const result = await session.executeEdit(parsed);
		expect(result.status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
	} finally {
		await session.dispose();
	}
});
