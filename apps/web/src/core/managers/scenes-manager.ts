import type { EditorCore } from "@/core";
import type { Bookmark, SceneTracks, TScene } from "@/lib/timeline";
import { storageService } from "@/services/storage/service";
import { findCurrentScene, getOrderedScenes } from "@/lib/scenes";
import {
	getBookmarkAtTime,
	getFrameTime,
	isBookmarkAtTime,
} from "@/lib/timeline/bookmarks";
import type { MediaTime } from "@/lib/wasm";
import type { HeadlessProjectAdapter } from "./headless-project-adapter";
import type {
	TimelineEditCommand,
	ProjectCommandResult,
	ProjectTransactionOperation,
	ProjectSceneRef,
} from "@rimecut/api/headless";
import { generateUUID } from "@/utils/id";

type BookmarkEditPayload = Extract<
	TimelineEditCommand,
	{ kind: "timeline.edit-bookmark" }
>["payload"];

export class ScenesManager {
	private active: TScene | null = null;
	private list: TScene[] = [];
	private listeners = new Set<() => void>();
	private _version = 0;
	private headlessAdapter: HeadlessProjectAdapter | null = null;
	private unsubscribeHeadlessScenes: (() => void) | null = null;
	private bookmarkCommitQueue: Promise<void> = Promise.resolve();

	constructor(private editor: EditorCore) {}

	/** The attached headless adapter, when a worker session is live
	 * (protocol edit path availability check — Task 1.5). */
	getHeadlessAdapter(): HeadlessProjectAdapter | null {
		return this.headlessAdapter;
	}

	attachHeadlessSession(adapter: HeadlessProjectAdapter | null): void {
		this.unsubscribeHeadlessScenes?.();
		this.unsubscribeHeadlessScenes = null;
		this.headlessAdapter = adapter;
		if (!adapter) return;
		this.unsubscribeHeadlessScenes = adapter.subscribeScenePatches((patch) => {
			let nextScenes = this.list;
			const patches = patch.kind === "batch" ? patch.patches : [patch];
			let requestedActiveId = this.active?.id;
			for (const change of patches) {
				if (change.kind === "document") {
					if (change.scenes) nextScenes = [...change.scenes];
					if (Object.hasOwn(change, "currentSceneId"))
						requestedActiveId = change.currentSceneId ?? undefined;
					continue;
				}
				if (change.kind === "remove") {
					if (nextScenes[change.index])
						nextScenes = nextScenes.filter(
							(_, index) => index !== change.index,
						);
				} else {
					const index = nextScenes.findIndex(
						(scene) => scene.id === change.scene.id,
					);
					nextScenes =
						index === -1
							? [...nextScenes, change.scene]
							: nextScenes.with(index, change.scene);
				}
			}
			this.list = nextScenes;
			this.active = requestedActiveId
				? (nextScenes.find((scene) => scene.id === requestedActiveId) ??
					nextScenes.find((scene) => scene.id === this.active?.id) ??
					nextScenes[0] ??
					null)
				: null;
			const canonical = patches.some(
				(change) =>
					(change.kind === "upsert" && change.source === "timeline-edit") ||
					change.kind === "document",
			);
			this.publishScenes(canonical);
			if (canonical) this.editor.save.markDirty();
		});
	}

	private async commitProjectOperations(
		operations: readonly ProjectTransactionOperation[],
		recordHistory = true,
		updateTimestamp = true,
	): Promise<ProjectCommandResult> {
		const projectId = this.editor.project.getActive()?.metadata.id;
		const adapter = this.headlessAdapter;
		if (!projectId || !adapter)
			throw new Error("Scene edits require an active headless Session");
		const previousSelection = structuredClone(
			this.editor.selection.getSnapshot(),
		);
		const previousSceneId = this.active?.id;
		const current = () =>
			this.headlessAdapter === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId;
		const result = await adapter.executeProjectTransaction(
			{
				payloadVersion: 1,
				history: recordHistory ? "record" : "none",
				operations: updateTimestamp
					? [
							...operations,
							{
								op: "project.update-metadata",
								updates: { updatedAtMs: Date.now() },
							},
						]
					: operations,
			},
			{ isCurrent: current },
		);
		if (!current())
			throw new Error("Scene edit Session changed before publication");
		if (result.status === "failed") throw new Error(result.error.message);
		if (
			previousSceneId !== this.active?.id &&
			JSON.stringify(this.editor.selection.getSnapshot()) ===
				JSON.stringify(previousSelection)
		)
			this.editor.selection.clearSelection();
		if (result.status === "applied" && recordHistory)
			this.editor.command.pushProjectTransaction(result, {
				previousSelection,
				selectionOverride: this.editor.selection.getSnapshot(),
				previousSceneId,
				sceneId: this.active?.id,
			});
		if (
			result.status === "applied" &&
			!recordHistory &&
			result.history?.redoDepth === 0
		)
			this.editor.command.clearRedo();
		return result;
	}

