import { expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import type { MediaAssetData } from "@/services/storage/types";
import type { SceneTracks } from "@/lib/timeline";
import type { MediaTime } from "@/lib/wasm";
import { buildInsertIntent } from "@/core/managers/insert-intent";
import { MediaManager } from "../media-manager";
import { CommandManager } from "../commands";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";
import { storageService } from "@/services/storage/service";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { markSourceValidated } from "@/lib/media/media-admission";
import type {
	ProjectDocument,
	ProjectTransactionOutcome,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import { videoCache } from "@/services/video-cache/service";
const t = (value: number): MediaTime => value as MediaTime;

function asset(id: string): MediaAsset {
	const source = {
		kind: "file" as const,
		file: new File(["source bytes"], `${id}.mp4`, {
			type: "video/mp4",
			lastModified: 0,
		}),
	};
	markSourceValidated(source);
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		size: source.file.size,
		lastModified: 0,
		source,
		url: `blob:${id}`,
	};
}
async function fixture() {
	const document: ProjectDocument = {
		projectId: "project",
		schemaVersion: 2,
		revision: { counter: 0, hash: "0".repeat(64) },
		metadata: {
			title: "Media",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.5.0" },
		},
		providers: {},
		media: [],
		scenes: [],
		timeline: {
			durationMicroseconds: 0,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
	};
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (d, p) =>
			JSON.parse(
				executeProjectTransactionJson(JSON.stringify(d), JSON.stringify(p)),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (d, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(d),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	let activeId = "project",
		dirty = 0;
	const selection = {
		selectedElements: [],
		selectedKeyframes: [],
		keyframeSelectionAnchor: null,
		selectedMaskPoints: null,
		selectedTransition: null,
	};
	const editor = {
		project: { getActiveOrNull: () => ({ metadata: { id: activeId } }) },
		scenes: {
			getHeadlessAdapter: () => adapter,
			getActiveSceneOrNull: () => null,
		},
		save: {
			markDirty: () => {
				dirty++;
			},
		},
		selection: {
			getSnapshot: () => structuredClone(selection),
			restoreSnapshot: () => undefined,
		},
	} as unknown as EditorCore;
	const commands = new CommandManager(editor);
	Object.assign(editor, { command: commands });
	const manager = new MediaManager(editor);
	manager.attachHeadlessSession(adapter);
	const stored = new Map<string, MediaAsset>();
	const save = spyOn(storageService, "saveMediaAsset").mockImplementation(
		async ({ mediaAsset }) => {
			stored.set(mediaAsset.id, mediaAsset);
		},
	);
	const remove = spyOn(storageService, "deleteMediaAsset").mockImplementation(
		async ({ id }) => {
			stored.delete(id);
		},
	);
	const load = spyOn(storageService, "loadMediaAsset").mockImplementation(
		async ({ id }) => stored.get(id) ?? null,
	);
	const capture = spyOn(
		storageService,
		"captureMediaAssetState",
	).mockImplementation(async ({ id }) => {
		const asset = stored.get(id);
		if (!asset) return { metadata: null, file: null };
		const { source, url: _url, ...rest } = asset;
		const metadata: MediaAssetData = {
			...rest,
			id: asset.id,
			name: asset.name,
			size: asset.size,
			lastModified: asset.lastModified,
			...(source.kind !== "file" && { source }),
		};
		return {
			metadata,
			file: source.kind === "file" ? source.file : null,
		};
	});
	const restore = spyOn(
		storageService,
		"restoreMediaAssetState",
	).mockImplementation(async ({ id, state }) => {
		if (!state.metadata) {
			stored.delete(id);
			return;
		}
		const { source, ...metadata } = state.metadata;
		const file = state.file;
		if (source) {
			stored.set(id, { ...metadata, source });
		} else if (file) {
			stored.set(id, { ...metadata, source: { kind: "file", file } });
		} else {
			throw new Error("captured file state missing bytes");
		}
	});
	const all = spyOn(storageService, "loadAllMediaAssets").mockImplementation(
		async () => [...stored.values()],
	);
	return {
		session,
		adapter,
		editor,
		commands,
		manager,
		stored,
		save,
		remove,
		load,
		all,
		capture,
		restore,
		getDirty: () => dirty,
		switchProject: (id: string) => {
			activeId = id;
		},
		dispose: async () => {
			manager.attachHeadlessSession(null);
			await session.dispose();
			save.mockRestore();
			remove.mockRestore();
			load.mockRestore();
			all.mockRestore();
			capture.mockRestore();
			restore.mockRestore();
		},
	};
}

test("media import commits real canonical membership and Session history after storage/source preparation", async () => {
	const f = await fixture();
	try {
		const source = asset("imported");
		const imported = await f.manager.addMediaAsset({
			projectId: "project",
			asset: source,
		});
		expect(imported?.id).toBe(source.id);
		expect(f.stored.get(source.id)?.source).toBe(source.source);
		expect(f.manager.getAssets()).toEqual([source]);
		expect(
			(await f.session.snapshot()).media?.map((ref) => ref.mediaId),
		).toEqual([source.id]);
		expect(f.commands.historyLength).toBe(1);
		expect(f.getDirty()).toBeGreaterThan(0);
		await expect(
			f.adapter.openMedia?.({ mediaId: source.id, kind: "file" } as never),
		).rejects.toThrow("already open");
	} finally {
		await f.dispose();
	}
});

test("two media imports commit in order with one Session history entry and retained bytes", async () => {
	const f = await fixture();
	try {
		const first = asset("batch-first");
		const second = asset("batch-second");
		const imported = await f.manager.importMediaWithOperations({
			projectId: "project",
			assets: [first, second],
			operations: [],
		});
		expect(imported.assets.map((item) => item.id)).toEqual([
			first.id,
			second.id,
		]);
		expect(
			(await f.session.snapshot()).media?.map((ref) => ref.mediaId),
		).toEqual([first.id, second.id]);
		expect(f.commands.historyLength).toBe(1);
		expect(f.stored.get(first.id)?.source).toBe(first.source);
		expect(f.stored.get(second.id)?.source).toBe(second.source);
		await f.commands.undo();
		expect((await f.session.snapshot()).media).toEqual([]);
		expect(f.stored.get(first.id)?.source).toBe(first.source);
		expect(f.stored.get(second.id)?.source).toBe(second.source);
		await f.commands.redo();
		expect(
			(await f.session.snapshot()).media?.map((ref) => ref.mediaId),
		).toEqual([first.id, second.id]);
	} finally {
		await f.dispose();
	}
});

test("late source failure rolls back every staged batch resource", async () => {
	const f = await fixture();
	const originalOpen = f.adapter.openMedia;
	try {
		const first = asset("batch-opened");
		const second = asset("batch-failed");
		f.adapter.openMedia = async (source) => {
			if (source.mediaId === second.id) throw new Error("native open failed");
			return originalOpen?.call(f.adapter, source);
		};
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [first, second],
				operations: [],
			}),
		).rejects.toThrow("native open failed");
		expect((await f.session.snapshot()).media).toEqual([]);
		expect(f.stored.size).toBe(0);
		expect(f.manager.getAssets()).toEqual([]);
		expect(f.commands.historyLength).toBe(0);
		await expect(f.adapter.closeMedia?.(first.id)).rejects.toThrow("not open");
	} finally {
		f.adapter.openMedia = originalOpen;
		await f.dispose();
	}
});

test("auto placement history resolves reused track from applied document", async () => {
	const f = await fixture();
	try {
		const source = asset("auto-reuse");
		const intent = buildInsertIntent(
			{
				element: {
					type: "video",
					mediaId: source.id,
					name: source.name,
					startTime: t(0),
					duration: t(1),
					trimStart: t(0),
					trimEnd: t(0),
					params: {},
				},
				placement: { mode: "auto", trackType: "video" },
			},
			[source],
			"scene-auto",
			0,
		);
		let resolvedTrackId = "";
		const result = await f.manager.importMediaWithOperations({
			projectId: "project",
			assets: [source],
			operations: [
				{
					op: "scene.create",
					sceneId: "scene-auto",
					mainTrackId: "main-auto",
					name: "Auto",
					isMain: true,
					createdAt: new Date(0).toISOString(),
					updatedAt: new Date(0).toISOString(),
				},
				{
					op: "scene.edit-timeline",
					sceneId: "scene-auto",
					operations: [
						{ kind: "timeline.insert", payload: { ...intent.payload } },
					],
				},
			],
			selection: {
				previousSelection: f.editor.selection.getSnapshot(),
				selectionOverride: (applied) => {
					const payload = applied.document.scenes[0]?.payload as {
						scenePayload?: { tracks: SceneTracks };
						tracks?: SceneTracks;
					};
					const tracks = payload.scenePayload?.tracks ?? payload.tracks;
					if (!tracks) throw new Error("Canonical scene tracks missing");
					const track = [tracks.main, ...tracks.overlay, ...tracks.audio].find(
						(candidate) =>
							candidate.elements.some(
								(element) => element.id === intent.payload.element.id,
							),
					);
					if (!track) throw new Error("resolved track missing");
					resolvedTrackId = track.id;
					return {
						...f.editor.selection.getSnapshot(),
						selectedElements: [
							{ trackId: track.id, elementId: intent.payload.element.id },
						],
						selectedKeyframes: [],
						keyframeSelectionAnchor: null,
						selectedMaskPoints: null,
						selectedTransition: null,
					};
				},
				sceneId: "scene-auto",
			},
		});
		expect(result.result.status).toBe("applied");
		expect(resolvedTrackId).toBe("main-auto");
		expect(resolvedTrackId).not.toBe(
			intent.payload.placement?.mode === "auto"
				? intent.payload.placement.newTrackId
				: "",
		);
		await f.commands.undo();
		await f.commands.redo();
		expect(
			(await f.session.snapshot()).media?.map((ref) => ref.mediaId),
		).toEqual([source.id]);
	} finally {
		await f.dispose();
	}
});

test("selection resolver failure preserves applied history and committed bytes", async () => {
	const f = await fixture();
	try {
		const source = asset("resolver-failure");
		await f.manager.importMediaWithOperations({
			projectId: "project",
			assets: [source],
			operations: [],
			selection: {
				previousSelection: f.editor.selection.getSnapshot(),
				selectionOverride: () => {
					throw new Error("resolver failed");
				},
			},
		});
		expect(f.commands.historyLength).toBe(1);
		expect(f.stored.get(source.id)?.source).toBe(source.source);
		expect(
			(await f.session.snapshot()).media?.map((ref) => ref.mediaId),
		).toEqual([source.id]);
		await f.commands.undo();
		expect(f.stored.get(source.id)?.source).toBe(source.source);
		await f.commands.redo();
		expect(f.stored.get(source.id)?.source).toBe(source.source);
	} finally {
		await f.dispose();
	}
});

test("empty media batches reject before changing Session or storage", async () => {
	const f = await fixture();
	try {
		const before = await f.session.snapshot();
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [],
				operations: [],
			}),
		).rejects.toThrow("at least one asset");
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.stored.size).toBe(0);
		expect(f.commands.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("duplicate IDs in one media batch reject before storage", async () => {
	const f = await fixture();
	try {
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [asset("duplicate-batch"), asset("duplicate-batch")],
				operations: [],
			}),
		).rejects.toThrow("duplicate resource IDs");
		expect(f.save).not.toHaveBeenCalled();
		expect(f.stored.size).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("late native rejection removes only newly staged storage and leaves no media/source/history", async () => {
	const f = await fixture();
	try {
		const before = await f.session.snapshot();
		const source = asset("rejected");
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [source],
				operations: [{ op: "scene.set-current", sceneId: "missing-scene" }],
			}),
		).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.manager.getAssets()).toEqual([]);
		expect(f.stored.has(source.id)).toBe(false);
		expect(f.commands.historyLength).toBe(0);
		await expect(f.adapter.closeMedia?.(source.id)).rejects.toThrow("not open");
	} finally {
		await f.dispose();
	}
});

