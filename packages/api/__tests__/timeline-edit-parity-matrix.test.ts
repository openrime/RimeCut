/**
 * Shared timeline-edit parity matrix. Each fixture entry is executed by this
 * suite and `rust/crates/rimecut-headless/tests/edit_parity_matrix.rs`.
 */
import { describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	trimScenePayload,
	TIMELINE_COMMAND_KINDS,
	type HeadlessSession,
	type ProjectDocument,
	type TimelineEditResult,
} from "../src/headless/host";
import matrix from "./fixtures/timeline-edit-parity-matrix.golden.json";
import semanticMatrix from "./fixtures/timeline-animation-semantic-matrix.json";
import movementSemanticMatrix from "./fixtures/timeline-movement-semantic-matrix.json";
const NATIVE_SEMANTIC_KINDS: Readonly<Record<string, true>> = {
	...Object.fromEntries(
		[...semanticMatrix.cases, ...movementSemanticMatrix.cases].map(
			(entry) => [entry.kind, true] as const,
		),
	),
	"timeline.paste": true,
	"timeline.duplicate": true,
	"timeline.edit-element": true,
	"timeline.resize": true,
};
const LEAF_TIMELINE_COMMAND_KINDS = TIMELINE_COMMAND_KINDS.filter(
	(kind) => kind !== "timeline.batch" && NATIVE_SEMANTIC_KINDS[kind] !== true,
);

type Payload = Record<string, unknown>;
type JournalCommand = { kind: string; payload: Payload };
type Conflict = { path: string[]; value: unknown };
type BusinessCheck = { pointer: string } & (
	| { equals: unknown }
	| { absent: true }
);
type MatrixEntry = {
	kind: string;
	apply: Payload;
	setup?: JournalCommand[];
	notFoundPayload: Payload | null;
	rejectionSetup?: JournalCommand[];
	rejectionPayload?: Payload;
	conflict: Conflict;
	businessState: BusinessCheck[];
	expectedScenePayload?: Payload;
	setupState?: BusinessCheck[];
};

async function openSession(): Promise<HeadlessSession> {
	const engine = createInMemoryEngine({
		editExecutor: (document, command) =>
			Promise.resolve(trimScenePayload(document, command)),
	});
	return engine.openSession({
		document: structuredClone(matrix.seed) as ProjectDocument,
	});
}

function commandFor(
	kind: string,
	payload: Payload,
	id: string,
	revision: number,
) {
	const parsed = parseTimelineEditCommand({
		kind,
		commandId: id,
		expectedRevision: revision,
		sceneId: "scene-main",
		payload,
	});
	if (!parsed) throw new Error(`matrix command failed to parse: ${kind}`);
	return parsed;
}

async function runJournal(
	session: HeadlessSession,
	journal: JournalCommand[] | undefined,
	prefix: string,
) {
	for (const [index, step] of (journal ?? []).entries()) {
		const snapshot = await session.snapshot();
		const result = await session.executeEdit(
			commandFor(
				step.kind,
				step.payload,
				`${prefix}-${index}`,
				snapshot.revision.counter,
			),
		);
		expect(result.status).toBe("applied");
	}
}

function payloadWithConflict(payload: Payload, conflict: Conflict): Payload {
	const copy = structuredClone(payload);
	let target: Payload = copy;
	for (const segment of conflict.path.slice(0, -1)) {
		const child = target[segment];
		if (!child || typeof child !== "object" || Array.isArray(child))
			throw new Error(`invalid conflict path: ${conflict.path.join(".")}`);
		target = child as Payload;
	}
	const last = conflict.path.at(-1);
	if (last === undefined) throw new Error("conflict path must not be empty");
	target[last] = conflict.value;
	return copy;
}

async function assertBusinessState(
	session: HeadlessSession,
	checks: BusinessCheck[],
) {
	expect(checks.length).toBeGreaterThan(0);
	const payload = (await session.snapshot()).scenes[0].payload;
	for (const check of checks) {
		if (!check.pointer.startsWith("/"))
			throw new Error(`invalid JSON Pointer: ${check.pointer}`);
		let value: unknown = payload;
		let present = true;
		for (const encoded of check.pointer.slice(1).split("/")) {
			const segment = encoded.replace(/~1/g, "/").replace(/~0/g, "~");
			if (
				typeof value !== "object" ||
				value === null ||
				!Object.hasOwn(value, segment)
			) {
				present = false;
				break;
			}
			value = (value as Payload)[segment];
		}
		if ("absent" in check) {
			expect(present).toBe(false);
		} else {
			expect(present).toBe(true);
			expect(value).toEqual(check.equals);
		}
	}
}

async function assertRestoredDocument(
	session: HeadlessSession,
	expected: ProjectDocument,
	result: TimelineEditResult,
	expectedCounter: number,
) {
	expect(result.status).toBe("applied");
	if (result.status !== "applied") throw new Error("history/fork must apply");
	expect(result.nextRevision.counter).toBe(expectedCounter);
	const snapshot = await session.snapshot();
	expect(snapshot.revision).toEqual(result.nextRevision);
	// Only the monotonic revision changes; every other field must restore.
	expect({ ...snapshot, revision: expected.revision }).toEqual(expected);
}