	async createScene({
		name,
		isMain = false,
		activate = false,
	}: {
		name: string;
		isMain: boolean;
		activate?: boolean;
	}): Promise<string> {
		const sceneId = generateUUID();
		const timestamp = new Date().toISOString();
		const operations: ProjectTransactionOperation[] = [
			{
				op: "scene.create",
				sceneId,
				mainTrackId: generateUUID(),
				name,
				isMain,
				createdAt: timestamp,
				updatedAt: timestamp,
			},
		];
		if (activate) operations.push({ op: "scene.set-current", sceneId });
		await this.commitProjectOperations(operations);
		return sceneId;
	}

	async insertScene({
		scene,
		activate = true,
	}: {
		scene: TScene;
		activate?: boolean;
	}): Promise<TScene> {
		const operations: ProjectTransactionOperation[] = [
			{
				op: "scene.insert",
				scene: {
					sceneId: scene.id,
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: JSON.parse(
						JSON.stringify(scene),
					) as ProjectSceneRef["payload"],
				},
			},
		];
		if (activate)
			operations.push({ op: "scene.set-current", sceneId: scene.id });
		await this.commitProjectOperations(operations);
		const canonical = this.list.find((entry) => entry.id === scene.id);
		if (!canonical)
			throw new Error("Inserted scene is missing from the canonical document");
		return canonical;
	}

	/** Replace content atomically while retaining scene identity and order. */
	async replaceSceneContent({ scene }: { scene: TScene }): Promise<void> {
		await this.commitProjectOperations([
			{
				op: "scene.replace-content",
				scene: {
					sceneId: scene.id,
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: JSON.parse(
						JSON.stringify(scene),
					) as ProjectSceneRef["payload"],
				},
			},
		]);
	}

	async replaceScene({
		scene,
		replacedSceneId,
		activate = true,
	}: {
		scene: TScene;
		replacedSceneId: string;
		activate?: boolean;
	}): Promise<TScene> {
		const operations: ProjectTransactionOperation[] = [
			{
				op: "scene.insert",
				scene: {
					sceneId: scene.id,
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: JSON.parse(
						JSON.stringify(scene),
					) as ProjectSceneRef["payload"],
				},
			},
			{ op: "scene.remove", sceneIds: [replacedSceneId] },
		];
		if (activate)
			operations.push({ op: "scene.set-current", sceneId: scene.id });
		await this.commitProjectOperations(operations);
		const canonical = this.list.find((entry) => entry.id === scene.id);
		if (!canonical)
			throw new Error(
				"Replacement scene is missing from the canonical document",
			);
		return canonical;
	}

	async deleteScenes({
		sceneIds,
	}: {
		sceneIds: readonly string[];
	}): Promise<void> {
		if (sceneIds.length === 0) return;
		await this.commitProjectOperations([{ op: "scene.remove", sceneIds }]);
	}

	async deleteScene({ sceneId }: { sceneId: string }): Promise<void> {
		await this.deleteScenes({ sceneIds: [sceneId] });
	}

	async renameScene({
		sceneId,
		name,
	}: {
		sceneId: string;
		name: string;
	}): Promise<void> {
		await this.commitProjectOperations([
			{
				op: "scene.rename",
				sceneId,
				name,
				updatedAt: new Date().toISOString(),
			},
		]);
	}

	async reorderScenes({
		fromIndex,
		toIndex,
	}: {
		fromIndex: number;
		toIndex: number;
	}): Promise<void> {
		await this.commitProjectOperations([
			{ op: "scene.reorder", fromIndex, toIndex },
		]);
	}

	async repairScenes(): Promise<void> {
		const timestamp = new Date().toISOString();
		await this.commitProjectOperations(
			[
				{
					op: "scene.repair",
					createMain: {
						sceneId: generateUUID(),
						mainTrackId: generateUUID(),
						createdAt: timestamp,
						updatedAt: timestamp,
					},
				},
			],
			false,
			false,
		);
	}

