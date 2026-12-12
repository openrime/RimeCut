import { describe, expect, test } from "bun:test";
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
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import type { MovementIntent } from "@/core/managers/movement-intent";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import type { TScene } from "@/lib/timeline";
import { mediaTime } from "@/lib/wasm";
import { useMovementStore } from "@/stores/movement-store";
import matrix from "../../../../../../packages/api/__tests__/fixtures/timeline-movement-semantic-matrix.json";

type Json = Record<string, unknown>;
type RawRange = Json & { id: string; startTime: number; duration: number };
type RawElement = Json & { id: string; movements?: RawRange[] };
type RawTrack = Json & { id: string; elements: RawElement[] };
type RawScene = Json & {
	id: string;
	tracks: { main: RawTrack; overlay: RawTrack[]; audio: RawTrack[] };
};
type MatrixCase = {
	name: string;
	kind: string;
	inputDocument: ProjectDocument;
	payload: Json;
	status: "applied" | "failed";
	expectedScene?: RawScene;
	expectedTimeline?: ProjectDocument["timeline"];
	mathReferences?: {
		pointer: string;
		expected: number;
		absoluteTolerance: number;
	}[];
};
const cases = matrix.cases as unknown as MatrixCase[];
const target = { trackId: "source-main", elementId: "source-video" };
const movementId = "movement-a";

function scene(document: ProjectDocument): RawScene {
	return document.scenes[0]!.payload as RawScene;
}
function element(
	document: ProjectDocument,
	trackId = target.trackId,
): RawElement {
	const value = scene(document);
	const track = [
		value.tracks.main,
		...value.tracks.overlay,
		...value.tracks.audio,
	].find((candidate) => candidate.id === trackId);
	const found = track?.elements.find(({ id }) => id === target.elementId);
	if (!found)
		throw new Error(`Missing qualified ${trackId}/${target.elementId}`);
	return found;
}
function withoutRevision(
	document: ProjectDocument,
): Omit<ProjectDocument, "revision"> {
	const { revision: _revision, ...rest } = document;
	return rest;
}
function command(
	kind: string,
	payload: Json,
	commandId: string,
	revision: number,
): TimelineEditCommand {
	const parsed = parseTimelineEditCommand({
		kind,
		payload,
		commandId,
		expectedRevision: revision,
		sceneId: "scene-main",
	});
	if (!parsed) throw new Error(`Movement command must parse: ${commandId}`);
	return parsed;
}
async function open(document: ProjectDocument): Promise<HeadlessSession> {
	return createInMemoryEngine({
		editExecutor: async (draft, edit) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(edit)),
			) as EditOutcome,
	}).openSession({ document: structuredClone(document) });
}
function pointer(value: unknown, path: string): unknown {
	return path
		.slice(1)
		.split("/")
		.reduce<unknown>((current, segment) => {
			const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
			if (
				typeof current !== "object" ||
				current === null ||
				!Object.hasOwn(current, key)
			)
				throw new Error(`Missing fixed math oracle at ${path}`);
			return (current as Json)[key];
		}, value);
}

