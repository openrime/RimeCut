import { expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { TScene } from "@/lib/timeline";
import type { MediaTime } from "@/lib/wasm";
import type {
	ProjectCommandResult,
	TimelineEditCommand,
	TimelineEditResult,
} from "@rimecut/api/headless";
import { ScenesManager } from "../scenes-manager";

import type { TProject } from "@/lib/project/types";
import type {
	HeadlessProjectAdapter,
	ScenePatch,
} from "../headless-project-adapter";
import type {
	ProjectCommand,
	ProjectDocument,
	ProjectTransactionOutcome,
} from "@rimecut/api/headless";
import type { EditOutcome } from "@rimecut/api/headless/host";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
	executeTimelineEditJson,
} from "rimecut-wasm";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";
import { CommandManager } from "../commands";
import { SelectionManager } from "../selection-manager";
const scene: TScene = {
	id: "scene-1",
	name: "Scene 1",
	isMain: false,
	order: 1,
	tracks: {
		main: {
			id: "main",
			name: "Main",
			type: "video",
			elements: [],
			muted: false,
			hidden: false,
		},
		overlay: [],
		audio: [],
	},
	bookmarks: [],
	createdAt: new Date(0),
	updatedAt: new Date(0),
} as TScene;

const applied: Extract<ProjectCommandResult, { status: "applied" }> = {
	status: "applied",
	commandId: "scene-command",
	nextRevision: { counter: 1, hash: "0".repeat(64) },
	patch: { ops: [] },
	document: {} as never,
};

function adapter(
	calls: string[],
	overrides: Partial<HeadlessProjectAdapter> = {},
): HeadlessProjectAdapter {
	return {
		historyOwner: Symbol("test-history"),
		executeProjectTransaction: async () => {
			throw new Error(
				"Project transactions are not expected by this legacy draft/bookmark unit seam",
			);
		},
		getHistoryState: () => undefined,
		setProvider: async () => applied,
		setProviders: async () => applied,
		clearProvider: async () => applied,
		subscribeProviders: () => () => undefined,
		updateSettings: async () => applied,
		upsertScene: async (next) => {
			calls.push(`upsert:${next.id}`);
			return applied;
		},
		importMedia: async () => applied,
		removeMedia: async () => applied,
		reorderScenes: async (ids) => {
			calls.push(`reorder:${ids.join(",")}`);
			return applied;
		},
		setCurrentScene: async (id) => {
			calls.push(`current:${id}`);
			return applied;
		},
		removeScene: async (id) => {
			calls.push(`remove:${id}`);
			return applied;
		},
		subscribeScenePatches: () => () => undefined,
		executeTimelineEdit: async () => {
			throw new Error("executeTimelineEdit not expected in this test");
		},
		describeRevision: () => 0,
		undoTimelineEdit: async () => {
			throw new Error("undoTimelineEdit not expected in this test");
		},
		redoTimelineEdit: async () => {
			throw new Error("redoTimelineEdit not expected in this test");
		},
		...overrides,
	};
}