	getOrderedScenes(): TScene[] {
		return getOrderedScenes({ scenes: this.list });
	}

	async switchToScene({ sceneId }: { sceneId: string }): Promise<void> {
		const previousSceneId = this.active?.id;
		await this.commitProjectOperations(
			[{ op: "scene.set-current", sceneId }],
			false,
		);
		if (previousSceneId !== sceneId) {
			this.editor.selection.clearSelection();
			this.editor.timeline.discardPreview();
			this.editor.playback.seek({
				time: this.editor.playback.getCurrentTime(),
			});
		}
	}

	async toggleBookmark({ time }: { time: MediaTime }): Promise<void> {
		await this.commitBookmarkMutation({
			payloadVersion: 1,
			action: "toggle",
			time: Math.round(time),
			snapToFrame: true,
		});
	}

	isBookmarked({ time }: { time: MediaTime }): boolean {
		const activeScene = this.getActiveScene();
		const activeProject = this.editor.project.getActive();
		if (!activeScene || !this.active || !activeProject) return false;
		const frameTime = getFrameTime({ time, fps: activeProject.settings.fps });
		return isBookmarkAtTime({ bookmarks: activeScene.bookmarks, frameTime });
	}

	async removeBookmark({ time }: { time: MediaTime }): Promise<void> {
		await this.commitBookmarkMutation({
			payloadVersion: 1,
			action: "remove",
			time: Math.round(time),
			snapToFrame: true,
		});
	}

	async updateBookmark({
		time,
		updates,
	}: {
		time: MediaTime;
		updates: Partial<Omit<Bookmark, "time">>;
	}): Promise<void> {
		await this.commitBookmarkMutation({
			payloadVersion: 1,
			action: "update",
			time: Math.round(time),
			snapToFrame: true,
			updates: {
				...(Object.hasOwn(updates, "note")
					? { note: updates.note ?? null }
					: {}),
				...(Object.hasOwn(updates, "color")
					? { color: updates.color ?? null }
					: {}),
				...(Object.hasOwn(updates, "duration")
					? {
							duration:
								updates.duration === undefined
									? null
									: Math.round(updates.duration),
						}
					: {}),
			},
		});
	}

	async moveBookmark({
		fromTime,
		toTime,
	}: {
		fromTime: MediaTime;
		toTime: MediaTime;
	}): Promise<void> {
		await this.commitBookmarkMutation({
			payloadVersion: 1,
			action: "move",
			time: Math.round(fromTime),
			toTime: Math.round(toTime),
			snapToFrame: true,
		});
	}