test("actual Rust WASM matches every fixed full raw movement scene and native SDK document exactly", async () => {
	const evidencePath = process.env.RIMECUT_MOVEMENT_NATIVE_MATRIX;
	const evidence = evidencePath
		? (JSON.parse(await readFile(evidencePath, "utf8")) as {
				name: string;
				status: string;
				applied: ProjectDocument;
			}[])
		: undefined;
	expect(cases.length).toBeGreaterThanOrEqual(30);
	expect(new Set(cases.map(({ name }) => name)).size).toBe(cases.length);
	expect(new Set(cases.map(({ payload }) => payload.action)).size).toBe(6);
	if (evidence) {
		expect(evidence).toHaveLength(cases.length);
		expect(evidence.map(({ name }) => name).sort()).toEqual(
			cases.map(({ name }) => name).sort(),
		);
	}
	for (const [index, entry] of cases.entries()) {
		const session = await open(entry.inputDocument);
		try {
			const before = await session.snapshot();
			const edit = command(
				entry.kind,
				entry.payload,
				`movement-${index}`,
				before.revision.counter,
			);
			const result = await session.executeEdit(edit);
			expect(result.status, entry.name).toBe(entry.status);
			const applied = await session.snapshot();
			if (evidence) {
				const native = evidence.find(({ name }) => name === entry.name);
				if (!native) throw new Error(`Missing native evidence: ${entry.name}`);
				expect(native.status).toBe(entry.status);
				// No tolerance or removed fields: includes all raw metadata and revision hashes.
				expect(
					applied,
					`${entry.name}: EXACT native/WASM entire document`,
				).toEqual(native.applied);
			}
			if (entry.status === "failed") {
				expect(applied, `${entry.name}: complete atomic rejection`).toEqual(
					before,
				);
				continue;
			}
			if (!entry.expectedScene || !entry.expectedTimeline) {
				throw new Error(
					`Applied case lacks complete independent expectations: ${entry.name}`,
				);
			}
			expect(
				scene(applied),
				`${entry.name}: independent full scene oracle`,
			).toEqual(entry.expectedScene);
			expect(
				applied.timeline,
				`${entry.name}: production finalizer settings`,
			).toEqual(entry.expectedTimeline);
			expect(applied.revision.counter).toBe(before.revision.counter + 1);
			for (const reference of entry.mathReferences ?? []) {
				const actual = pointer(scene(applied), reference.pointer);
				if (typeof actual !== "number")
					throw new Error("FOV oracle must be numeric");
				expect(
					Math.abs(actual - reference.expected),
					reference.pointer,
				).toBeLessThanOrEqual(reference.absoluteTolerance);
			}
			await session.executeEdit(edit);
			expect(
				await session.snapshot(),
				`${entry.name}: stable command identity`,
			).toEqual(applied);
			expect((await session.undoEdit()).status).toBe("applied");
			const undone = await session.snapshot();
			expect(withoutRevision(undone), `${entry.name}: full undo`).toEqual(
				withoutRevision(before),
			);
			expect(undone.revision.counter).toBe(before.revision.counter + 2);
			expect((await session.redoEdit()).status).toBe("applied");
			const redone = await session.snapshot();
			expect(withoutRevision(redone), `${entry.name}: full redo`).toEqual(
				withoutRevision(applied),
			);
			expect(redone.revision.counter).toBe(before.revision.counter + 3);
		} finally {
			await session.dispose();
		}
	}
});

test("actual WASM rejects a late overlapping movement batch without partial range writes", async () => {
	const session = await open(matrix.seed as ProjectDocument);
	try {
		const before = await session.snapshot();
		const result = await session.executeEdit(
			command(
				"timeline.batch",
				{
					payloadVersion: 1,
					operations: [
						{
							kind: "timeline.edit-movement",
							payload: {
								payloadVersion: 1,
								sourceTrackId: target.trackId,
								elementId: target.elementId,
								action: "update-range",
								movementId,
								duration: 36000.25,
							},
						},
						{
							kind: "timeline.edit-movement",
							payload: {
								payloadVersion: 1,
								sourceTrackId: target.trackId,
								elementId: target.elementId,
								action: "apply-preset",
								movementId: "late-overlap",
								startTime: 24000,
								preset: {
									id: "late",
									label: "Overlap",
									duration: 12000,
									channels: {
										"panorama.pan": [
											{ time: 0, value: 0 },
											{ time: 1, value: 0 },
										],
									},
									params: {},
								},
							},
						},
					],
				},
				"movement-late-overlap",
				before.revision.counter,
			),
		);
		expect(result.status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
	} finally {
		await session.dispose();
	}
});

type MovementCommitGate = {
	started: Promise<void>;
	release: () => void;
	wait: () => Promise<void>;
};

function createMovementCommitGate(): MovementCommitGate {
	let enter!: () => void;
	let release!: () => void;
	const started = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		started,
		release,
		wait: async () => {
			enter();
			await released;
		},
	};
}
function projectScenes(document: ProjectDocument): TScene[] {
	return document.scenes.map((entry) => {
		const value = structuredClone(entry.payload) as unknown as TScene;
		return {
			...value,
			createdAt: new Date(value.createdAt),
			updatedAt: new Date(value.updatedAt),
		};
	});
}
async function managerFixture() {
	useMovementStore.getState().clearSelection();
	const document = structuredClone(matrix.seed) as ProjectDocument;
	const commands: TimelineEditCommand[] = [];
	let nextGate: MovementCommitGate | undefined;
	const session = await createInMemoryEngine({
		editExecutor: async (draft, edit) => {
			commands.push(structuredClone(edit));
			const pending = nextGate;
			nextGate = undefined;
			if (pending) await pending.wait();
			return JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(edit)),
			) as EditOutcome;
		},
	}).openSession({ document });
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		getHeadlessSession: () => session,
		project: {
			getActive: () => ({ metadata: { id: document.projectId } }),
			getActiveOrNull: () => ({ metadata: { id: document.projectId } }),
			setActiveProject: () => undefined,
		},
		save: { markDirty: () => undefined },
		media: { getAssets: () => [] },
		playback: { getCurrentTime: () => mediaTime({ ticks: 0 }) },
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: projectScenes(document),
		currentSceneId: "scene-main",
	});
	editor.scenes.attachHeadlessSession(createHeadlessProjectAdapter(session));
	return {
		editor,
		session,
		document,
		commands,
		pauseNext: () => {
			nextGate = createMovementCommitGate();
			return nextGate;
		},
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			useMovementStore.getState().clearSelection();
			await session.dispose();
		},
	};
}
function intent(
	action: Omit<
		Extract<MovementIntent, { action: "update-range" }>,
		"trackId" | "elementId"
	>,
): MovementIntent {
	return { ...target, ...action };
}
function assertRestored(actual: ProjectDocument, original: ProjectDocument) {
	expect(withoutRevision(actual)).toEqual(withoutRevision(original));
	expect(actual.revision.counter).toBeGreaterThan(original.revision.counter);
}