test("storage admission failure precedes all native media/history changes", async () => {
	const f = await fixture();
	try {
		const before = await f.session.snapshot();
		f.save.mockRejectedValue(new Error("storage failed"));
		expect(
			await f.manager.addMediaAsset({
				projectId: "project",
				asset: asset("storage-failed"),
			}),
		).toBeNull();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.manager.getAssets()).toEqual([]);
		expect(f.commands.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("runtime source preparation failure cleans staged bytes without publishing catalog membership", async () => {
	const f = await fixture();
	const original = f.adapter.openMedia;
	try {
		f.adapter.openMedia = async () => {
			throw new Error("source activation failed");
		};
		const before = await f.session.snapshot();
		expect(
			await f.manager.addMediaAsset({
				projectId: "project",
				asset: asset("activation-failed"),
			}),
		).toBeNull();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.stored.size).toBe(0);
		expect(f.commands.historyLength).toBe(0);
	} finally {
		f.adapter.openMedia = original;
		await f.dispose();
	}
});

test("media removal is one native history unit and retains byte storage for actual undo/redo", async () => {
	const f = await fixture();
	try {
		const source = asset("removed");
		await f.manager.addMediaAsset({ projectId: "project", asset: source });
		const before = await f.session.snapshot();
		await f.manager.removeMediaAssets({
			projectId: "project",
			ids: [source.id, source.id],
		});
		expect(f.manager.getAssets()).toEqual([]);
		expect((await f.session.snapshot()).media).toEqual([]);
		expect(f.remove).not.toHaveBeenCalled();
		expect(f.stored.get(source.id)?.source).toBe(source.source);
		expect(f.commands.historyLength).toBe(2);
		await f.commands.undo();
		expect(f.manager.getAssets().map((asset) => asset.id)).toEqual([source.id]);
		expect((await f.session.snapshot()).media).toEqual(before.media);
		await f.commands.redo();
		expect(f.manager.getAssets()).toEqual([]);
		expect((await f.session.snapshot()).media).toEqual([]);
		expect(f.stored.has(source.id)).toBe(true);
	} finally {
		await f.dispose();
	}
});

test("failed resource close leaves media membership, visible assets and history unchanged", async () => {
	const f = await fixture();
	const original = f.adapter.closeMedia;
	try {
		const source = asset("close-failed");
		await f.manager.addMediaAsset({ projectId: "project", asset: source });
		const before = await f.session.snapshot();
		f.adapter.closeMedia = async () => {
			throw new Error("close failed");
		};
		await expect(
			f.manager.removeMediaAsset({ projectId: "project", id: source.id }),
		).rejects.toThrow("close failed");
		expect(await f.session.snapshot()).toEqual(before);
		// The background audio-metadata probe may enrich the visible asset
		// asynchronously; strip that field — this test asserts membership
		// and history, not channel metadata.
		expect(
			f.manager.getAssets().map(({ audio: _audio, ...rest }) => rest),
		).toEqual([source]);
		expect(f.commands.historyLength).toBe(1);
		expect(f.stored.has(source.id)).toBe(true);
	} finally {
		f.adapter.closeMedia = original;
		await f.dispose();
	}
});

test("clear media records one empty canonical membership and restores all bytes through Session undo", async () => {
	const f = await fixture();
	try {
		await f.manager.addMediaAsset({ projectId: "project", asset: asset("a") });
		await f.manager.addMediaAsset({ projectId: "project", asset: asset("b") });
		const depth = f.commands.historyLength;
		await f.manager.clearProjectMedia({ projectId: "project" });
		expect(f.commands.historyLength).toBe(depth + 1);
		expect(f.manager.getAssets()).toEqual([]);
		expect((await f.session.snapshot()).media).toEqual([]);
		expect(f.remove).not.toHaveBeenCalled();
		await f.commands.undo();
		expect(f.manager.getAssets().map((asset) => asset.id)).toEqual(["a", "b"]);
		expect(f.stored.size).toBe(2);
	} finally {
		await f.dispose();
	}
});

test("failed clear rolls already closed sources back without changing canonical or local history", async () => {
	const f = await fixture();
	const original = f.adapter.closeMedia;
	try {
		await f.manager.addMediaAsset({ projectId: "project", asset: asset("a") });
		await f.manager.addMediaAsset({ projectId: "project", asset: asset("b") });
		const before = await f.session.snapshot();
		f.adapter.closeMedia = async (id) => {
			if (id === "b") throw new Error("second close failed");
			await original?.(id);
		};
		await expect(
			f.manager.clearProjectMedia({ projectId: "project" }),
		).rejects.toThrow("second close failed");
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.manager.getAssets().map((asset) => asset.id)).toEqual(["a", "b"]);
		expect(f.commands.historyLength).toBe(2);
		await expect(
			f.adapter.openMedia?.({ mediaId: "a" } as never),
		).rejects.toThrow("already open");
	} finally {
		f.adapter.closeMedia = original;
		await f.dispose();
	}
});

test("canonical reopen filters inactive archived storage instead of resurrecting removed assets", async () => {
	const f = await fixture();
	try {
		await f.manager.addMediaAsset({
			projectId: "project",
			asset: asset("active"),
		});
		await f.manager.addMediaAsset({
			projectId: "project",
			asset: asset("inactive"),
		});
		await f.manager.removeMediaAsset({ projectId: "project", id: "inactive" });
		const canonical = await f.session.snapshot();
		Object.assign(f.editor.project, {
			getActiveOrNull: () => ({
				metadata: { id: "project" },
				headlessDocumentBundle: { bundleVersion: 1, document: canonical },
			}),
		});
		const fresh = new MediaManager(f.editor);
		await fresh.loadProjectMedia({ projectId: "project" });
		expect(fresh.getAssets().map((asset) => asset.id)).toEqual(["active"]);
		expect(f.stored.size).toBe(2);
	} finally {
		await f.dispose();
	}
});

test("explicit missing-media relink preserves the canonical document and persists the local resource", async () => {
	const f = await fixture();
	try {
		await f.session.apply({
			kind: "project.import-media",
			commandId: "offline",
			expectedRevision: 0,
			payload: {
				mediaId: "offline",
				descriptorVersion: 1,
				metadata: { name: "offline.mp4", type: "video", size: 12 },
			},
		});
		const before = await f.session.snapshot();
		const project = {
			metadata: { id: "project" },
			headlessDocumentBundle: { bundleVersion: 1, document: before },
		};
		Object.assign(f.editor.project, {
			getActive: () => project,
			getActiveOrNull: () => project,
		});
		const replacement = asset("offline");
		if (replacement.source.kind !== "file") throw new Error("test source");
		const startPoster = spyOn(f.manager, "startMediaAssetBackgroundTask");
		await f.manager.relinkProjectMedia("offline", replacement.source.file);
		expect(startPoster).toHaveBeenCalledWith({
			projectId: "project",
			sourceAsset: expect.objectContaining({ id: "offline", type: "video" }),
			targetAssetId: "offline",
		});
		startPoster.mockRestore();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.stored.get("offline")?.source).toEqual(replacement.source);
		expect(f.manager.getAssets().map((item) => item.id)).toEqual(["offline"]);
		await expect(
			f.manager.relinkProjectMedia("offline", replacement.source.file),
		).rejects.toThrow("already connected");
	} finally {
		await f.dispose();
	}
});