async function canonicalSceneFixture(
	missingOrders = false,
	mixedOwners = false,
) {
	const main: TScene = {
		...structuredClone(scene),
		id: "main",
		name: "Main",
		isMain: true,
		order: 0,
	};
	const secondary: TScene = { ...structuredClone(scene), order: 1 };
	if (missingOrders) {
		delete main.order;
		delete secondary.order;
	}
	let project: TProject = {
		version: 1,
		metadata: {
			id: "scene-binding",
			name: "Scene binding",
			duration: 0 as MediaTime,
			createdAt: new Date(0),
			updatedAt: new Date(0),
		},
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			background: { type: "color", color: "#000000" },
		},
		scenes: [main, secondary],
		currentSceneId: "main",
	};
	let document: ProjectDocument = {
		projectId: project.metadata.id,
		schemaVersion: 2,
		revision: { counter: 0, hash: "0".repeat(64) },
		metadata: {
			title: project.metadata.name,
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.5.0" },
		},
		providers: {},
		media: [],
		timeline: {
			durationMicroseconds: 0,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		currentSceneId: "main",
		scenes: project.scenes.map((entry) => ({
			sceneId: entry.id,
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "0".repeat(64),
			payload: JSON.parse(
				JSON.stringify(entry),
			) as ProjectDocument["scenes"][number]["payload"],
		})),
	};
	if (mixedOwners) {
		const opaque = (sceneId: string): ProjectDocument["scenes"][number] => ({
			sceneId,
			ownerFeatureId: "other.scene-owner",
			payloadSchemaVersion: 1,
			payloadHash: "1".repeat(64),
			// Deliberately scene-shaped: owner, rather than payload shape, gates projection.
			payload: JSON.parse(JSON.stringify({ ...scene, id: sceneId })),
		});
		document = {
			...document,
			scenes: [
				opaque("opaque-first"),
				document.scenes[0],
				opaque("opaque-middle"),
				document.scenes[1],
			],
		};
	}
	let release: (() => void) | undefined;
	let enter: (() => void) | undefined;
	let gate: Promise<void> | undefined;
	const commands: ProjectCommand[] = [];
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome,
		projectTransactionExecutor: async (draft, payload) => {
			if (gate) {
				const pending = gate;
				gate = undefined;
				enter?.();
				await pending;
			}
			return JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(draft),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome;
		},
		projectTransactionHistoryExecutor: async (draft, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(draft),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
	}).openSession({ document });
	const apply = session.apply.bind(session);
	session.apply = (command) => {
		commands.push(structuredClone(command));
		return apply(command);
	};
	const editor = Object.create(null) as EditorCore;
	let playhead = 1234 as MediaTime;
	const seeks: MediaTime[] = [];
	Object.assign(editor, {
		project: {
			getActive: () => project,
			getActiveOrNull: () => project,
			setActiveProject: ({ project: next }: { project: TProject }) => {
				project = next;
			},
		},
		save: { markDirty: () => undefined },
		playback: {
			getCurrentTime: () => playhead,
			seek: ({ time }: { time: MediaTime }) => seeks.push(time),
		},
		timeline: { discardPreview: () => undefined },
		media: { getAssets: () => [] },
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		command: new CommandManager(editor),
		selection: new SelectionManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: project.scenes,
		currentSceneId: project.currentSceneId,
	});
	editor.scenes.attachHeadlessSession(createHeadlessProjectAdapter(session));
	return {
		editor,
		session,
		commands,
		seeks,
		setPlayhead: (value: MediaTime) => {
			playhead = value;
		},
		pauseNext: () => {
			gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const started = new Promise<void>((resolve) => {
				enter = resolve;
			});
			return { started, release: () => release?.() };
		},
		dispose: async () => {
			release?.();
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

test("scene create and activation publish once through a real native transaction and restore history", async () => {
	const f = await canonicalSceneFixture();
	try {
		const before = await f.session.snapshot();
		const id = await f.editor.scenes.createScene({
			name: "Created once",
			isMain: false,
			activate: true,
		});
		expect(f.commands).toHaveLength(1);
		expect(f.commands[0]?.kind).toBe("project.transaction");
		expect(
			f.editor.scenes.getScenes().filter((entry) => entry.id === id),
		).toHaveLength(1);
		expect(f.editor.scenes.getActiveScene().id).toBe(id);
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		expect(f.editor.scenes.getActiveScene().id).toBe("main");
		await f.editor.command.redo();
		expect(f.editor.scenes.getActiveScene().id).toBe(id);
	} finally {
		await f.dispose();
	}
});

test("template insertion uses canonical append order and one create-plus-activate history", async () => {
	const f = await canonicalSceneFixture();
	try {
		const inserted = await f.editor.scenes.insertScene({
			scene: { ...scene, id: "template", order: 99 },
		});
		expect(inserted.order).toBe(2);
		expect(f.editor.scenes.getActiveScene().id).toBe("template");
		expect(f.commands).toHaveLength(1);
		await f.editor.command.undo();
		expect(
			f.editor.scenes.getScenes().some((entry) => entry.id === "template"),
		).toBe(false);
		await f.editor.command.redo();
		expect(
			f.editor.scenes.getScenes().find((entry) => entry.id === "template")
				?.order,
		).toBe(2);
	} finally {
		await f.dispose();
	}
});

test("invalid template input rejects without publishing a partial scene or history", async () => {
	const f = await canonicalSceneFixture();
	try {
		const before = await f.session.snapshot();
		await expect(
			f.editor.scenes.insertScene({ scene: { ...scene, id: "" } }),
		).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

for (const sceneIds of [["main"], ["scene-1", "missing"]]) {
	test(`scene removal validates every target atomically: ${sceneIds.join(",")}`, async () => {
		const f = await canonicalSceneFixture();
		try {
			const before = await f.session.snapshot();
			await expect(
				f.editor.scenes.deleteScenes({ sceneIds }),
			).rejects.toThrow();
			expect(await f.session.snapshot()).toEqual(before);
			expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
				"main",
				"scene-1",
			]);
			expect(f.editor.command.historyLength).toBe(0);
		} finally {
			await f.dispose();
		}
	});
}

test("scene rename changes the native document and undo/redo restores its exact name", async () => {
	const f = await canonicalSceneFixture();
	try {
		await f.editor.scenes.renameScene({ sceneId: "scene-1", name: "Renamed" });
		expect(f.editor.scenes.getScenes()[1]?.name).toBe("Renamed");
		await f.editor.command.undo();
		expect(f.editor.scenes.getScenes()[1]?.name).toBe("Scene 1");
		await f.editor.command.redo();
		expect(f.editor.scenes.getScenes()[1]?.name).toBe("Renamed");
		const before = await f.session.snapshot();
		await expect(
			f.editor.scenes.renameScene({ sceneId: "missing", name: "Rejected" }),
		).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
	} finally {
		await f.dispose();
	}
});

test("scene reorder submits indices to native and publishes the same ordered scene list once", async () => {
	const f = await canonicalSceneFixture();
	try {
		await f.editor.scenes.reorderScenes({ fromIndex: -1, toIndex: 0 });
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"scene-1",
			"main",
		]);
		expect(f.commands).toHaveLength(1);
		await f.editor.command.undo();
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
			"scene-1",
		]);
		await expect(
			f.editor.scenes.reorderScenes({ fromIndex: 0.5, toIndex: 0 }),
		).rejects.toThrow();
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("scene navigation clears old selection and resets at the post-publication playhead without history", async () => {
	const f = await canonicalSceneFixture();
	try {
		f.editor.selection.setSelectedElements({
			elements: [{ trackId: "main", elementId: "selected" }],
		});
		const gate = f.pauseNext();
		const pending = f.editor.scenes.switchToScene({ sceneId: "scene-1" });
		await gate.started;
		f.setPlayhead(5678 as MediaTime);
		gate.release();
		await pending;
		expect(f.editor.scenes.getActiveScene().id).toBe("scene-1");
		expect(f.editor.selection.getSelectedElements()).toEqual([]);
		expect(f.seeks).toEqual([5678 as MediaTime]);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("reselecting a current scene preserves selection and missing navigation publishes nothing", async () => {
	const f = await canonicalSceneFixture();
	try {
		const selected = [{ trackId: "main", elementId: "selected" }];
		f.editor.selection.setSelectedElements({ elements: selected });
		await f.editor.scenes.switchToScene({ sceneId: "main" });
		expect(f.editor.selection.getSelectedElements()).toEqual(selected);
		expect(f.seeks).toEqual([]);
		const before = await f.session.snapshot();
		await expect(
			f.editor.scenes.switchToScene({ sceneId: "missing" }),
		).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
	} finally {
		await f.dispose();
	}
});

test("multi-delete and replacement publish complete cross-scene transactions with retryable history", async () => {
	const f = await canonicalSceneFixture();
	try {
		await f.editor.scenes.replaceScene({
			scene: { ...scene, id: "replacement" },
			replacedSceneId: "scene-1",
		});
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
			"replacement",
		]);
		await f.editor.command.undo();
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
			"scene-1",
		]);
		const before = await f.session.snapshot();
		await expect(
			f.editor.scenes.replaceScene({
				scene: { ...scene, id: "invalid-replacement" },
				replacedSceneId: "main",
			}),
		).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
		await f.editor.scenes.insertScene({
			scene: { ...scene, id: "third" },
			activate: false,
		});
		await f.editor.scenes.deleteScenes({ sceneIds: ["scene-1", "third"] });
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
		]);
		await f.editor.command.undo();
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
			"scene-1",
			"third",
		]);
	} finally {
		await f.dispose();
	}
});