describe("timeline edit parity matrix (TS engine)", () => {
	test("all 25 TS-reference leaves require applied paths; native semantic leaves have real WASM cases", () => {
		expect(matrix.kinds.map((entry) => entry.kind).sort()).toEqual(
			[...LEAF_TIMELINE_COMMAND_KINDS].sort(),
		);
		expect(new Set(matrix.kinds.map((entry) => entry.kind)).size).toBe(
			matrix.kinds.length,
		);
		for (const entry of matrix.kinds as MatrixEntry[]) {
			expect(entry.apply).not.toBeNull();
			expect(entry.businessState.length).toBeGreaterThan(0);
			if (
				[
					"timeline.remove-transition",
					"timeline.remove-effect",
					"timeline.remove-mask",
					"timeline.remove-animation",
				].includes(entry.kind)
			) {
				expect(entry.setup?.length).toBeGreaterThan(0);
			}
			if (entry.notFoundPayload === null) {
				expect(["timeline.add-track", "timeline.add-bookmark"]).toContain(
					entry.kind,
				);
				expect(entry.rejectionPayload).toBeDefined();
			}
		}
	});
	for (const entry of matrix.kinds as MatrixEntry[]) {
		const { kind } = entry;
		test(`${kind}: applied → undo → redo → fork clears redo`, async () => {
			const session = await openSession();
			await runJournal(session, entry.setup, "setup");
			if (entry.setupState)
				await assertBusinessState(session, entry.setupState);
			const baseline = await session.snapshot();
			const baseRevision = baseline.revision.counter;

			const applied = await session.executeEdit(
				commandFor(kind, entry.apply, "mx-1", baseRevision),
			);
			expect(applied.status).toBe("applied");
			if (applied.status !== "applied") return;
			expect(applied.nextRevision.counter).toBe(baseRevision + 1);
			const appliedSnapshot = await session.snapshot();
			expect(appliedSnapshot.revision).toEqual(applied.nextRevision);
			expect(appliedSnapshot.scenes[0].payload).not.toEqual(
				baseline.scenes[0].payload,
			);
			await assertBusinessState(session, entry.businessState);
			if (entry.expectedScenePayload)
				expect(appliedSnapshot.scenes[0].payload).toEqual(
					entry.expectedScenePayload,
				);

			const replay = await session.executeEdit(
				commandFor(kind, entry.apply, "mx-1", baseRevision),
			);
			expect(replay.status).toBe("applied");
			if (replay.status === "applied")
				expect(replay.nextRevision.counter).toBe(baseRevision + 1);
			expect(await session.snapshot()).toEqual(appliedSnapshot);

			const conflicting = await session.executeEdit(
				commandFor(
					kind,
					payloadWithConflict(entry.apply, entry.conflict),
					"mx-1",
					baseRevision,
				),
			);
			expect(conflicting.status).toBe("failed");
			if (conflicting.status === "failed")
				expect(conflicting.error.code).toBe("project-command-rejected");
			expect(await session.snapshot()).toEqual(appliedSnapshot);
			const undone = await session.undoEdit();
			await assertRestoredDocument(session, baseline, undone, baseRevision + 2);
			if (entry.setupState)
				await assertBusinessState(session, entry.setupState);

			const redone = await session.redoEdit();
			await assertRestoredDocument(
				session,
				appliedSnapshot,
				redone,
				baseRevision + 3,
			);

			const secondUndo = await session.undoEdit();
			await assertRestoredDocument(
				session,
				baseline,
				secondUndo,
				baseRevision + 4,
			);
			if (entry.setupState)
				await assertBusinessState(session, entry.setupState);
			const fork = await session.executeEdit(
				commandFor(kind, entry.apply, "mx-2", baseRevision + 4),
			);
			await assertRestoredDocument(
				session,
				appliedSnapshot,
				fork,
				baseRevision + 5,
			);
			const forkSnapshot = await session.snapshot();
			const empty = await session.redoEdit();
			expect(empty.status).toBe("failed");
			if (empty.status === "failed")
				expect(empty.error.code).toBe("project-command-rejected");
			expect(await session.snapshot()).toEqual(forkSnapshot);
			await session.dispose();
		});

		test(`${kind}: stale revision rejects without mutation`, async () => {
			const session = await openSession();
			const before = await session.snapshot();
			const stale = await session.executeEdit(
				commandFor(kind, entry.apply, "st-1", 99),
			);
			expect(stale.status).toBe("failed");
			if (stale.status === "failed")
				expect(stale.error.code).toBe("project-revision-stale");
			expect(await session.snapshot()).toEqual(before);
			expect((await session.undoEdit()).status).toBe("failed");
			await session.dispose();
		});

		const rejectionPayload = entry.notFoundPayload ?? entry.rejectionPayload;
		if (!rejectionPayload)
			throw new Error(`${kind} requires a real rejection scenario`);
		test(`${kind}: real rejection preserves the full snapshot`, async () => {
			const session = await openSession();
			await runJournal(session, entry.rejectionSetup, "rejection-setup");
			const before = await session.snapshot();
			const rejected = await session.executeEdit(
				commandFor(kind, rejectionPayload, "nf-1", before.revision.counter),
			);
			expect(rejected.status).toBe("failed");
			if (rejected.status === "failed")
				expect(rejected.error.code).toBe("project-command-rejected");
			expect(await session.snapshot()).toEqual(before);
			const undone = await session.undoEdit();
			if (entry.rejectionSetup?.length) {
				expect(undone.status).toBe("applied");
				expect((await session.snapshot()).scenes[0].payload).toEqual(
					matrix.seed.scenes[0].payload,
				);
			} else {
				expect(undone.status).toBe("failed");
			}
			await session.dispose();
		});
	}
});