test("failed relink restores the prior stored source and leaves the media offline", async () => {
	const f = await fixture();
	try {
		await f.session.apply({
			kind: "project.import-media",
			commandId: "offline-failure",
			expectedRevision: 0,
			payload: {
				mediaId: "offline",
				descriptorVersion: 1,
				metadata: { name: "original.mp4", type: "video", size: 8 },
			},
		});
		const project = {
			metadata: { id: "project" },
			headlessDocumentBundle: {
				bundleVersion: 1,
				document: await f.session.snapshot(),
			},
		};
		Object.assign(f.editor.project, {
			getActive: () => project,
			getActiveOrNull: () => project,
		});
		const previous = asset("offline");
		await storageService.saveMediaAsset({
			projectId: "project",
			mediaAsset: previous,
		});
		f.adapter.openMedia = async () => {
			throw new Error("unsupported replacement");
		};
		const replacement = asset("offline");
		if (replacement.source.kind !== "file") throw new Error("test source");
		await expect(
			f.manager.relinkProjectMedia("offline", replacement.source.file),
		).rejects.toThrow("unsupported replacement");
		expect(f.stored.get("offline")).toEqual({ ...previous, url: undefined });
		expect(f.manager.getAssets()).toEqual([]);
	} finally {
		await f.dispose();
	}
});