test("a queued scene action cannot publish or create history after its adapter binding changes", async () => {
	const f = await canonicalSceneFixture();
	try {
		const gate = f.pauseNext();
		const pending = f.editor.scenes.renameScene({
			sceneId: "scene-1",
			name: "Late",
		});
		await gate.started;
		f.editor.scenes.attachHeadlessSession(null);
		gate.release();
		await expect(pending).rejects.toThrow("Session changed");
		expect(f.editor.scenes.getScenes()[1]?.name).toBe("Scene 1");
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

const bookmarkedScene: TScene = {
	...scene,
	bookmarks: [{ time: 80_000 as MediaTime, note: "old" }],
};

// These tests cover the host boundary only. Actual bookmark transformations,
// publication and history are exercised against Rust/WASM acceptance tests.
function createBookmarkManager({
	result = {
		status: "applied",
		commandId: "bookmark-command",
		nextRevision: applied.nextRevision,
		patch: applied.patch,
		undoToken: "bookmark-undo",
		document: applied.document,
	},
}: {
	result?: TimelineEditResult;
} = {}) {
	const calls: string[] = [];
	const commands: TimelineEditCommand[] = [];
	const history: unknown[] = [];
	const selection = {
		selectedElements: [{ trackId: "main", elementId: "selected" }],
		selectedKeyframes: [],
		keyframeSelectionAnchor: null,
		selectedMaskPoints: null,
		selectedTransition: null,
	};
	const project = {
		scenes: [bookmarkedScene],
		currentSceneId: bookmarkedScene.id,
		settings: { fps: { numerator: 30, denominator: 1 } },
		metadata: { updatedAt: new Date(0) },
	};
	const editor = {
		project: {
			getActive: () => project,
			setActiveProject: () => calls.push("project"),
		},
		command: {
			pushProtocolEdit: (entry: unknown) => {
				calls.push("protocol-history");
				history.push(entry);
			},
			execute: () => calls.push("local"),
			push: () => calls.push("local-history"),
		},
		selection: { getSnapshot: () => selection },
		save: { markDirty: () => calls.push("dirty") },
	} as unknown as EditorCore;
	const manager = new ScenesManager(editor);
	Object.assign(editor, { scenes: manager });
	manager.initializeScenes({
		scenes: [bookmarkedScene],
		currentSceneId: bookmarkedScene.id,
	});
	manager.attachHeadlessSession(
		adapter(calls, {
			describeRevision: () => 7,
			executeTimelineEdit: async (command, binding) => {
				expect(binding?.isCurrent()).toBe(true);
				calls.push("edit");
				commands.push(command);
				return result;
			},
		}),
	);
	calls.length = 0;
	return { manager, calls, commands, history, selection };
}

const bookmarkOperations: ReadonlyArray<
	[string, (manager: ScenesManager) => Promise<void>, Record<string, unknown>]
> = [
	[
		"toggle",
		(manager) => manager.toggleBookmark({ time: 160_000.4 as MediaTime }),
		{ action: "toggle", time: 160_000 },
	],
	[
		"remove",
		(manager) => manager.removeBookmark({ time: 80_000 as MediaTime }),
		{ action: "remove", time: 80_000 },
	],
	[
		"update",
		(manager) =>
			manager.updateBookmark({
				time: 80_000 as MediaTime,
				updates: { note: "new", color: undefined, duration: undefined },
			}),
		{
			action: "update",
			time: 80_000,
			updates: { note: "new", color: null, duration: null },
		},
	],
	[
		"move",
		(manager) =>
			manager.moveBookmark({
				fromTime: 80_000 as MediaTime,
				toTime: 160_000.6 as MediaTime,
			}),
		{ action: "move", time: 80_000, toTime: 160_001 },
	],
];

for (const [name, operation, payload] of bookmarkOperations) {
	test(`bookmark ${name} forwards one semantic edit without local mutation`, async () => {
		const { manager, calls, commands, history, selection } =
			createBookmarkManager();
		await operation(manager);
		expect(calls).toEqual(["edit", "protocol-history"]);
		expect(commands).toHaveLength(1);
		expect(commands[0]).toMatchObject({
			kind: "timeline.edit-bookmark",
			expectedRevision: 7,
			sceneId: bookmarkedScene.id,
			payload: { payloadVersion: 1, snapToFrame: true, ...payload },
		});
		expect(history).toEqual([
			{ previousSelection: selection, selectionOverride: selection },
		]);
		// A mock result cannot author UI state: only the real patch subscriber can.
		expect(manager.getActiveScene().bookmarks).toEqual(
			bookmarkedScene.bookmarks,
		);
	});
	test(`failed bookmark ${name} leaves UI and history untouched`, async () => {
		const { manager, calls, history } = createBookmarkManager({
			result: {
				status: "failed",
				commandId: "bookmark-failed",
				error: { code: "project-revision-stale", message: "stale" },
			},
		});
		await expect(operation(manager)).rejects.toThrow("stale");
		expect(calls).toEqual(["edit"]);
		expect(history).toEqual([]);
		expect(manager.getActiveScene().bookmarks).toEqual(
			bookmarkedScene.bookmarks,
		);
	});
}

test("missing UI remove, update and move consume canonical absence without adding history", async () => {
	const { manager, calls, commands, history } = createBookmarkManager({
		result: {
			status: "failed",
			commandId: "missing-bookmark",
			error: {
				code: "project-command-rejected",
				message: "bookmark not found",
				detail: { reason: "element-not-found" },
			},
		},
	});
	await manager.removeBookmark({ time: 160_000 as MediaTime });
	await manager.updateBookmark({
		time: 160_000 as MediaTime,
		updates: { note: "absent" },
	});
	await manager.moveBookmark({
		fromTime: 160_000 as MediaTime,
		toTime: 240_000 as MediaTime,
	});
	expect(calls).toEqual(["edit", "edit", "edit"]);
	expect(commands.map((command) => command.kind)).toEqual([
		"timeline.edit-bookmark",
		"timeline.edit-bookmark",
		"timeline.edit-bookmark",
	]);
	expect(history).toEqual([]);
});

test("queued bookmark edits reject changed Session bindings without local fallback", async () => {
	const { manager, calls } = createBookmarkManager();
	const pending = manager.toggleBookmark({ time: 160_000 as MediaTime });
	manager.attachHeadlessSession(null);
	await expect(pending).rejects.toThrow("Session or scene changed");
	expect(calls).toEqual([]);
});

test("session scene patches publish the project projection used by autosave", () => {
	let emitPatch: ((patch: ScenePatch) => void) | undefined;
	let project = {
		scenes: [scene],
		currentSceneId: scene.id,
		settings: {},
		metadata: { updatedAt: new Date(0) },
	};
	let dirty = 0;
	const editor = {
		project: {
			getActive: () => project,
			setActiveProject: ({ project: next }: { project: typeof project }) => {
				project = next;
			},
		},
		save: {
			markDirty: () => {
				dirty++;
			},
		},
	} as unknown as EditorCore;
	const manager = new ScenesManager(editor);
	manager.initializeScenes({ scenes: [scene], currentSceneId: scene.id });
	manager.attachHeadlessSession(
		adapter([], {
			subscribeScenePatches: (listener) => {
				emitPatch = listener;
				return () => undefined;
			},
		}),
	);
	const updated = { ...scene, name: "from-session" };
	emitPatch?.({ kind: "upsert", scene: updated, source: "timeline-edit" });
	expect(manager.getActiveScene().name).toBe("from-session");
	expect(project.scenes.find((item) => item.id === updated.id)?.name).toBe(
		"from-session",
	);
	expect(dirty).toBeGreaterThan(0);
});

test("missing scene orders are repaired by the bound native Session and projected to the active project", async () => {
	const f = await canonicalSceneFixture(true);
	try {
		expect(f.editor.scenes.getScenes().map((entry) => entry.order)).toEqual([
			undefined,
			undefined,
		]);
		await f.editor.scenes.repairScenes();
		expect(f.editor.scenes.getScenes().map((entry) => entry.order)).toEqual([
			0, 1,
		]);
		expect(
			f.editor.project.getActive().scenes.map((entry) => entry.order),
		).toEqual([0, 1]);
		expect(f.editor.command.historyLength).toBe(0);
		expect(f.commands).toHaveLength(1);
	} finally {
		await f.dispose();
	}
});

test("mixed owner session transactions retain opaque refs through rename, create and remove", async () => {
	const f = await canonicalSceneFixture(false, true);
	try {
		const opaqueBefore = (await f.session.snapshot()).scenes.filter(
			(ref) => ref.ownerFeatureId !== "rimecut.timeline",
		);
		await f.editor.scenes.renameScene({ sceneId: "scene-1", name: "Renamed" });
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
			"scene-1",
		]);
		expect(f.editor.scenes.getScenes()[1]?.name).toBe("Renamed");
		const id = await f.editor.scenes.createScene({
			name: "New editable",
			isMain: false,
			activate: true,
		});
		expect(f.editor.scenes.getActiveScene().id).toBe(id);
		await f.editor.scenes.deleteScene({ sceneId: "scene-1" });
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
			id,
		]);
		expect(
			(await f.session.snapshot()).scenes.filter(
				(ref) => ref.ownerFeatureId !== "rimecut.timeline",
			),
		).toEqual(opaqueBefore);

		// Legacy commands emit indexed patches rather than the transaction's full /scenes.
		const adapter = f.editor.scenes.getHeadlessAdapter();
		if (!adapter) throw new Error("headless adapter unavailable");
		await adapter.setCurrentScene("opaque-first");
		expect(f.editor.scenes.getActiveScene().id).toBe(id);
		await adapter.removeScene("opaque-first");
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
			id,
		]);
		await adapter.upsertScene({ ...scene, id, name: "Indexed rename" });
		expect(
			f.editor.scenes.getScenes().find((entry) => entry.id === id)?.name,
		).toBe("Indexed rename");
		await adapter.removeScene(id);
		expect(f.editor.scenes.getScenes().map((entry) => entry.id)).toEqual([
			"main",
		]);
		expect(f.editor.scenes.getActiveScene().id).toBe("main");
		expect(
			(await f.session.snapshot()).scenes.find(
				(ref) => ref.sceneId === "opaque-middle",
			),
		).toEqual(opaqueBefore[1]);
	} finally {
		await f.dispose();
	}
});
