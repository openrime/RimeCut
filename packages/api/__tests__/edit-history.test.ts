/**
 * Session edit history: undo / redo / merge / group (Task 2.1).
 *
 * Semantics (plan §Task 2.1):
 *   - undo() restores the previous scene state by APPLYING the before
 *     payload — a new revision, not time travel (revision stays
 *     monotonic; redo-branch = any edit after undo clears the redo
 *     stack);
 *   - edits sharing a mergeKey (gesture coalescing) collapse into one
 *     undo entry; the FIRST before-state is what undo restores;
 *   - beginEditGroup(label) batches subsequent edits until endEditGroup
 *     so one undo reverts the whole group;
 *   - the undo stack is bounded (LRU eviction of the oldest).
 *
 * Rust twin: rust/crates/rimecut-headless/tests/edit_history.rs.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseTimelineEditCommand,
	trimScenePayload,
	type HeadlessEngine,
	type HeadlessSession,
	type ProjectDocument,
} from "../src/headless/host";

const HASH64 = "0".repeat(64);

function scenePayload(duration: number): Record<string, unknown> {
	return {
		id: "scene-main",
		name: "main",
		isMain: true,
		order: 0,
		tracks: {
			overlay: [],
			main: {
				type: "video",
				id: "main",
				name: "Main",
				hidden: false,
				elements: [
					{
						type: "video",
						id: "el-1",
						name: "clip",
						startTime: 0,
						duration,
						trimStart: 0,
						trimEnd: 0,
						params: {},
						mediaId: "m1",
						sourceDuration: 2_400_000,
					},
				],
			},
			audio: [],
		},
		bookmarks: [],
		createdAt: "2026-10-13T00:00:00Z",
		updatedAt: "2026-10-13T00:00:00Z",
	};
}

function seedDocument(): ProjectDocument {
	return {
		projectId: "prj-history",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH64 },
		metadata: {
			title: "history",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.5.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 4_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		scenes: [
			{
				sceneId: "scene-main",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: HASH64,
				payload: scenePayload(240_000),
			},
		],
	};
}

let session: HeadlessSession;

beforeEach(async () => {
	const engine: HeadlessEngine = createInMemoryEngine({
		hashFactory: async (input) =>
			`sha:${input.length.toString(16).padStart(60, "0")}`,
		editExecutor: (document, command) =>
			Promise.resolve(trimScenePayload(document, command)),
	});
	session = await engine.openSession({ document: seedDocument() });
});

async function trim(
	id: string,
	revision: number,
	duration: number,
	mergeKey?: string,
) {
	const raw = {
		kind: "timeline.trim",
		commandId: id,
		expectedRevision: revision,
		sceneId: "scene-main",
		payload: { payloadVersion: 1, elementId: "el-1", duration },
		...(mergeKey ? { mergeKey } : {}),
	};
	const parsed = parseTimelineEditCommand(raw);
	if (!parsed) throw new Error("trim must parse");
	return session.executeEdit({
		...parsed,
		mergeKey,
	} as Parameters<HeadlessSession["executeEdit"]>[0]);
}

async function currentDuration(): Promise<number> {
	const snapshot = await session.snapshot();
	const element = (
		snapshot.scenes[0].payload as {
			tracks: { main: { elements: Array<{ duration: number }> } };
		}
	).tracks.main.elements[0];
	return element.duration;
}

describe("Session edit history (Task 2.1)", () => {
	test("undo restores the previous scene and bumps revision", async () => {
		const applied = await trim("h-1", 0, 180_000);
		if (applied.status !== "applied") throw new Error("trim must apply");
		expect(await currentDuration()).toBe(180_000);

		const undone = await session.undoEdit();
		expect(undone.status).toBe("applied");
		if (undone.status !== "applied") return;
		// Undo produces a NEW revision (monotonic), not time travel.
		expect(undone.nextRevision.counter).toBe(2);
		expect(await currentDuration()).toBe(240_000);
	});

	test("redo after undo restores the edit; new edit clears the redo branch", async () => {
		await trim("h-1", 0, 180_000);
		await session.undoEdit();

		const redone = await session.redoEdit();
		expect(redone.status).toBe("applied");
		if (redone.status !== "applied") return;
		expect(redone.nextRevision.counter).toBe(3);
		expect(await currentDuration()).toBe(180_000);

		// Fork: undo again, then a NEW edit — redo must be unavailable.
		await session.undoEdit();
		const snapshot = await session.snapshot();
		const fork = await trim("h-2", snapshot.revision.counter, 120_000);
		if (fork.status !== "applied") throw new Error("fork trim must apply");
		const empty = await session.redoEdit();
		expect(empty.status).toBe("failed");
		if (empty.status !== "failed") return;
		expect(empty.error.code).toBe("project-command-rejected");
	});

	test("mergeKey collapses a gesture into one undo step restoring the FIRST before-state", async () => {
		// Drag gesture: five coalesced trims under one mergeKey.
		await trim("g-1", 0, 200_000, "gesture-1");
		await trim("g-2", 1, 190_000, "gesture-1");
		await trim("g-3", 2, 180_000, "gesture-1");
		expect(await currentDuration()).toBe(180_000);

		const undone = await session.undoEdit();
		if (undone.status !== "applied") throw new Error("gesture undo must apply");
		// One undo reverts the whole gesture: back to the pre-gesture
		// 240_000, not the intermediate 190_000/200_000.
		expect(await currentDuration()).toBe(240_000);
	});

	test("beginEditGroup reverts as one unit", async () => {
		await session.beginEditGroup("batch");
		await trim("b-1", 0, 200_000);
		await trim("b-2", 1, 180_000);
		await session.endEditGroup();
		expect(await currentDuration()).toBe(180_000);

		const undone = await session.undoEdit();
		if (undone.status !== "applied") throw new Error("group undo must apply");
		expect(await currentDuration()).toBe(240_000);
	});

	test("undo with an empty stack fails structurally", async () => {
		const result = await session.undoEdit();
		expect(result.status).toBe("failed");
	});
	test("wrapped portable scene undo restores one payload layer and emits its change", async () => {
		const document = seedDocument();
		const original = document.scenes[0];
		const wrapped = {
			sceneId: original.sceneId,
			ownerFeatureId: original.ownerFeatureId,
			scenePayload: original.payload,
			extension: { retained: true },
		};
		session = await createInMemoryEngine({
			editExecutor: async (draft, command) => trimScenePayload(draft, command),
		}).openSession({
			document: { ...document, scenes: [{ ...original, payload: wrapped }] },
		});
		const applied = await trim("wrapped-edit", 0, 180_000);
		expect(applied.status).toBe("applied");
		const undone = await session.undoEdit();
		expect(undone.status).toBe("applied");
		if (undone.status !== "applied") throw new Error("undo must apply");
		expect(undone.document.scenes[0].payload).toEqual(wrapped);
		expect(undone.patch.ops).toEqual([
			{ op: "replace", path: "/scenes/0/payload", value: wrapped },
		]);
		const redone = await session.redoEdit();
		if (redone.status !== "applied") throw new Error("redo must apply");
		expect(redone.document.scenes[0].payload).toEqual(
			applied.status === "applied" ? applied.document.scenes[0].payload : null,
		);
	});

	test("an empty edit group preserves the redo branch and creates no undo entry", async () => {
		await trim("before-empty-group", 0, 180_000);
		await session.undoEdit();
		await session.beginEditGroup("empty");
		await session.endEditGroup();
		expect((await session.redoEdit()).status).toBe("applied");
		expect(await currentDuration()).toBe(180_000);
		await session.undoEdit();
		expect((await session.undoEdit()).status).toBe("failed");
	});

	test("group boundaries stay ordered around queued asynchronous edits", async () => {
		const begin = session.beginEditGroup("queued");
		const first = trim("queued-1", 0, 200_000);
		const second = trim("queued-2", 1, 180_000);
		const end = session.endEditGroup();
		await Promise.all([begin, first, second, end]);
		expect((await session.undoEdit()).status).toBe("applied");
		expect(await currentDuration()).toBe(240_000);
	});

	test("nested groups reject without losing the outer group", async () => {
		await session.beginEditGroup("outer");
		await expect(session.beginEditGroup("inner")).rejects.toMatchObject({
			code: "project-command-rejected",
		});
		await trim("outer-1", 0, 200_000);
		await trim("outer-2", 1, 180_000);
		await session.endEditGroup();
		await session.undoEdit();
		expect(await currentDuration()).toBe(240_000);
	});

	test("a group does not merge with an earlier gesture carrying the same mergeKey", async () => {
		await trim("prior-gesture", 0, 200_000, "shared-key");
		await session.beginEditGroup("separate-group");
		await trim("group-gesture-1", 1, 190_000, "shared-key");
		await trim("group-gesture-2", 2, 180_000, "shared-key");
		await session.endEditGroup();
		await session.undoEdit();
		expect(await currentDuration()).toBe(200_000);
		await session.undoEdit();
		expect(await currentDuration()).toBe(240_000);
	});

	test("same commandId cannot replay an edit against a different scene", async () => {
		const document = seedDocument();
		const other = {
			...document.scenes[0],
			sceneId: "other-scene",
			payload: { ...scenePayload(240_000), id: "other-scene" },
		};
		session = await createInMemoryEngine({
			editExecutor: async (draft, command) => trimScenePayload(draft, command),
		}).openSession({
			document: { ...document, scenes: [...document.scenes, other] },
		});
		const first = await trim("same-id", 0, 180_000);
		if (first.status !== "applied") throw new Error("first edit must apply");
		const before = await session.snapshot();
		const reused = await session.executeEdit({
			kind: "timeline.trim",
			commandId: "same-id",
			expectedRevision: 1,
			sceneId: "other-scene",
			payload: { payloadVersion: 1, elementId: "el-1", duration: 180_000 },
		});
		expect(reused.status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
	});

	test("an edit in another scene is rejected before an open group can mix histories", async () => {
		const document = seedDocument();
		const other = {
			...document.scenes[0],
			sceneId: "other-scene",
			payload: { ...scenePayload(240_000), id: "other-scene" },
		};
		session = await createInMemoryEngine({
			editExecutor: async (draft, command) => trimScenePayload(draft, command),
		}).openSession({
			document: { ...document, scenes: [...document.scenes, other] },
		});
		await session.beginEditGroup("one-scene");
		await trim("anchor", 0, 180_000);
		const before = await session.snapshot();
		const rejected = await session.executeEdit({
			kind: "timeline.trim",
			commandId: "other",
			expectedRevision: 1,
			sceneId: "other-scene",
			payload: { payloadVersion: 1, elementId: "el-1", duration: 120_000 },
		});
		expect(rejected.status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
		await session.endEditGroup();
		await session.undoEdit();
		expect((await session.snapshot()).scenes).toEqual([
			...document.scenes,
			other,
		]);
	});

	test("failed undo leaves the entry available for a retry", async () => {
		let failNextHash = false;
		session = await createInMemoryEngine({
			hashFactory: async () => {
				if (failNextHash) {
					failNextHash = false;
					throw new Error("temporary hash failure");
				}
				return HASH64;
			},
			editExecutor: async (draft, command) => trimScenePayload(draft, command),
		}).openSession({ document: seedDocument() });
		await trim("retry-undo", 0, 180_000);
		const before = await session.snapshot();
		failNextHash = true;
		await expect(session.undoEdit()).rejects.toThrow("temporary hash failure");
		expect(await session.snapshot()).toEqual(before);
		expect((await session.undoEdit()).status).toBe("applied");
		expect(await currentDuration()).toBe(240_000);
	});
	test("removing an edited scene does not block earlier history in surviving scenes", async () => {
		const document = seedDocument();
		const other = {
			...document.scenes[0],
			sceneId: "other-scene",
			payload: { ...scenePayload(240_000), id: "other-scene" },
		};
		session = await createInMemoryEngine({
			editExecutor: async (draft, command) => trimScenePayload(draft, command),
		}).openSession({
			document: { ...document, scenes: [...document.scenes, other] },
		});
		await trim("scene-a", 0, 180_000);
		await session.executeEdit({
			kind: "timeline.trim",
			commandId: "scene-b",
			expectedRevision: 1,
			sceneId: "other-scene",
			payload: { payloadVersion: 1, elementId: "el-1", duration: 120_000 },
		});
		const removed = await session.apply({
			kind: "project.remove-scene",
			commandId: "remove-b",
			expectedRevision: 2,
			payload: { sceneId: "other-scene" },
		});
		expect(removed.status).toBe("applied");
		expect((await session.undoEdit()).status).toBe("applied");
		expect(await currentDuration()).toBe(240_000);
		expect((await session.redoEdit()).status).toBe("applied");
		expect(await currentDuration()).toBe(180_000);
	});

	test("dispose drains accepted edits before releasing the Session", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		session = await createInMemoryEngine({
			editExecutor: async (draft, command) => {
				entered.resolve();
				await release.promise;
				return trimScenePayload(draft, command);
			},
		}).openSession({ document: seedDocument() });
		session.subscribe((event) => {
			if (event.type === "project-patched") events.push("commit");
		});
		const editing = trim("drained-edit", 0, 180_000);
		await entered.promise;
		const disposing = session.dispose().then(() => events.push("disposed"));
		await Promise.resolve();
		expect(events).toEqual([]);
		release.resolve();
		expect((await editing).status).toBe("applied");
		await disposing;
		expect(events).toEqual(["commit", "disposed"]);
		await expect(trim("too-late", 1, 120_000)).rejects.toMatchObject({
			code: "session-disposed",
		});
	});
});

describe("atomic timeline project settings", () => {
	const render = {
		width: 1280,
		height: 720,
		background: { type: "color", color: "#123456" },
		originalCanvasSize: { width: 1280, height: 720 },
	};
	async function openSettingsSession(
		settingsFor: (id: string) => unknown,
		document = seedDocument(),
	) {
		session = await createInMemoryEngine({
			editExecutor: async (document, command) => {
				const outcome = trimScenePayload(document, command);
				const projectSettings = settingsFor(command.commandId);
				return outcome.status === "applied" && projectSettings !== undefined
					? ({ ...outcome, projectSettings } as typeof outcome)
					: outcome;
			},
		}).openSession({ document });
	}

	test("settings commit once with the scene and undo removes an originally absent render object", async () => {
		await openSettingsSession(() => ({
			renderSettings: render,
			frameRateNumerator: 24000,
			frameRateDenominator: 1001,
		}));
		const events: unknown[] = [];
		session.subscribe((event) => {
			if (event.type === "project-patched") events.push(event);
		});
		const applied = await trim("settings", 0, 180_000);
		if (applied.status !== "applied") throw new Error("must apply");
		expect(applied.nextRevision.counter).toBe(1);
		expect(applied.document).toEqual(await session.snapshot());
		expect(applied.document.renderSettings).toEqual(render);
		expect(applied.patch.ops.map((op) => op.path)).toEqual([
			"/scenes/0/payload",
			"/timeline/frameRateNumerator",
			"/timeline/frameRateDenominator",
			"/renderSettings",
		]);
		expect(events).toHaveLength(1);
		const undone = await session.undoEdit();
		if (undone.status !== "applied") throw new Error("must undo");
		expect(undone.document.renderSettings).toBeUndefined();
		expect(undone.patch.ops).toContainEqual({
			op: "remove",
			path: "/renderSettings",
		});
		expect(undone.document.timeline.frameRateNumerator).toBe(30);
		expect(await currentDuration()).toBe(240_000);
		const redone = await session.redoEdit();
		if (redone.status !== "applied") throw new Error("must redo");
		expect(redone.document.renderSettings).toEqual(render);
		expect(redone.document.revision.counter).toBe(3);
	});

	for (const mode of ["group", "merge"] as const) {
		test(`${mode} retains settings introduced after the first edit without restoring unrelated timeline fields`, async () => {
			await openSettingsSession((id) =>
				id === "second"
					? { renderSettings: render, frameRateNumerator: 24 }
					: id === "third"
						? { frameRateNumerator: 25 }
						: undefined,
			);
			if (mode === "group") await session.beginEditGroup("late-settings");
			const key = mode === "merge" ? "gesture" : undefined;
			await trim("first", 0, 200_000, key);
			await trim("second", 1, 190_000, key);
			await trim("third", 2, 180_000, key);
			if (mode === "group") await session.endEditGroup();
			const snapshot = await session.snapshot();
			const scene = snapshot.scenes[0];
			const updated = await session.apply({
				kind: "project.commit-timeline",
				commandId: "duration-only",
				expectedRevision: 3,
				payload: {
					scenes: [
						{
							sceneId: scene.sceneId,
							ownerFeatureId: scene.ownerFeatureId,
							payloadSchemaVersion: scene.payloadSchemaVersion,
							payloadHash: scene.payloadHash,
							scenePayload: scene.payload,
						},
					],
					durationMicroseconds: 9_000_000,
				},
			});
			expect(updated.status).toBe("applied");
			const undone = await session.undoEdit();
			if (undone.status !== "applied") throw new Error("must undo");
			expect(undone.document.renderSettings).toBeUndefined();
			expect(undone.document.timeline).toEqual({
				...seedDocument().timeline,
				durationMicroseconds: 9_000_000,
			});
			const redone = await session.redoEdit();
			if (redone.status !== "applied") throw new Error("must redo");
			expect(redone.document.timeline.frameRateNumerator).toBe(25);
			expect(redone.document.renderSettings).toEqual(render);
		});
	}

	test("invalid settings leave scene, revision, redo, and command replay untouched", async () => {
		let invalid = false;
		await openSettingsSession(() =>
			invalid
				? { renderSettings: { ...render, width: 0 } }
				: { frameRateNumerator: 24 },
		);
		await trim("valid", 0, 180_000);
		await session.undoEdit();
		const before = await session.snapshot();
		invalid = true;
		expect((await trim("retry", 2, 120_000)).status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
		expect((await session.redoEdit()).status).toBe("applied");
		invalid = false;
		expect((await trim("retry", 3, 120_000)).status).toBe("applied");
	});

	test("all malformed settings shapes reject before scene, history, or events change", async () => {
		for (const settings of [
			null,
			[],
			{ unknown: true },
			{ frameRateNumerator: 0 },
			{ frameRateDenominator: 1.5 },
			{ frameRateNumerator: 4294967296 },
			{ renderSettings: null },
			{ renderSettings: { width: 1280, height: 720 } },
			{ renderSettings: { ...render, background: [] } },
			{
				renderSettings: {
					...render,
					originalCanvasSize: { width: 0, height: 720 },
				},
			},
		]) {
			await openSettingsSession(() => settings);
			let commits = 0;
			session.subscribe((event) => {
				if (event.type === "project-patched") commits++;
			});
			const before = await session.snapshot();
			expect((await trim("bad-shape", 0, 120_000)).status).toBe("failed");
			expect(await session.snapshot()).toEqual(before);
			expect(commits).toBe(0);
			expect((await session.undoEdit()).status).toBe("failed");
		}
	});

	test("unchanged delta emits only the scene patch and does not own settings history", async () => {
		await openSettingsSession(() => ({ frameRateNumerator: 30 }));
		const applied = await trim("same-settings", 0, 180_000);
		if (applied.status !== "applied") throw new Error("must apply");
		expect(applied.patch.ops).toHaveLength(1);
		await session.apply({
			kind: "project.update-settings",
			commandId: "later-fps",
			expectedRevision: 1,
			payload: { frameRateNumerator: 25 },
		});
		const undone = await session.undoEdit();
		if (undone.status !== "applied") throw new Error("must undo");
		expect(undone.document.timeline.frameRateNumerator).toBe(25);
		expect(undone.patch.ops).toHaveLength(1);
	});

	test("history restores only changed canvas fields and preserves a later background", async () => {
		const document = {
			...seedDocument(),
			renderSettings: {
				width: 1920,
				height: 1080,
				background: { type: "color", color: "#123456" },
			},
		};
		await openSettingsSession(() => ({ renderSettings: render }), document);
		await trim("canvas", 0, 180_000);
		await session.apply({
			kind: "project.update-settings",
			commandId: "background",
			expectedRevision: 1,
			payload: { background: { type: "color", color: "#abcdef" } },
		});
		expect(
			(await session.snapshot()).renderSettings?.originalCanvasSize,
		).toEqual(render.originalCanvasSize);
		const undone = await session.undoEdit();
		if (undone.status !== "applied") throw new Error("must undo");
		expect(undone.document.renderSettings).toEqual({
			width: 1920,
			height: 1080,
			background: { type: "color", color: "#abcdef" },
		});
		const redone = await session.redoEdit();
		if (redone.status !== "applied") throw new Error("must redo");
		expect(redone.document.renderSettings).toEqual({
			...render,
			background: { type: "color", color: "#abcdef" },
		});
	});

	test("external scene changes block undo without consuming its entry", async () => {
		await openSettingsSession(() => undefined);
		await trim("trim", 0, 180_000);
		const saved = (await session.snapshot()).scenes[0];
		const payload = structuredClone(saved.payload) as Record<string, unknown>;
		payload.external = "preserve";
		await session.apply({
			kind: "project.upsert-scene",
			commandId: "external",
			expectedRevision: 1,
			payload: {
				sceneId: saved.sceneId,
				ownerFeatureId: saved.ownerFeatureId,
				payloadSchemaVersion: saved.payloadSchemaVersion,
				payloadHash: saved.payloadHash,
				scenePayload: payload,
			},
		});
		const before = await session.snapshot();
		expect((await session.undoEdit()).status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
		await session.apply({
			kind: "project.upsert-scene",
			commandId: "restore",
			expectedRevision: 2,
			payload: {
				sceneId: saved.sceneId,
				ownerFeatureId: saved.ownerFeatureId,
				payloadSchemaVersion: saved.payloadSchemaVersion,
				payloadHash: saved.payloadHash,
				scenePayload: saved.payload,
			},
		});
		expect((await session.undoEdit()).status).toBe("applied");
	});

	test("general settings reject invalid u32 components atomically", async () => {
		await openSettingsSession(() => undefined);
		const before = await session.snapshot();
		for (const key of [
			"width",
			"height",
			"frameRateNumerator",
			"frameRateDenominator",
		]) {
			for (const value of [0, -1, 1.5, 4294967296]) {
				expect(
					(
						await session.apply({
							kind: "project.update-settings",
							commandId: `bad-${key}-${value}`,
							expectedRevision: 0,
							payload: { [key]: value },
						})
					).status,
				).toBe("failed");
				expect(await session.snapshot()).toEqual(before);
			}
		}
	});
});

describe("atomic related scene outcomes", () => {
	function relatedDocument(): ProjectDocument {
		const document = seedDocument();
		return {
			...document,
			scenes: [
				...document.scenes,
				{
					...document.scenes[0],
					sceneId: "dependent",
					payload: {
						scenePayload: { id: "dependent", value: 0 },
						extension: { retained: true },
					},
				},
				{
					...document.scenes[0],
					sceneId: "bare-dependent",
					payload: { id: "bare-dependent", value: 0 },
				},
			],
		};
	}

	async function openRelatedSession(relatedFor: (id: string) => unknown) {
		session = await createInMemoryEngine({
			editExecutor: async (document, command) => {
				const outcome = trimScenePayload(document, command);
				const relatedScenes = relatedFor(command.commandId);
				return outcome.status === "applied" && relatedScenes !== undefined
					? ({ ...outcome, relatedScenes } as typeof outcome)
					: outcome;
			},
		}).openSession({ document: relatedDocument() });
	}

	function related(value: number, sceneId = "dependent") {
		return { sceneId, scenePayload: { id: sceneId, value } };
	}

	async function replaceStoredScene(
		sceneId: string,
		payload: Record<string, unknown>,
	) {
		const document = await session.snapshot();
		const scene = document.scenes.find(
			(candidate) => candidate.sceneId === sceneId,
		);
		if (!scene) throw new Error("scene must exist");
		const result = await session.apply({
			kind: "project.upsert-scene",
			commandId: `replace-${document.revision.counter}`,
			expectedRevision: document.revision.counter,
			payload: { ...scene, scenePayload: payload },
		});
		expect(result.status).toBe("applied");
	}

	test("one patch, revision, event and snapshot include bare and wrapped related scenes", async () => {
		await openRelatedSession(() => [related(1), related(2, "bare-dependent")]);
		const before = await session.snapshot();
		const events: unknown[] = [];
		session.subscribe((event) => {
			if (event.type === "project-patched") events.push(event);
		});
		const applied = await trim("related", 0, 180_000);
		if (applied.status !== "applied") throw new Error("must apply");
		expect(applied.nextRevision.counter).toBe(1);
		expect(applied.document).toEqual(await session.snapshot());
		expect(applied.document.scenes[1].payload).toEqual({
			scenePayload: { id: "dependent", value: 1 },
			extension: { retained: true },
		});
		expect(applied.document.scenes[2].payload).toEqual({
			id: "bare-dependent",
			value: 2,
		});
		expect(applied.patch.ops.map((op) => op.path)).toEqual([
			"/scenes/0/payload",
			"/scenes/1/payload",
			"/scenes/2/payload",
		]);
		expect(events).toEqual([
			{
				type: "project-patched",
				revision: applied.nextRevision,
				patch: applied.patch,
			},
		]);
		const undone = await session.undoEdit();
		if (undone.status !== "applied") throw new Error("must undo");
		expect(undone.document.scenes).toEqual(before.scenes);
		expect(undone.patch.ops).toHaveLength(3);
		const redone = await session.redoEdit();
		if (redone.status !== "applied") throw new Error("must redo");
		expect(redone.document.scenes).toEqual(applied.document.scenes);
		expect(events).toHaveLength(3);
	});

	for (const mode of ["group", "merge"] as const) {
		test(`${mode} retains earliest before and latest after for every related scene`, async () => {
			await openRelatedSession((id) =>
				id === "first"
					? undefined
					: id === "second"
						? [related(1)]
						: [related(2), related(3, "bare-dependent")],
			);
			const before = await session.snapshot();
			if (mode === "group") await session.beginEditGroup("related");
			const key = mode === "merge" ? "related-gesture" : undefined;
			await trim("first", 0, 200_000, key);
			await trim("second", 1, 190_000, key);
			await trim("third", 2, 180_000, key);
			if (mode === "group") await session.endEditGroup();
			const after = await session.snapshot();
			expect((await session.undoEdit()).status).toBe("applied");
			expect((await session.snapshot()).scenes).toEqual(before.scenes);
			expect((await session.redoEdit()).status).toBe("applied");
			expect((await session.snapshot()).scenes).toEqual(after.scenes);
		});
	}

	for (const direction of ["undo", "redo"] as const) {
		test(`${direction} rejects a changed dependent atomically without consuming history`, async () => {
			await openRelatedSession(() => [
				related(1),
				related(2, "bare-dependent"),
			]);
			await trim("edit", 0, 180_000);
			if (direction === "redo") await session.undoEdit();
			const saved = (await session.snapshot()).scenes[2].payload as Record<
				string,
				unknown
			>;
			await replaceStoredScene("bare-dependent", { ...saved, external: true });
			const before = await session.snapshot();
			let commits = 0;
			session.subscribe((event) => {
				if (event.type === "project-patched") commits++;
			});
			const replay = () =>
				direction === "undo" ? session.undoEdit() : session.redoEdit();
			expect((await replay()).status).toBe("failed");
			expect(await session.snapshot()).toEqual(before);
			expect(commits).toBe(0);
			await replaceStoredScene("bare-dependent", saved);
			expect((await replay()).status).toBe("applied");
		});
	}

	test("deleting a dependent invalidates its history but leaves earlier entries reachable", async () => {
		await openRelatedSession((id) =>
			id === "dependent-edit" ? [related(1)] : undefined,
		);
		await trim("earlier", 0, 200_000);
		await trim("dependent-edit", 1, 180_000);
		await session.apply({
			kind: "project.remove-scene",
			commandId: "delete-related",
			expectedRevision: 2,
			payload: { sceneId: "dependent" },
		});
		// The invalidated entry is gone; the remaining entry's primary snapshot
		// still needs its expected state restored before it can replay.
		await replaceStoredScene("scene-main", scenePayload(200_000));
		expect((await session.undoEdit()).status).toBe("applied");
		expect(await currentDuration()).toBe(240_000);
		expect((await session.undoEdit()).status).toBe("failed");
	});

	test("every malformed related list rejects all changes and preserves redo and replay eligibility", async () => {
		let outcome: unknown = [related(1)];
		await openRelatedSession(() => outcome);
		await trim("valid", 0, 180_000);
		await session.undoEdit();
		const before = await session.snapshot();
		let commits = 0;
		session.subscribe((event) => {
			if (event.type === "project-patched") commits++;
		});
		for (const invalid of [
			null,
			{},
			[null],
			[related(1), related(2)],
			[related(1, "scene-main")],
			[related(1), related(2, "missing")],
			[{ sceneId: 42, scenePayload: {} }],
			[{ sceneId: "dependent", scenePayload: { id: "other" } }],
			...[
				null,
				[],
				"bad",
				{ value: undefined },
				{ value: NaN },
				new Date(),
			].map((scenePayload) => [{ sceneId: "dependent", scenePayload }]),
		]) {
			outcome = invalid;
			expect((await trim("retry-related", 2, 120_000)).status).toBe("failed");
			expect(await session.snapshot()).toEqual(before);
		}
		expect(commits).toBe(0);
		expect((await session.redoEdit()).status).toBe("applied");
		outcome = [related(2)];
		expect((await trim("retry-related", 3, 120_000)).status).toBe("applied");
	});

	test("deleting a related scene clears an open group before the next edit", async () => {
		await openRelatedSession((id) =>
			id === "group-related" ? [related(1)] : undefined,
		);
		await session.beginEditGroup("related-group");
		await trim("group-related", 0, 200_000);
		await session.apply({
			kind: "project.remove-scene",
			commandId: "delete-group-related",
			expectedRevision: 1,
			payload: { sceneId: "dependent" },
		});
		await trim("after-delete", 2, 180_000);
		await session.endEditGroup();
		expect((await session.undoEdit()).status).toBe("applied");
		expect(await currentDuration()).toBe(200_000);
		expect((await session.undoEdit()).status).toBe("failed");
	});
});

describe("unrecorded session edits", () => {
	async function unrecorded(id: string, revision: number, duration: number) {
		return session.executeEdit({
			kind: "timeline.trim",
			commandId: id,
			expectedRevision: revision,
			sceneId: "scene-main",
			recordHistory: false,
			mergeKey: "gesture",
			payload: { payloadVersion: 1, elementId: "el-1", duration },
		});
	}

	test("unrecorded fork clears redo without adding or merging an undo entry", async () => {
		await trim("recorded", 0, 180_000, "gesture");
		await session.undoEdit();
		const result = await unrecorded("fork", 2, 120_000);
		expect(result.status).toBe("applied");
		expect(await currentDuration()).toBe(120_000);
		expect((await session.redoEdit()).status).toBe("failed");
		expect((await session.undoEdit()).status).toBe("failed");
	});

	test("unrecorded edit does not merge with the existing gesture", async () => {
		await trim("recorded", 0, 180_000, "gesture");
		await unrecorded("not-recorded", 1, 120_000);
		expect((await session.undoEdit()).status).toBe("failed");
		expect(await currentDuration()).toBe(120_000);
	});

	test("cached unrecorded replay preserves a newer redo branch and emits no event", async () => {
		const first = await unrecorded("unrecorded", 0, 200_000);
		await trim("later", 1, 180_000);
		await session.undoEdit();
		const before = await session.snapshot();
		let commits = 0;
		session.subscribe((event) => {
			if (event.type === "project-patched") commits++;
		});
		expect(await unrecorded("unrecorded", 0, 200_000)).toEqual(first);
		expect(await session.snapshot()).toEqual(before);
		expect(commits).toBe(0);
		expect((await session.redoEdit()).status).toBe("applied");
		const conflicting = await session.executeEdit({
			kind: "timeline.trim",
			commandId: "unrecorded",
			expectedRevision: 4,
			sceneId: "scene-main",
			recordHistory: true,
			payload: { payloadVersion: 1, elementId: "el-1", duration: 200_000 },
		});
		expect(conflicting.status).toBe("failed");
	});

	test("an unrecorded edit inside an empty group creates no entry", async () => {
		await session.beginEditGroup("empty-history");
		await unrecorded("unrecorded", 0, 120_000);
		await session.endEditGroup();
		expect((await session.undoEdit()).status).toBe("failed");
	});
});