test("committed media removal invalidates per-media runtime caches while preserving recoverable URLs", async () => {
	const f = await fixture();
	const cache = spyOn(videoCache, "clearVideo").mockImplementation(
		() => undefined,
	);
	try {
		const source = asset("cached");
		await f.manager.addMediaAsset({ projectId: "project", asset: source });
		await f.manager.removeMediaAsset({ projectId: "project", id: source.id });
		expect(cache).toHaveBeenCalledWith({ mediaId: source.id });
		expect(f.stored.get(source.id)?.url).toBe(source.url);
		await f.commands.undo();
		expect(f.manager.getAssets()[0]?.url).toBe(source.url);
	} finally {
		cache.mockRestore();
		await f.dispose();
	}
});

test("project change after native apply keeps committed bytes and returns applied without stale UI history", async () => {
	const f = await fixture();
	const original = f.session.apply.bind(f.session);
	try {
		f.session.apply = async (command) => {
			const result = await original(command);
			f.switchProject("other-project");
			return result;
		};
		const source = asset("committed-before-switch");
		const applied = await f.manager.importMediaWithOperations({
			projectId: "project",
			assets: [source],
			operations: [],
		});
		expect(applied.result.status).toBe("applied");
		expect(
			(await f.session.snapshot()).media?.map((ref) => ref.mediaId),
		).toEqual([source.id]);
		expect(f.stored.get(source.id)?.source).toBe(source.source);
		expect(f.remove).not.toHaveBeenCalled();
		expect(f.manager.getAssets()).toEqual([]);
		expect(f.commands.historyLength).toBe(0);
	} finally {
		f.session.apply = original;
		await f.dispose();
	}
});