describe("actual TimelineManager movement API and Zustand range selection with native history", () => {
	test("qualified update and removal preserve other-track duplicate IDs; undo restores range selection and no-op preserves redo", async () => {
		const f = await managerFixture();
		try {
			useMovementStore.getState().selectMovement(target, movementId);
			const before = await f.session.snapshot();
			await f.editor.timeline.editMovementIntents({
				edits: [
					intent({ action: "update-range", movementId, duration: 60000.25 }),
				],
			});
			const updated = await f.session.snapshot();
			const expectedScene = structuredClone(scene(before));
			expectedScene.tracks.main.elements[0]!.movements![0]!.duration = 60000.25;
			expect(scene(updated)).toEqual(expectedScene);
			expect(element(updated, "same-id-track")).toEqual(
				element(before, "same-id-track"),
			);
			expect(useMovementStore.getState().selectedElementRef).toEqual(target);
			expect(f.editor.command.historyLength).toBe(1);
			await f.editor.timeline.editMovementIntents({
				edits: [{ ...target, action: "remove", movementId }],
			});
			const removed = await f.session.snapshot();
			expect(element(removed)).not.toHaveProperty("movements");
			expect(useMovementStore.getState().selectedMovementId).toBeNull();
			expect(element(removed, "same-id-track")).toEqual(
				element(before, "same-id-track"),
			);
			await f.editor.command.undo();
			assertRestored(await f.session.snapshot(), updated);
			expect(useMovementStore.getState().selectedMovementId).toBe(movementId);
			expect(useMovementStore.getState().selectedElementRef).toEqual(target);
			const beforeNoOp = await f.session.snapshot();
			await f.editor.timeline.editMovementIntents({
				edits: [
					intent({ action: "update-range", movementId, duration: 60000.25 }),
				],
			});
			expect(await f.session.snapshot()).toEqual(beforeNoOp);
			await f.editor.command.redo();
			assertRestored(await f.session.snapshot(), removed);
			expect(useMovementStore.getState().selectedMovementId).toBeNull();
			for (const edit of f.commands) {
				expect(edit.kind).toBe("timeline.batch");
				if (edit.kind !== "timeline.batch")
					throw new Error("movement manager must dispatch semantic batch");
				for (const operation of edit.payload.operations) {
					expect(operation.kind).toBe("timeline.edit-movement");
					expect(operation.payload).not.toHaveProperty("movements");
					expect(operation.payload).toMatchObject({
						sourceTrackId: target.trackId,
						elementId: target.elementId,
						movementId,
					});
				}
			}
		} finally {
			await f.dispose();
		}
	});

	test("removing another qualified duplicate does not prune selected source range", async () => {
		const f = await managerFixture();
		try {
			useMovementStore.getState().selectMovement(target, movementId);
			const before = await f.session.snapshot();
			await f.editor.timeline.editMovementIntents({
				edits: [
					{ ...target, trackId: "same-id-track", action: "remove", movementId },
				],
			});
			const after = await f.session.snapshot();
			expect(element(after)).toEqual(element(before));
			expect(element(after, "same-id-track")).not.toHaveProperty("movements");
			expect(useMovementStore.getState().selectedElementRef).toEqual(target);
			expect(useMovementStore.getState().selectedMovementId).toBe(movementId);
			await f.editor.command.undo();
			assertRestored(await f.session.snapshot(), before);
			expect(useMovementStore.getState().selectedMovementId).toBe(movementId);
		} finally {
			await f.dispose();
		}
	});

	for (const selectedTrack of [target.trackId, "same-id-track"]) {
		test(`track removal preserves or prunes the qualified movement selection on ${selectedTrack}`, async () => {
			const f = await managerFixture();
			try {
				const selected = {
					trackId: selectedTrack,
					elementId: target.elementId,
				};
				useMovementStore.getState().selectMovement(selected, movementId);
				const before = await f.session.snapshot();
				await f.editor.timeline.removeTrack({ trackId: "same-id-track" });
				const after = await f.session.snapshot();
				expect(
					scene(after).tracks.overlay.some(
						(track) => track.id === "same-id-track",
					),
				).toBe(false);
				expect(element(after)).toEqual(element(before));
				expect(useMovementStore.getState().selectedMovementId).toBe(
					selectedTrack === "same-id-track" ? null : movementId,
				);
				expect(useMovementStore.getState().selectedElementRef).toEqual(
					selectedTrack === "same-id-track" ? null : selected,
				);
				await f.editor.command.undo();
				assertRestored(await f.session.snapshot(), before);
				expect(useMovementStore.getState().selectedElementRef).toEqual(
					selected,
				);
				expect(useMovementStore.getState().selectedMovementId).toBe(movementId);
				await f.editor.command.redo();
				assertRestored(await f.session.snapshot(), after);
				expect(useMovementStore.getState().selectedMovementId).toBe(
					selectedTrack === "same-id-track" ? null : movementId,
				);
			} finally {
				await f.dispose();
			}
		});
	}

	test("unrecorded movement edits publish an explicit selection and prune a deleted range without adding history", async () => {
		const f = await managerFixture();
		try {
			const before = await f.session.snapshot();
			await f.editor.timeline.editMovementIntents({
				edits: [
					intent({ action: "update-range", movementId, duration: 60000.25 }),
				],
				pushHistory: false,
				selectMovement: { ...target, movementId },
			});
			expect(useMovementStore.getState().selectedElementRef).toEqual(target);
			expect(useMovementStore.getState().selectedMovementId).toBe(movementId);
			expect(f.editor.command.historyLength).toBe(0);
			await f.editor.timeline.editMovementIntents({
				edits: [{ ...target, action: "remove", movementId }],
				pushHistory: false,
			});
			const after = await f.session.snapshot();
			expect(after.revision.counter).toBe(before.revision.counter + 2);
			expect(element(after)).not.toHaveProperty("movements");
			expect(element(after, "same-id-track")).toEqual(
				element(before, "same-id-track"),
			);
			expect(useMovementStore.getState().selectedMovementId).toBeNull();
			expect(f.editor.command.historyLength).toBe(0);
		} finally {
			await f.dispose();
		}
	});

	for (const originChange of ["adapter", "scene"] as const) {
		test(`pending ${originChange} replacement blocks queued movement intents and stale selection publication`, async () => {
			const f = await managerFixture();
			const pendingGate = f.pauseNext();
			let pending: Promise<void> | undefined;
			let queued: Promise<void> | undefined;
			try {
				pending = f.editor.timeline.editMovementIntents({
					edits: [
						intent({ action: "update-range", movementId, duration: 60000.25 }),
					],
					selectMovement: { ...target, movementId },
				});
				await Promise.race([
					pendingGate.started,
					pending.then(() => {
						throw new Error("Movement commit completed before gate");
					}),
				]);
				queued = f.editor.timeline.editMovementIntents({
					edits: [
						intent({ action: "update-range", movementId, duration: 90000.5 }),
					],
				});
				if (originChange === "adapter") {
					f.editor.scenes.attachHeadlessSession(
						createHeadlessProjectAdapter(f.session),
					);
				} else {
					const replacement = projectScenes(f.document)[0]!;
					const otherScene = {
						...replacement,
						id: "different-origin",
						isMain: false,
					};
					// Keep the new host scene binding independent of the in-flight
					// old Session's authoritative document publication.
					f.editor.scenes.getActiveScene = () => otherScene;
					f.editor.scenes.getActiveSceneOrNull = () => otherScene;
				}
				const other = { trackId: "same-id-track", elementId: target.elementId };
				useMovementStore.getState().selectMovement(other, movementId);
				pendingGate.release();
				await pending;
				await queued;
				expect(f.commands).toHaveLength(1);
				expect(
					element(await f.session.snapshot()).movements![0]!.duration,
				).toBe(60000.25);
				expect(useMovementStore.getState().selectedElementRef).toEqual(other);
				expect(useMovementStore.getState().selectedMovementId).toBe(movementId);
				expect(f.editor.command.historyLength).toBe(0);
			} finally {
				pendingGate.release();
				await pending?.catch(() => undefined);
				await queued?.catch(() => undefined);
				await f.dispose();
			}
		});
	}
});