	private async commitBookmarkMutation(
		payload: BookmarkEditPayload,
	): Promise<void> {
		const scene = this.getActiveSceneOrNull();
		if (!scene || !this.editor.project.getActive()) return;
		// Keep the facade receiver: Agent adapter calls must retain their origin
		// even after this manager queue crosses an asynchronous boundary.
		const adapter = this.getHeadlessAdapter();
		if (!adapter)
			throw new Error(
				"timeline.edit-bookmark requires an active headless session",
			);
		const isCurrent = () =>
			this.getHeadlessAdapter() === adapter &&
			this.getActiveSceneOrNull()?.id === scene.id;
		const run = this.bookmarkCommitQueue.then(async () => {
			if (!isCurrent())
				throw new Error("Bookmark edit Session or scene changed before commit");
			const currentScene = this.getActiveSceneOrNull();
			const project = this.editor.project.getActive();
			if (!currentScene || !project)
				throw new Error("Bookmark edit Session or scene changed before commit");
			const previousSelection = this.editor.selection.getSnapshot();
			const result = await adapter.executeTimelineEdit(
				{
					kind: "timeline.edit-bookmark",
					commandId: `ui-bookmark-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					payload,
				},
				{ isCurrent },
			);
			// Canonical lookup uses the queued Session FPS; stale UI FPS must not skip a real target.
			if (
				result.status === "failed" &&
				payload.action !== "toggle" &&
				result.error.detail?.reason === "element-not-found" &&
				result.error.message === "bookmark not found"
			)
				return;
			if (result.status === "unchanged") return;
			if (result.status !== "applied")
				throw new Error(
					`timeline.edit-bookmark rejected: ${result.error.code} ${result.error.message}`,
				);
			if (!isCurrent()) return;
			this.editor.command.pushProtocolEdit({
				previousSelection,
				selectionOverride: previousSelection,
			});
			// Session scene patches alone publish the UI and mark the project dirty.
		});
		this.bookmarkCommitQueue = run.then(
			() => undefined,
			() => undefined,
		);
		await run;
	}
	getBookmarkAtTime({ time }: { time: MediaTime }) {
		const activeScene = this.active;
		const activeProject = this.editor.project.getActive();

		if (!activeScene || !activeProject) return null;

		const frameTime = getFrameTime({
			time,
			fps: activeProject.settings.fps,
		});

		return getBookmarkAtTime({
			bookmarks: activeScene.bookmarks,
			frameTime,
		});
	}

	async loadProjectScenes({ projectId }: { projectId: string }): Promise<void> {
		try {
			const result = await storageService.loadProject({ id: projectId });
			if (result?.project.scenes) {
				const ensuredScenes = result.project.scenes ?? [];
				const currentScene = findCurrentScene({
					scenes: ensuredScenes,
					currentSceneId: result.project.currentSceneId,
				});

				this.list = ensuredScenes;
				this.active = currentScene;
				this.notify();
			}
		} catch (error) {
			console.error("Failed to load project scenes:", error);
			this.list = [];
			this.active = null;
			this.notify();
		}
	}

	initializeScenes({
		scenes,
		currentSceneId,
	}: {
		scenes: TScene[];
		currentSceneId?: string;
	}): void {
		this.list = scenes;
		this.active =
			scenes.find((scene) => scene.id === currentSceneId) ?? scenes[0] ?? null;
		this.notify();
	}

	clearScenes(): void {
		this.list = [];
		this.active = null;
		this.notify();
	}

	getActiveScene(): TScene {
		if (!this.active) {
			throw new Error("No active scene.");
		}
		return this.active;
	}

	getActiveSceneOrNull(): TScene | null {
		return this.active;
	}

	getScenes(): TScene[] {
		return this.list;
	}

	setScenes({
		scenes,
		activeSceneId,
	}: {
		scenes: TScene[];
		activeSceneId?: string;
	}): void {
		this.list = scenes;
		const nextActiveSceneId = activeSceneId ?? this.active?.id ?? null;
		this.active = nextActiveSceneId
			? (scenes.find((scene) => scene.id === nextActiveSceneId) ?? null)
			: null;
		this.publishScenes();
	}

	private publishScenes(canonical = false): void {
		this.notify();
		const activeProject = this.editor.project.getActive();
		if (!activeProject) return;
		this.editor.project.setActiveProject({
			project: {
				...activeProject,
				scenes: this.list,
				currentSceneId: this.active?.id ?? activeProject.currentSceneId,
				settings: activeProject.settings,
				metadata: canonical
					? activeProject.metadata
					: { ...activeProject.metadata, updatedAt: new Date() },
			},
		});
	}
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	getVersion(): number {
		return this._version;
	}

	forceNotify(): void {
		this.notify();
	}

	private notify(): void {
		this._version++;
		this.listeners.forEach((fn) => {
			fn();
		});
	}

	updateSceneTracks({ tracks }: { tracks: SceneTracks }): void {
		const active = this.active;
		if (!active) return;
		const updatedScene: TScene = {
			...active,
			tracks,
			updatedAt: new Date(),
		};
		this.list = this.list.map((scene) =>
			scene.id === active.id ? updatedScene : scene,
		);
		this.active = updatedScene;
		this.syncTemplateClipSnapshots({ sourceScene: updatedScene });
		this.publishScenes();
	}
	private syncTemplateClipSnapshots({
		sourceScene,
	}: {
		sourceScene: TScene;
	}): void {
		const scenes = this.list;
		const mainScene = scenes.find((scene) => scene.isMain);
		if (!mainScene || mainScene.id === sourceScene.id) return;

		const mainElements = mainScene.tracks.main.elements;
		let changed = false;
		const updatedElements = mainElements.map((element) => {
			if (
				element.type === "template-clip" &&
				"templateId" in element &&
				element.templateId === sourceScene.id
			) {
				changed = true;
				return { ...element, templateScene: structuredClone(sourceScene) };
			}
			return element;
		});

		if (!changed) return;

		const updatedMainScene: TScene = {
			...mainScene,
			tracks: {
				...mainScene.tracks,
				main: { ...mainScene.tracks.main, elements: updatedElements },
			},
			updatedAt: new Date(),
		};
		this.list = scenes.map((scene) =>
			scene.id === mainScene.id ? updatedMainScene : scene,
		);
		if (this.active?.id === mainScene.id) this.active = updatedMainScene;
	}
}