test("project change during byte preparation removes only uncommitted old-project bytes", async () => {
	const f = await fixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		f.save.mockImplementation(async ({ mediaAsset }) => {
			f.stored.set(mediaAsset.id, mediaAsset);
			entered.resolve();
			await release.promise;
		});
		const source = asset("stale-preparation");
		const pending = f.manager.importMediaWithOperations({
			projectId: "project",
			assets: [source],
			operations: [],
		});
		await entered.promise;
		f.switchProject("other-project");
		f.manager.clearAllAssets();
		release.resolve();
		await expect(pending).rejects.toThrow("Session changed");
		expect((await f.session.snapshot()).media).toEqual([]);
		expect(f.stored.size).toBe(0);
		expect(f.manager.getAssets()).toEqual([]);
		expect(f.commands.historyLength).toBe(0);
	} finally {
		release.resolve();
		await f.dispose();
	}
});

test("concurrent imports reserve their media ID before either writes replacement bytes", async () => {
	const f = await fixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		f.save.mockImplementation(async ({ mediaAsset }) => {
			f.stored.set(mediaAsset.id, mediaAsset);
			entered.resolve();
			await release.promise;
		});
		const first = asset("same-id");
		const pending = f.manager.importMediaWithOperations({
			projectId: "project",
			assets: [first],
			operations: [],
		});
		await entered.promise;
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [asset("same-id")],
				operations: [],
			}),
		).rejects.toThrow("already exists");
		expect(f.save).toHaveBeenCalledTimes(1);
		release.resolve();
		await pending;
		expect(f.stored.get(first.id)?.source).toBe(first.source);
		expect(f.commands.historyLength).toBe(1);
	} finally {
		release.resolve();
		await f.dispose();
	}
});

test("an inactive undoable asset ID cannot be reused to replace its archived source", async () => {
	const f = await fixture();
	try {
		const original = asset("archived-id");
		await f.manager.addMediaAsset({ projectId: "project", asset: original });
		await f.manager.removeMediaAsset({ projectId: "project", id: original.id });
		const before = await f.session.snapshot();
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [asset(original.id)],
				operations: [],
			}),
		).rejects.toThrow("already exists");
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.stored.get(original.id)?.source).toBe(original.source);
		await f.commands.undo();
		expect(f.manager.getAssets()[0]?.source).toBe(original.source);
	} finally {
		await f.dispose();
	}
});
test("pending old-generation import releases reservation before same-project retry", async () => {
	const f = await fixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let firstSave = true;
	try {
		f.save.mockImplementation(async ({ mediaAsset }) => {
			f.stored.set(mediaAsset.id, mediaAsset);
			if (firstSave) {
				firstSave = false;
				entered.resolve();
				await release.promise;
			}
		});
		const oldAsset = asset("cross-generation");
		const pending = f.manager.importMediaWithOperations({
			projectId: "project",
			assets: [oldAsset],
			operations: [],
		});
		await entered.promise;
		f.manager.clearAllAssets();
		f.manager.attachHeadlessSession(f.adapter);
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [asset(oldAsset.id)],
				operations: [],
			}),
		).rejects.toThrow("already exists");
		release.resolve();
		await expect(pending).rejects.toThrow("Session changed");
		const replacement = asset(oldAsset.id);
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [replacement],
				operations: [],
			}),
		).resolves.toMatchObject({ result: { status: "applied" } });
		expect(f.stored.get(oldAsset.id)?.source).toBe(replacement.source);
	} finally {
		release.resolve();
		await f.dispose();
	}
});

test("preexisting stored media ID is never overwritten or deleted", async () => {
	const f = await fixture();
	try {
		const existing = asset("preexisting");
		f.stored.set(existing.id, existing);
		await expect(
			f.manager.importMediaWithOperations({
				projectId: "project",
				assets: [asset(existing.id)],
				operations: [],
			}),
		).rejects.toThrow("already exists");
		expect(f.stored.get(existing.id)).toBe(existing);
		expect(f.save).not.toHaveBeenCalled();
		expect(f.remove).not.toHaveBeenCalled();
	} finally {
		await f.dispose();
	}
});
test("throwing media subscriber cannot fail apply or break undo redo publication", async () => {
	const f = await fixture();
	try {
		f.manager.subscribe(() => {
			throw new Error("subscriber failed");
		});
		const source = asset("throwing-subscriber");
		const imported = await f.manager.addMediaAsset({
			projectId: "project",
			asset: source,
		});
		expect(imported?.id).toBe(source.id);
		expect(f.stored.get(source.id)?.source).toBe(source.source);
		expect(f.commands.historyLength).toBe(1);
		await f.commands.undo();
		expect(f.manager.getAssets()).toEqual([]);
		expect(f.stored.get(source.id)?.source).toBe(source.source);
		await f.commands.redo();
		expect(f.manager.getAssets().map((asset) => asset.id)).toEqual([source.id]);
		expect(f.stored.get(source.id)?.source).toBe(source.source);
	} finally {
		await f.dispose();
	}
});

for (const failure of ["open", "navigation", "disposal", "rollback"] as const) {
	test(`relink compensates storage after ${failure} failure and releases its reservation`, async () => {
		const f = await fixture();
		try {
			const document: ProjectDocument = {
				...(await f.session.snapshot()),
				media: [
					{
						mediaId: "offline",
						descriptorVersion: 1,
						metadata: { name: "old.mp4", type: "video", size: 8 },
					},
				],
			};
			const project = {
				metadata: { id: "project" },
				headlessDocumentBundle: { bundleVersion: 1, document },
			};
			let current = project;
			Object.assign(f.editor.project, {
				getActive: () => current,
				getActiveOrNull: () => current,
			});
			const previous: MediaAsset = {
				...asset("offline"),
				source: { kind: "native-path", path: "C:/missing.mp4" },
				url: undefined,
				gyro: { hasImu: true },
			};
			f.stored.set("offline", previous);
			f.load.mockImplementation(async () => {
				throw new Error("old native preparation denied");
			});
			const closeError = new Error("disposed close failed");
			const rollbackError = new Error("rollback failed");
			f.adapter.openMedia = async () => {
				if (failure === "open") throw new Error("replacement open failed");
				if (failure === "navigation")
					current = { ...project, metadata: { id: "other" } };
				else {
					f.manager.attachHeadlessSession(null);
					await f.session.dispose();
				}
			};
			const close = spyOn(f.adapter, "closeMedia").mockImplementation(
				async () => {
					throw closeError;
				},
			);
			if (failure === "rollback")
				f.restore.mockImplementationOnce(async () => {
					throw rollbackError;
				});
			const replacement = asset("offline");
			if (replacement.source.kind !== "file") throw new Error("test source");
			const error = await f.manager
				.relinkProjectMedia("offline", replacement.source.file)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(error).toBeInstanceOf(Error);
			if (failure !== "open") {
				expect(error).toBeInstanceOf(AggregateError);
				const errors = (error as AggregateError).errors;
				expect(errors[0].message).toBe("Project Session changed");
				expect(errors[1]).toBe(closeError);
				if (failure === "rollback") expect(errors[2]).toBe(rollbackError);
			}
			expect(f.restore).toHaveBeenCalledTimes(1);
			if (failure !== "rollback")
				expect(f.stored.get("offline")).toEqual(previous);
			expect(f.load).not.toHaveBeenCalled();
			expect(f.manager.getAssets()).toEqual([]);
			expect(f.getDirty()).toBe(0);
			close.mockRestore();
			current = project;
			f.manager.attachHeadlessSession(f.adapter);
			f.adapter.openMedia = async () => undefined;
			await f.manager.relinkProjectMedia("offline", replacement.source.file);
			expect(f.stored.get("offline")?.source).toEqual(replacement.source);
		} finally {
			await f.dispose();
		}
	});
}

test("relink retains its reservation across generations until old storage compensation finishes", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	try {
		const document: ProjectDocument = {
			...(await f.session.snapshot()),
			media: [
				{
					mediaId: "offline",
					descriptorVersion: 1,
					metadata: { name: "old.mp4", type: "video", size: 8 },
				},
			],
		};
		const project = {
			metadata: { id: "project" },
			headlessDocumentBundle: { bundleVersion: 1, document },
		};
		Object.assign(f.editor.project, {
			getActive: () => project,
			getActiveOrNull: () => project,
		});
		const previous = asset("offline");
		f.stored.set("offline", previous);
		f.adapter.openMedia = async () => {
			started.resolve();
			await gate.promise;
		};
		const replacement = asset("offline");
		if (replacement.source.kind !== "file") throw new Error("test source");
		const pending = f.manager.relinkProjectMedia(
			"offline",
			replacement.source.file,
		);
		await started.promise;
		f.manager.attachHeadlessSession(f.adapter);
		await expect(
			f.manager.relinkProjectMedia("offline", replacement.source.file),
		).rejects.toThrow("already pending");
		f.adapter.closeMedia = async () => undefined;
		gate.resolve();
		await expect(pending).rejects.toThrow("Session changed");
		expect(f.stored.get("offline")?.source).toEqual(previous.source);
		expect(f.manager.getAssets()).toEqual([]);
		await f.manager.relinkProjectMedia("offline", replacement.source.file);
		expect(f.manager.getAssets()).toHaveLength(1);
	} finally {
		gate.resolve();
		await f.dispose();
	}
});

test("relink reconnects an offline external asset before a headless bundle checkpoint is saved", async () => {
	const f = await fixture();
	const originalIsAvailable = Object.getOwnPropertyDescriptor(
		mediaInputSourceAdapter,
		"isSourceAvailable",
	);
	const createDisplayUrl = spyOn(
		mediaInputSourceAdapter,
		"createDisplayUrl",
	).mockReturnValue("asset://D:/media/missing.mp4");
	Object.defineProperty(mediaInputSourceAdapter, "isSourceAvailable", {
		configurable: true,
		value: async (source: MediaAsset["source"]) => source.kind === "file",
	});
	const originalWarn = console.warn;
	console.warn = () => {};
	try {
		const legacyProject = {
			metadata: { id: "project" },
			headlessDocumentBundle: undefined,
		};
		Object.assign(f.editor.project, {
			getActive: () => legacyProject,
			getActiveOrNull: () => legacyProject,
		});
		f.stored.set("legacy-offline", {
			id: "legacy-offline",
			name: "missing.mp4",
			type: "video",
			size: 512,
			lastModified: 1000,
			width: 1920,
			height: 1080,
			duration: 5,
			fps: 30,
			source: { kind: "app-container-path", path: "D:/media/missing.mp4" },
		});

		await f.manager.loadProjectMedia({ projectId: "project" });
		expect(f.manager.getAssets()).toEqual([]);
		expect(f.manager.getOfflineAssets().map((item) => item.id)).toEqual([
			"legacy-offline",
		]);

		f.manager.attachHeadlessSession(f.adapter);
		f.adapter.openMedia = async () => undefined;
		f.adapter.closeMedia = async () => undefined;

		const replacement = asset("legacy-offline");
		if (replacement.source.kind !== "file") throw new Error("test source");
		await f.manager.relinkProjectMedia(
			"legacy-offline",
			replacement.source.file,
		);
		expect(f.manager.getOfflineAssets()).toEqual([]);
		expect(f.manager.getAssets().map((item) => item.id)).toEqual([
			"legacy-offline",
		]);
	} finally {
		console.warn = originalWarn;
		createDisplayUrl.mockRestore();
		if (originalIsAvailable) {
			Object.defineProperty(
				mediaInputSourceAdapter,
				"isSourceAvailable",
				originalIsAvailable,
			);
		} else {
			delete mediaInputSourceAdapter.isSourceAvailable;
		}
		await f.dispose();
	}
});
