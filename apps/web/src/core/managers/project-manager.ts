import type { EditorCore } from "@/core";
import { startupTimer } from "@/lib/plugins/startup-timing";
import { reportProjectLoadingProgress } from "@/lib/project/loading-progress";
import type {
	TProject,
	TProjectMetadata,
	TProjectSortKey,
	TProjectSortOption,
	TProjectSettings,
	TTimelineViewState,
} from "@/lib/project/types";
import type { SceneTracks } from "@/lib/timeline/types";
import {
	ExportRtfTracker,
	type ExportOptions,
	type ExportResult,
	type ExportState,
} from "@/lib/export";
import { storageService } from "@/services/storage/service";
import { toast } from "sonner";
import { generateUUID } from "@/utils/id";
import { DEFAULT_BACKGROUND_COLOR } from "@/lib/background/color";
import { DEFAULT_CANVAS_SIZE } from "@/lib/canvas/sizes";
import { DEFAULT_FPS } from "@/lib/fps/defaults";
import { buildDefaultScene, getProjectDurationFromScenes } from "@/lib/scenes";
import {
	CURRENT_PROJECT_VERSION,
	migrations,
	runStorageMigrations,
	type MigrationProgress,
} from "@/services/storage/migrations";
import type {
	HeadlessProjectAdapter,
	HeadlessProjectSettingsProjection,
} from "./headless-project-adapter";
import {
	normalizeStoredDocumentBundle,
	projectProviderLocks,
} from "@/lib/project/provider-migration";
import type {
	ProviderSet,
	ProjectTransactionOperation,
	ProjectSettingsUpdates,
} from "@rimecut/api/headless";
import { compositorHost } from "@/services/renderer/compositor/compositor-host";
import { loadFonts } from "@/lib/fonts/google-fonts";
import {
	loadProjectLutAssets,
	releaseProjectLutAssets,
} from "@/lib/luts/assets";
import { DEFAULTS } from "@/lib/timeline/defaults";
import { getElementFontFamilies } from "@/lib/timeline/element-utils";
import { getRaisedProjectFpsForImportedMedia } from "@/lib/fps/utils";
import type { MediaAsset } from "@/lib/media/types";
import { useAgentStore } from "@/stores/agent-store";
import { releaseCompiledRetimeMappings } from "@/lib/retime/resolve";
import { TICKS_PER_SECOND, type MediaTime } from "@/lib/wasm";
import type { FrameRate } from "rimecut-wasm";
import {
	renameStoredProjectDocument,
	forkStoredProjectDocument,
} from "@/lib/headless/project-document-bundle";

export function isCurrentProjectSave(
	projectAtStart: TProject,
	currentProject: TProject | null,
): boolean {
	return currentProject === projectAtStart;
}

function collectTimelineVideoMediaIds(tracks: SceneTracks): Set<string> {
	const ids = new Set<string>();
	for (const element of tracks.main.elements) {
		if (element.type === "video") ids.add(element.mediaId);
	}
	for (const track of tracks.overlay) {
		if (track.type !== "video") continue;
		for (const element of track.elements) {
			if (element.type === "video") ids.add(element.mediaId);
		}
	}
	return ids;
}

async function isBlankProjectThumbnail(thumbnail: string): Promise<boolean> {
	if (!thumbnail.startsWith("data:image/")) return false;
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const image = new Image();
	image.onload = () => {
		const canvas = document.createElement("canvas");
		canvas.width = 8;
		canvas.height = 8;
		const context = canvas.getContext("2d");
		if (!context) return resolve(false);
		context.drawImage(image, 0, 0, 8, 8);
		const pixels = context.getImageData(0, 0, 8, 8).data;
		let sum = 0;
		for (let index = 0; index < pixels.length; index += 4) {
			sum += pixels[index] + pixels[index + 1] + pixels[index + 2];
		}
		resolve(sum < 8 * 8 * 3 * 2);
	};
	image.onerror = () => resolve(false);
	image.src = thumbnail;
	return promise;
}
export interface MigrationState {
	isMigrating: boolean;
	fromVersion: number | null;
	toVersion: number | null;
	projectName: string | null;
}

export function hasRenderableProjectCover({
	tracks,
	time,
	resolvedItemCount,
	resolvedTextureCount,
}: {
	tracks: SceneTracks;
	time: number;
	resolvedItemCount: number;
	resolvedTextureCount: number;
}): boolean {
	const containsVisual = (element: {
		hidden?: boolean;
		startTime: number;
		duration: number;
	}) =>
		!element.hidden &&
		Number(element.startTime) <= time &&
		time < Number(element.startTime) + Number(element.duration);
	const expectedVisuals =
		tracks.main.elements.some(containsVisual) ||
		tracks.overlay.some(
			(track) => !track.hidden && track.elements.some(containsVisual),
		);
	return (
		!expectedVisuals || (resolvedItemCount > 0 && resolvedTextureCount > 0)
	);
}

export interface ProjectSettingsDraft {
	readonly before: TProjectSettings;
	readonly after: TProjectSettings;
}

export class ProjectManager {
	private active: TProject | null = null;
	private settingsDraft: {
		before: TProjectSettings;
		after: TProjectSettings;
		view: TProject;
		source: TProject;
	} | null = null;
	private savedProjects: TProjectMetadata[] = [];
	private isLoading = true;
	private isInitialized = false;
	private invalidProjectIds = new Set<string>();
	private storageMigrationPromise: Promise<void> | null = null;
	private pendingLoad: { id: string; promise: Promise<void> } | null = null;
	private listeners = new Set<() => void>();
	private isExiting = false;
	private pendingTimelineViewState: TTimelineViewState | null = null;
	private exitPromise: Promise<void> | null = null;
	private exitPreparationPromise: Promise<void> | null = null;
	private pendingCoverCheckProjectId: string | null = null;
	private pendingCoverClearSaveProjectId: string | null = null;
	private migrationState: MigrationState = {
		isMigrating: false,
		fromVersion: null,
		toVersion: null,
		projectName: null,
	};
	private exportState: ExportState = {
		isExporting: false,
		progress: 0,
		rtf: null,
		result: null,
	};
	private exportCancelRequested = false;

	constructor(private editor: EditorCore) {}

	private async ensureStorageMigrations(): Promise<void> {
		if (this.storageMigrationPromise) {
			await this.storageMigrationPromise;
			return;
		}

		this.storageMigrationPromise = (async () => {
			await runStorageMigrations({
				migrations,
				onProgress: (progress: MigrationProgress) => {
					this.migrationState = progress;
					this.notify();
				},
			});
		})();

		await this.storageMigrationPromise;
	}

	async createNewProject({ name }: { name: string }): Promise<string> {
		this.resetExitCoordination();
		this.settingsDraft = null;
		const mainScene = buildDefaultScene({ name: "Main scene", isMain: true });
		const newProject: TProject = {
			metadata: {
				id: generateUUID(),
				name,
				duration: getProjectDurationFromScenes({ scenes: [mainScene] }),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			scenes: [mainScene],
			currentSceneId: mainScene.id,
			settings: {
				fps: DEFAULT_FPS,
				canvasSize: DEFAULT_CANVAS_SIZE,
				canvasSizeMode: "preset",
				lastCustomCanvasSize: null,
				originalCanvasSize: null,
				background: {
					type: "color",
					color: DEFAULT_BACKGROUND_COLOR,
				},
			},
			version: CURRENT_PROJECT_VERSION,
		};

		this.active = newProject;
		this.notify();

		this.editor.media.clearAllAssets();
		this.editor.scenes.initializeScenes({
			scenes: newProject.scenes,
			currentSceneId: newProject.currentSceneId,
		});

		try {
			await storageService.saveProject({ project: newProject });
			this.updateMetadata(newProject);

			return newProject.metadata.id;
		} catch (error) {
			toast.error("Failed to save new project");
			throw error;
		}
	}

	loadProject({ id }: { id: string }): Promise<void> {
		if (this.pendingLoad?.id === id) return this.pendingLoad.promise;

		// Restoration replaces shared scene and media state. Finish the current
		// restore before starting another, skipping destinations already left.
		const previous = this.pendingLoad?.promise ?? Promise.resolve();
		const restore = () => {
			if (this.pendingLoad?.promise !== promise) {
				throw new DOMException("Project load superseded", "AbortError");
			}
			return this.restoreProject(id);
		};
		const promise: Promise<void> = previous
			.then(restore, restore)
			.finally(() => {
				if (this.pendingLoad?.promise === promise) this.pendingLoad = null;
			});
		this.pendingLoad = { id, promise };
		return promise;
	}

	private async restoreProject(id: string): Promise<void> {
		const previousProjectId = this.active?.metadata.id;
		if (this.pendingTimelineViewState && previousProjectId !== id) {
			this.flushTimelineViewState();
			await this.editor.save.flush();
		}
		this.resetExitCoordination();
		// A load always replaces the presentation scope; never project a
		// previous project's draft onto the incoming document.
		this.settingsDraft = null;
		if (!this.isInitialized) {
			this.isLoading = true;
			this.notify();
		}

		this.editor.save.pause();
		reportProjectLoadingProgress("Checking storage migrations...");
		await startupTimer.measure("restore.storage-migrations", () =>
			this.ensureStorageMigrations(),
		);
		await startupTimer.measure("restore.compositor-drain", () =>
			compositorHost.invalidateAndWait(),
		);
		this.editor.media.clearAllAssets();
		this.editor.scenes.clearScenes();
		// Stale element/transition refs from a previous session resolve
		// against empty tracks; clearSelection is idempotent and cheap.
		this.editor.selection.clearSelection();
		if (previousProjectId) releaseProjectLutAssets(previousProjectId);

		try {
			reportProjectLoadingProgress("Reading project document...");
			const result = await storageService.loadProject({ id });
			if (!result) {
				throw new Error(`Project with id ${id} not found`);
			}

			const project = result.project;
			reportProjectLoadingProgress("Loading LUT assets...");
			await loadProjectLutAssets({ projectId: id }).catch((error) =>
				console.error(`Failed to load LUT assets for project ${id}`, error),
			);

			this.pendingTimelineViewState = null;
			this.active = project;
			this.notify();

			if (project.scenes && project.scenes.length > 0) {
				this.editor.scenes.initializeScenes({
					scenes: project.scenes,
					currentSceneId: project.currentSceneId,
				});
			}

			await startupTimer.measure("restore.media", () =>
				this.editor.media.loadProjectMedia({ projectId: id }),
			);

			const fontFamilies = [
				...new Set(
					(project.scenes ?? []).flatMap((scene) =>
						getElementFontFamilies({ tracks: scene.tracks }),
					),
				),
			];
			if (fontFamilies.length > 0) {
				void loadFonts({ families: fontFamilies })
					.then(() => {
						if (this.active?.metadata.id === id && !this.isExiting) {
							this.editor.renderer.invalidate();
						}
					})
					.catch((error) => {
						console.warn("Failed to preload project fonts:", error);
					});
			}

			const hasTimelineVideo =
				collectTimelineVideoMediaIds(this.editor.scenes.getActiveScene().tracks)
					.size > 0;
			this.pendingCoverCheckProjectId = null;
			this.pendingCoverClearSaveProjectId = null;
			if (hasTimelineVideo) {
				this.pendingCoverCheckProjectId = id;
			} else if (project.metadata.thumbnail) {
				this.active = {
					...this.active,
					metadata: { ...this.active.metadata, thumbnail: undefined },
				};
				this.notify();
				this.pendingCoverClearSaveProjectId = id;
			}

			// Undo history belongs to the newly opened Session. The saved canonical
			// document and final legacy projection are retained independently.
			this.editor.command.clear();

			if (project.agentHistory) {
				try {
					useAgentStore.getState().restoreHistory(project.agentHistory);
				} catch (error) {
					console.error("Failed to restore agent history:", error);
				}
			}

			if (project.timelineViewState?.playheadTime) {
				this.editor.playback.seek({
					time: project.timelineViewState.playheadTime,
				});
			}
		} catch (error) {
			console.error("Failed to load project:", error);
			throw error;
		} finally {
			this.isLoading = false;
			this.notify();
			this.editor.save.resume();
		}
	}

	async refreshProjectCoverIfNeeded(projectId: string): Promise<void> {
		const needsCoverCheck = this.pendingCoverCheckProjectId === projectId;
		const needsClearSave = this.pendingCoverClearSaveProjectId === projectId;
		if (!needsCoverCheck && !needsClearSave) return;
		if (needsCoverCheck) this.pendingCoverCheckProjectId = null;
		if (needsClearSave) this.pendingCoverClearSaveProjectId = null;
		const active = this.active;
		if (!active || active.metadata.id !== projectId || this.isExiting) return;
		if (needsClearSave) {
			try {
				await this.saveCurrentProject();
			} catch (error) {
				console.error("Failed to clear stale project thumbnail:", error);
			}
			return;
		}
		const activeScene = this.editor.scenes.getActiveSceneOrNull();
		if (
			!activeScene ||
			collectTimelineVideoMediaIds(activeScene.tracks).size === 0
		) {
			return;
		}
		if (
			!active.metadata.thumbnail ||
			(await isBlankProjectThumbnail(active.metadata.thumbnail))
		) {
			if (this.active?.metadata.id !== projectId || this.isExiting) return;
			try {
				await this.saveCurrentProject();
			} catch (error) {
				console.error("Failed to generate project thumbnail:", error);
			}
		}
	}

	async saveCurrentProject(): Promise<void> {
		if (!this.active) return;
		const projectAtStart = this.active;
		const scenes = this.editor.scenes.getScenes();
		const agentHistory = useAgentStore.getState().getSerializableHistory();
		let thumbnail = projectAtStart.metadata.thumbnail;
		const canCaptureProjectCover = () =>
			isCurrentProjectSave(projectAtStart, this.active) &&
			!this.editor.playback.getIsPlaying() &&
			!(this.editor.playback.getIsScrubbing?.() ?? false) &&
			!this.editor.renderer.isDegraded;
		if (canCaptureProjectCover()) {
			try {
				const activeScene = this.editor.scenes.getActiveSceneOrNull();
				if (activeScene) {
					const [
						{ CanvasRenderer },
						{ renderProjectCover },
						{ chooseProjectCoverTime },
						{ buildScene },
					] = await Promise.all([
						import("@/services/renderer/canvas-renderer"),
						import("@/services/renderer/project-cover-renderer"),
						import("@/services/renderer/project-cover-time"),
						import("@/services/renderer/scene-builder"),
					]);
					if (canCaptureProjectCover()) {
						const renderer = new CanvasRenderer({
							width: projectAtStart.settings.canvasSize.width,
							height: projectAtStart.settings.canvasSize.height,
							fps: projectAtStart.settings.fps,
						});
						try {
							const scene = buildScene({
								tracks: activeScene.tracks,
								mediaAssets: this.editor.media.getAssets(),
								duration: getProjectDurationFromScenes({ scenes }) || 1,
								canvasSize: projectAtStart.settings.canvasSize,
								background: projectAtStart.settings.background,
								projectId: projectAtStart.metadata.id,
							});
							const renderTime = chooseProjectCoverTime({
								tracks: activeScene.tracks,
								currentTime: this.editor.playback.getCurrentTime(),
								lastFrameTime: this.editor.timeline.getLastFrameTime(),
								fps: projectAtStart.settings.fps,
							});
							const prepared = await renderer.prepareAsync({
								projectCover: true,
								node: scene,
								time: renderTime,
							});
							try {
								if (canCaptureProjectCover()) {
									if (
										!hasRenderableProjectCover({
											tracks: activeScene.tracks,
											time: renderTime,
											resolvedItemCount: prepared.frame.items.length,
											resolvedTextureCount: prepared.textures.length,
										})
									) {
										throw new Error(
											"Project cover frame has no resolved visuals; preserving the previous cover",
										);
									}
									thumbnail = await renderProjectCover({ prepared });
								}
							} finally {
								prepared.release();
							}
						} finally {
							renderer.dispose();
						}
					}
				}
			} catch (error) {
				if (!isCurrentProjectSave(projectAtStart, this.active)) return;
				console.error("Failed to capture project cover during save:", error);
			}
		}
		if (!isCurrentProjectSave(projectAtStart, this.active)) return;
		const session = this.editor.getHeadlessSession();
		const canonical =
			session?.describe().projectId === projectAtStart.metadata.id
				? await session.snapshot()
				: undefined;
		if (!isCurrentProjectSave(projectAtStart, this.active)) return;
		const updatedProject: TProject = {
			...projectAtStart,
			timelineViewState:
				this.pendingTimelineViewState ?? this.active.timelineViewState,
			scenes: this.editor.scenes.getScenes(),
			metadata: {
				...projectAtStart.metadata,
				thumbnail,
				duration: canonical
					? (Math.round(
							(canonical.timeline.durationMicroseconds * TICKS_PER_SECOND) /
								1_000_000,
						) as MediaTime)
					: getProjectDurationFromScenes({ scenes }),
				updatedAt: canonical
					? new Date(canonical.metadata.updatedAtMs)
					: new Date(),
			},
			agentHistory: agentHistory.messages.length > 0 ? agentHistory : undefined,
			commandHistory: undefined,
			// Project the canonical authored selections into the legacy
			// capability mirror; config stays owned by the bundle.
			...(canonical
				? {
						projectSchemaVersion: 2 as const,
						providers: projectProviderLocks(canonical.providers),
						headlessDocumentBundle: normalizeStoredDocumentBundle(
							{ bundleVersion: 1, document: canonical },
							projectAtStart.metadata.id,
						),
					}
				: {}),
		};
		if (!isCurrentProjectSave(projectAtStart, this.active)) return;
		await storageService.saveProject({ project: updatedProject });
		if (!isCurrentProjectSave(projectAtStart, this.active)) return;
		const currentProject = this.active;
		this.active = {
			...currentProject,
			metadata: updatedProject.metadata,
			scenes: updatedProject.scenes,
			agentHistory: updatedProject.agentHistory,
			commandHistory: updatedProject.commandHistory,
			headlessDocumentBundle: updatedProject.headlessDocumentBundle,
			...(updatedProject.providers
				? { providers: updatedProject.providers, projectSchemaVersion: 2 }
				: {}),
		};
		this.updateMetadata(updatedProject);
	}

	async exportProjectFile(includeLocators = true): Promise<void> {
		const projectId = this.active?.metadata.id;
		const session = this.editor.getHeadlessSession();
		if (!projectId || !session || session.describe().projectId !== projectId)
			throw new Error("Project export requires the active Headless Session");
		const [{ pickProjectFileDestination }, { captureProjectFile }] =
			await Promise.all([
				import("@/services/storage/project-file-io"),
				import("@/lib/headless/project-file"),
			]);
		const destination = await pickProjectFileDestination(
			`${this.active?.metadata.name ?? "project"}.rimp`,
		);
		if (!destination) return;
		if (
			this.active?.metadata.id !== projectId ||
			this.editor.getHeadlessSession() !== session
		)
			throw new Error("Project changed while selecting the save destination");
		const text = await captureProjectFile(
			session,
			projectId,
			includeLocators,
			includeLocators ? this.editor.media.getAssets() : [],
		);
		if (
			this.active?.metadata.id !== projectId ||
			this.editor.getHeadlessSession() !== session
		)
			throw new Error("Project changed while capturing media locators");
		await destination.write(text);
	}

	async importProjectFile(text: string): Promise<string> {
		const { importProjectFile } = await import(
			"@/lib/headless/project-file-import"
		);
		const project = importProjectFile(text, generateUUID());
		await this.ensureStorageMigrations();
		await storageService.saveProject({ project });
		const { recoverImportedMedia } = await import(
			"@/lib/headless/media-recovery"
		);
		const document = project.headlessDocumentBundle?.document;
		if (document) {
			await recoverImportedMedia({ document, projectId: project.metadata.id });
		}
		this.updateMetadata(project);
		return project.metadata.id;
	}

	async export({ options }: { options: ExportOptions }): Promise<ExportResult> {
		if (this.exportState.isExporting)
			return { success: false, error: "An export is already running" };
		this.exportCancelRequested = false;
		const rtfTracker = new ExportRtfTracker();
		rtfTracker.record({ completedMicroseconds: 0, status: "queued" });
		this.exportState = {
			isExporting: true,
			progress: 0,
			rtf: null,
			result: null,
		};
		this.notify();
		let result: ExportResult;
		try {
			this.editor.playback.pause();
			result = await this.editor.renderer.exportProject({
				options,
				onProgress: ({
					progress,
					completedMicroseconds,
					totalMicroseconds,
					status,
				}) => {
					const rtf =
						completedMicroseconds !== undefined
							? rtfTracker.record({
									completedMicroseconds,
									totalMicroseconds,
									status,
								})
							: this.exportState.rtf;
					this.exportState = { ...this.exportState, progress, rtf };
					this.notify();
				},
				onCancel: () => this.exportCancelRequested,
			});
		} catch (error) {
			result = {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		this.exportState = {
			isExporting: false,
			progress: this.exportState.progress,
			rtf: this.exportState.rtf,
			result,
		};
		this.notify();
		return result;
	}

	cancelExport(): void {
		this.exportCancelRequested = true;
	}

	clearExportState(): void {
		this.exportState = {
			isExporting: false,
			progress: 0,
			rtf: null,
			result: null,
		};
		this.notify();
	}

	getExportState(): ExportState {
		return this.exportState;
	}

	async loadAllProjects(): Promise<void> {
		if (!this.isInitialized) {
			this.isLoading = true;
			this.notify();
		}

		try {
			await this.ensureStorageMigrations();
			try {
				const metadata = await storageService.loadAllProjectsMetadata();
				this.savedProjects = metadata;
				this.notify();
			} catch (error) {
				console.error("Failed to load projects:", error);
			} finally {
				this.isLoading = false;
				this.isInitialized = true;
				this.notify();
			}
		} catch (error) {
			console.error("Failed to run migrations:", error);
			this.isLoading = false;
			this.isInitialized = true;
			this.notify();
		}
	}

	async deleteProjects({ ids }: { ids: string[] }): Promise<void> {
		const uniqueIds = Array.from(new Set(ids));
		if (uniqueIds.length === 0) return;

		const deletingActiveProject =
			this.active !== null && uniqueIds.includes(this.active.metadata.id);
		if (deletingActiveProject) {
			await this.exitProject();
		}
		try {
			await Promise.all(
				uniqueIds.map((id) =>
					Promise.all([
						storageService.deleteProjectMedia({ projectId: id }),
						storageService.deleteProject({ id }),
					]),
				),
			);

			const idSet = new Set(uniqueIds);
			this.savedProjects = this.savedProjects.filter(
				(project) => !idSet.has(project.id),
			);

			this.notify();
		} catch (error) {
			console.error("Failed to delete projects:", error);
		}
	}

	beginProjectExit(): void {
		if (!this.active || this.isExiting) return;
		this.isExiting = true;
		this.notify();
	}

	private closeProject(): void {
		if (!this.active && !this.isExiting) return;
		const projectId = this.active?.metadata.id;
		this.isExiting = false;
		this.active = null;
		this.pendingTimelineViewState = null;
		this.settingsDraft = null;
		this.notify();
		if (projectId) releaseProjectLutAssets(projectId);
		this.editor.media.clearAllAssets();
		this.editor.scenes.clearScenes();
		this.editor.command.clear();
		releaseCompiledRetimeMappings();
		useAgentStore.getState().clearMessages();
	}

	async renameProject({
		id,
		name,
	}: {
		id: string;
		name: string;
	}): Promise<void> {
		if (this.active?.metadata.id === id) {
			await this.commitProjectTransaction([
				{ op: "project.update-metadata", updates: { title: name } },
			]);
			return;
		}
		try {
			const result = await storageService.loadProject({ id });
			if (!result) {
				toast.error("Project not found", {
					description: "Please try again",
				});
				return;
			}

			const updatedProject = await renameStoredProjectDocument(
				result.project,
				name,
				Date.now(),
			);
			if (this.active?.metadata.id === id)
				throw new Error(
					"Project became active while preparing its stored rename",
				);
			await storageService.saveProject({ project: updatedProject });
			this.updateMetadata(updatedProject);
		} catch (error) {
			console.error("Failed to rename project:", error);
			toast.error("Failed to rename project", {
				description:
					error instanceof Error ? error.message : "Please try again",
			});
		}
	}

	async duplicateProjects({ ids }: { ids: string[] }): Promise<string[]> {
		const uniqueIds = Array.from(new Set(ids));
		if (uniqueIds.length === 0) return [];

		try {
			const getDuplicateBaseName = ({ name }: { name: string }) => {
				const match = name.match(/^\((\d+)\)\s+(.+)$/);
				const number = match ? Number.parseInt(match[1], 10) : null;
				const baseName = match ? match[2] : name;
				return { baseName, number };
			};

			const loadResults = await Promise.all(
				uniqueIds.map(async (projectId) => {
					const result = await storageService.loadProject({ id: projectId });
					return { projectId, project: result?.project ?? null };
				}),
			);

			const missingProjectIds = loadResults
				.filter((result) => !result.project)
				.map((result) => result.projectId);

			if (missingProjectIds.length > 0) {
				toast.error(
					missingProjectIds.length === 1
						? "Project not found"
						: "Projects not found",
					{
						description:
							missingProjectIds.length === 1
								? "Please try again"
								: "Some projects could not be found",
					},
				);
				throw new Error(`Projects not found: ${missingProjectIds.join(", ")}`);
			}

			const projectsToDuplicate = loadResults.flatMap((result) =>
				result.project ? [result.project] : [],
			);

			const maxNumberByBaseName = new Map<string, number>();

			for (const project of this.savedProjects) {
				const { baseName, number } = getDuplicateBaseName({
					name: project.name,
				});

				if (number === null) continue;

				const currentMax = maxNumberByBaseName.get(baseName);
				if (currentMax === undefined || number > currentMax) {
					maxNumberByBaseName.set(baseName, number);
				}
			}

			const nextNumberByBaseName = new Map<string, number>();
			for (const [baseName, maxNumber] of maxNumberByBaseName) {
				nextNumberByBaseName.set(baseName, maxNumber + 1);
			}

			const duplicationPlans = await Promise.all(
				projectsToDuplicate.map(async (project) => {
					const { baseName } = getDuplicateBaseName({
						name: project.metadata.name,
					});
					const nextNumber = nextNumberByBaseName.get(baseName) ?? 1;
					nextNumberByBaseName.set(baseName, nextNumber + 1);

					const newProjectId = generateUUID();
					const timestamp = Date.now();
					const newProject = await forkStoredProjectDocument(project, {
						projectId: newProjectId,
						title: `(${nextNumber}) ${baseName}`,
						createdAtMs: timestamp,
						updatedAtMs: timestamp,
					});

					return {
						newProjectId,
						newProject,
						sourceProjectId: project.metadata.id,
					};
				}),
			);

			await Promise.all(
				duplicationPlans.map(({ newProject }) =>
					storageService.saveProject({ project: newProject }),
				),
			);

			await Promise.all(
				duplicationPlans.map(async ({ sourceProjectId, newProjectId }) => {
					const sourceMediaAssets = await storageService.loadAllMediaAssets({
						projectId: sourceProjectId,
					});

					await Promise.all(
						sourceMediaAssets.map((mediaAsset) =>
							storageService.saveMediaAsset({
								projectId: newProjectId,
								mediaAsset,
							}),
						),
					);
				}),
			);

			for (const { newProject } of duplicationPlans) {
				this.updateMetadata(newProject);
			}

			return duplicationPlans.map((plan) => plan.newProjectId);
		} catch (error) {
			console.error("Failed to duplicate projects:", error);
			toast.error("Failed to duplicate projects", {
				description:
					error instanceof Error ? error.message : "Please try again",
			});
			throw error;
		}
	}

	private async commitProjectTransaction(
		operations: readonly ProjectTransactionOperation[],
		recordHistory = true,
	): Promise<void> {
		const projectId = this.active?.metadata.id;
		const adapter = this.headlessAdapter;
		if (!projectId || !adapter)
			throw new Error("Project edits require an active headless Session");
		const previousSelection = structuredClone(
			this.editor.selection.getSnapshot(),
		);
		const previousSceneId = this.editor.scenes.getActiveSceneOrNull()?.id;
		const current = () =>
			this.headlessAdapter === adapter &&
			this.active?.metadata.id === projectId;
		const result = await adapter.executeProjectTransaction(
			{
				payloadVersion: 1,
				history: recordHistory ? "record" : "none",
				operations: [
					...operations,
					{
						op: "project.update-metadata",
						updates: { updatedAtMs: Date.now() },
					},
				],
			},
			{ isCurrent: current },
		);
		if (!current())
			throw new Error("Project edit Session changed before publication");
		if (result.status === "failed") throw new Error(result.error.message);
		if (result.status === "applied" && recordHistory)
			this.editor.command.pushProjectTransaction(result, {
				previousSelection,
				selectionOverride: this.editor.selection.getSnapshot(),
				previousSceneId,
				sceneId: this.editor.scenes.getActiveSceneOrNull()?.id,
			});
		if (
			result.status === "applied" &&
			!recordHistory &&
			result.history?.redoDepth === 0
		)
			this.editor.command.clearRedo();
	}

	async updateSettings({
		settings,
		pushHistory = true,
	}: {
		settings: Partial<TProjectSettings>;
		pushHistory?: boolean;
	}): Promise<void> {
		if (!this.active) return;
		if (this.settingsDraft) {
			this.settingsDraft.after = { ...this.settingsDraft.after, ...settings };
			this.notify();
			return;
		}
		const updates: ProjectSettingsUpdates = {
			...(settings.fps === undefined
				? {}
				: {
						frameRateNumerator: settings.fps.numerator,
						frameRateDenominator: settings.fps.denominator,
					}),
			...(settings.canvasSize === undefined
				? {}
				: {
						width: settings.canvasSize.width,
						height: settings.canvasSize.height,
					}),
			...(Object.hasOwn(settings, "canvasSizeMode")
				? { canvasSizeMode: settings.canvasSizeMode }
				: {}),
			...(Object.hasOwn(settings, "lastCustomCanvasSize")
				? {
						lastCustomCanvasSize:
							settings.lastCustomCanvasSize == null
								? settings.lastCustomCanvasSize
								: { ...settings.lastCustomCanvasSize },
					}
				: {}),
			...(Object.hasOwn(settings, "originalCanvasSize")
				? {
						originalCanvasSize:
							settings.originalCanvasSize == null
								? settings.originalCanvasSize
								: { ...settings.originalCanvasSize },
					}
				: {}),
			...(settings.background === undefined
				? {}
				: { background: { ...settings.background } }),
			...(Object.hasOwn(settings, "extensions")
				? { extensions: settings.extensions }
				: {}),
		};
		if (Object.keys(updates).length === 0) return;
		await this.commitProjectTransaction(
			[{ op: "project.update-settings", updates }],
			pushHistory,
		);
	}

	async updateSettingsExtension({
		key,
		value,
	}: {
		key: string;
		value: unknown;
	}): Promise<void> {
		const settings = this.active?.settings;
		if (!settings) return;
		const extensions = { ...(settings.extensions ?? {}) };
		if (value === undefined) delete extensions[key];
		else extensions[key] = value;
		await this.updateSettings({ settings: { extensions } });
	}

	beginSettingsDraft(): void {
		if (!this.active) throw new Error("No active project");
		if (this.settingsDraft)
			throw new Error("Project settings draft already active");
		this.settingsDraft = {
			before: this.active.settings,
			after: this.active.settings,
			view: this.active,
			source: this.active,
		};
	}

	getSettingsDraft(): ProjectSettingsDraft | null {
		return this.settingsDraft;
	}

	stageSettingsDraft(settings: TProjectSettings): void {
		if (!this.settingsDraft)
			throw new Error("No project settings draft active");
		this.settingsDraft.after = settings;
		this.notify();
	}

	consumeSettingsDraft(): ProjectSettingsDraft {
		const draft = this.settingsDraft;
		if (!draft) throw new Error("No project settings draft active");
		this.settingsDraft = null;
		return draft;
	}

	async commitSettingsDraft(): Promise<void> {
		const draft = this.consumeSettingsDraft();
		const settings: Partial<TProjectSettings> = {};
		for (const key of Object.keys(draft.after) as (keyof TProjectSettings)[]) {
			if (draft.after[key] !== draft.before[key]) {
				Object.assign(settings, { [key]: draft.after[key] });
			}
		}
		try {
			await this.updateSettings({ settings });
		} finally {
			this.notify();
		}
	}

	discardSettingsDraft(): void {
		if (!this.settingsDraft)
			throw new Error("No project settings draft active");
		this.settingsDraft = null;
		this.notify();
	}

	private headlessAdapter: HeadlessProjectAdapter | null = null;
	private unsubscribeHeadlessSettings: (() => void) | null = null;
	private unsubscribeHeadlessProviders: (() => void) | null = null;
	private unsubscribeHeadlessMetadata: (() => void) | null = null;
	private headlessSettingsFallback: {
		projectId: string;
		settings: TProjectSettings;
	} | null = null;

	attachHeadlessSession(adapter: HeadlessProjectAdapter | null): void {
		if (this.headlessAdapter !== adapter) this.settingsDraft = null;
		this.unsubscribeHeadlessProviders?.();
		this.unsubscribeHeadlessSettings?.();
		this.unsubscribeHeadlessMetadata?.();
		this.unsubscribeHeadlessProviders = null;
		this.unsubscribeHeadlessSettings = null;
		this.unsubscribeHeadlessMetadata = null;
		this.headlessAdapter = adapter;
		this.headlessSettingsFallback = this.active
			? { projectId: this.active.metadata.id, settings: this.active.settings }
			: null;
		if (adapter) {
			this.unsubscribeHeadlessMetadata =
				adapter.subscribeProjectMetadata?.((projection) => {
					if (
						!this.active ||
						this.active.metadata.id !== projection.projectId ||
						this.headlessAdapter !== adapter
					)
						return;
					this.active = {
						...this.active,
						metadata: {
							...this.active.metadata,
							...(projection.title === undefined
								? {}
								: { name: projection.title }),
							...(projection.updatedAtMs === undefined
								? {}
								: { updatedAt: new Date(projection.updatedAtMs) }),
							...(projection.durationMicroseconds === undefined
								? {}
								: {
										duration: Math.round(
											(projection.durationMicroseconds * TICKS_PER_SECOND) /
												1_000_000,
										) as MediaTime,
									}),
						},
					};
					this.editor.save.markDirty();
					this.notify();
				}) ?? null;
			this.unsubscribeHeadlessProviders = adapter.subscribeProviders(
				(providers) => {
					this.reconcileProviderSelections(providers);
				},
			);
			if (adapter.subscribeSettings) {
				this.unsubscribeHeadlessSettings = adapter.subscribeSettings(
					(projection) => {
						this.reconcileHeadlessSettings(projection);
					},
				);
			}
		}
	}

	private reconcileHeadlessSettings(
		projection: HeadlessProjectSettingsProjection,
	): void {
		if (!this.active || this.active.metadata.id !== projection.projectId)
			return;
		const current = this.active.settings;
		if (this.headlessSettingsFallback?.projectId !== this.active.metadata.id) {
			this.headlessSettingsFallback = {
				projectId: this.active.metadata.id,
				settings: current,
			};
		}
		const next: TProjectSettings = {
			...current,
			...(projection.fps ? { fps: projection.fps } : {}),
		};
		if (projection.renderSettings !== undefined) {
			const render = projection.renderSettings;
			const source = render ?? this.headlessSettingsFallback.settings;
			next.canvasSize = render
				? { width: render.width, height: render.height }
				: this.headlessSettingsFallback.settings.canvasSize;
			next.background = source.background as TProjectSettings["background"];
			for (const key of [
				"canvasSizeMode",
				"lastCustomCanvasSize",
				"originalCanvasSize",
				"extensions",
			] as const) {
				delete next[key];
				if (Object.hasOwn(source, key)) {
					Object.assign(next, { [key]: structuredClone(source[key]) });
				}
			}
		}
		if (
			[
				"fps",
				"canvasSize",
				"background",
				"canvasSizeMode",
				"lastCustomCanvasSize",
				"originalCanvasSize",
				"extensions",
			].every(
				(key) =>
					Object.hasOwn(next, key) === Object.hasOwn(current, key) &&
					JSON.stringify(next[key as keyof TProjectSettings]) ===
						JSON.stringify(current[key as keyof TProjectSettings]),
			)
		)
			return;
		this.active = {
			...this.active,
			settings: next,
			metadata: this.active.metadata,
		};
		this.editor.save.markDirty();
		this.notify();
	}

	private reconcileProviderSelections(providers: ProviderSet): void {
		if (!this.active) return;
		// Notifications carry the authored snapshot, not the active lease
		// set: never overwrite saved project pins with fallback identities.
		const nextProviders = projectProviderLocks(providers);
		const current = this.active.providers ?? {};
		const capabilities = new Set([
			...Object.keys(current),
			...Object.keys(nextProviders),
		]);
		for (const capability of capabilities) {
			const before = current[capability];
			const after = nextProviders[capability];
			if (
				before?.providerId === after?.providerId &&
				before?.capabilityVersion === after?.capabilityVersion
			)
				continue;
			// Representation synchronization only: no synthetic revision,
			// timestamp, command, or provider-change event.
			this.active = {
				...this.active,
				projectSchemaVersion: 2,
				providers: nextProviders,
			};
			this.editor.save.markDirty();
			this.notify();
			return;
		}
	}

	updateProviderSelections(
		providers: NonNullable<TProject["providers"]>,
	): void {
		if (!this.active) return;
		const previous = this.active.providers ?? {};
		const next = projectProviderLocks(providers);
		this.active = {
			...this.active,
			projectSchemaVersion: 2,
			providers: next,
			providerConfig: this.active.providerConfig ?? {},
			metadata: { ...this.active.metadata, updatedAt: new Date() },
		};
		this.editor.save.markDirty();
		this.notify();
		this.dispatchProviderCommands(previous, next);
	}

	private dispatchProviderCommands(
		previous: NonNullable<TProject["providers"]>,
		next: NonNullable<TProject["providers"]>,
	): void {
		const adapter = this.headlessAdapter;
		if (!adapter) return;
		const capabilities = new Set([
			...Object.keys(previous),
			...Object.keys(next),
		]);
		for (const capability of capabilities) {
			const beforeId = previous[capability]?.providerId;
			const after = next[capability];
			const afterId = after?.providerId;
			if (beforeId === afterId) continue;
			const promise = afterId
				? adapter.setProvider(capability, {
						providerId: afterId,
						capabilityVersion: after?.capabilityVersion ?? "v1",
					})
				: adapter.clearProvider(capability);
			promise.catch((error) => {
				console.error(
					`[project-manager] headless provider dispatch failed for ${capability}`,
					error,
				);
			});
		}
	}

	async ratchetFpsForImportedMedia({
		importedAssets,
	}: {
		importedAssets: Array<Pick<MediaAsset, "type" | "fps">>;
	}): Promise<FrameRate | null> {
		if (!this.active) return null;

		const nextFps = getRaisedProjectFpsForImportedMedia({
			currentFps: this.active.settings.fps,
			importedAssets,
		});
		if (nextFps === null) return null;

		await this.updateSettings({
			settings: { fps: nextFps },
			pushHistory: false,
		});
		return nextFps;
	}

	async updateThumbnail({ thumbnail }: { thumbnail: string }): Promise<void> {
		if (!this.active) return;

		const updatedProject: TProject = {
			...this.active,
			metadata: { ...this.active.metadata, thumbnail, updatedAt: new Date() },
		};
		this.active = updatedProject;
		this.notify();
		this.updateMetadata(updatedProject);
		this.editor.save.markDirty();
	}

	prepareExit(): Promise<void> {
		if (this.exitPreparationPromise) return this.exitPreparationPromise;
		if (!this.active) return Promise.resolve();
		this.flushTimelineViewState();
		this.beginProjectExit();
		const preparation = (async () => {
			this.editor.media.cancelMediaAssetBackgroundTasks();
			try {
				await this.editor.save.flush();
			} catch (error) {
				console.error("Failed to flush project on exit:", error);
			}
		})();
		this.exitPreparationPromise = preparation;
		return preparation;
	}

	exitProject(): Promise<void> {
		if (this.exitPromise) return this.exitPromise;
		if (!this.active) return Promise.resolve();
		const exit = (async () => {
			await this.prepareExit();
			try {
				await compositorHost.invalidateAndWait();
			} finally {
				this.closeProject();
			}
		})();
		this.exitPromise = exit;
		return exit;
	}

	getFilteredAndSortedProjects({
		searchQuery,
		sortOption,
	}: {
		searchQuery: string;
		sortOption: TProjectSortOption;
	}): TProjectMetadata[] {
		const filteredProjects = this.savedProjects.filter((project) =>
			project.name.toLowerCase().includes(searchQuery.toLowerCase()),
		);
		const [key, order] = sortOption.split("-") as [
			TProjectSortKey,
			"asc" | "desc",
		];
		const sortedProjects = [...filteredProjects].sort((a, b) => {
			const aValue = a[key];
			const bValue = b[key];
			if (order === "asc") {
				if (aValue < bValue) return -1;
				if (aValue > bValue) return 1;
				return 0;
			}
			if (aValue > bValue) return -1;
			if (aValue < bValue) return 1;
			return 0;
		});
		return sortedProjects;
	}

	isInvalidProjectId({ id }: { id: string }): boolean {
		return this.invalidProjectIds.has(id);
	}

	markProjectIdAsInvalid({ id }: { id: string }): void {
		this.invalidProjectIds.add(id);
		this.notify();
	}

	clearInvalidProjectIds(): void {
		this.invalidProjectIds.clear();
		this.notify();
	}

	getActive(): TProject {
		if (!this.active) {
			throw new Error("No active project");
		}
		return this.getActiveView(this.active);
	}

	getIsExiting(): boolean {
		return this.isExiting;
	}

	/**
	 * for agents:
	 * in most cases, the project is guaranteed to be active, in which getActive() should be used instead.
	 * for very rare cases, this function may be used.
	 */
	getActiveOrNull(): TProject | null {
		if (!this.active) return null;
		return this.getActiveView(this.active);
	}

	private getActiveView(active: TProject): TProject {
		const draft = this.settingsDraft;
		if (!draft) return active;
		if (draft.source !== active || draft.view.settings !== draft.after) {
			draft.source = active;
			draft.view = { ...active, settings: draft.after };
		}
		return draft.view;
	}

	getTimelineViewState(): TTimelineViewState {
		return (
			this.pendingTimelineViewState ??
			this.active?.timelineViewState ??
			DEFAULTS.timeline.viewState
		);
	}

	setTimelineViewState({ viewState }: { viewState: TTimelineViewState }): void {
		if (!this.active || this.isExiting) return;
		if (this.editor.playback.getIsPlaying()) {
			// Scroll following can update every frame. Keep it out of project saves.
			this.pendingTimelineViewState = viewState;
			return;
		}
		this.commitTimelineViewState(viewState);
	}

	flushTimelineViewState(): void {
		if (!this.pendingTimelineViewState || !this.active) return;
		this.commitTimelineViewState({
			...this.pendingTimelineViewState,
			playheadTime: this.editor.playback.getCurrentTime(),
		});
	}

	private commitTimelineViewState(viewState: TTimelineViewState): void {
		this.pendingTimelineViewState = null;
		if (!this.active) return;
		const previous = this.active.timelineViewState;
		if (
			previous?.zoomLevel === viewState.zoomLevel &&
			previous.scrollLeft === viewState.scrollLeft &&
			previous.playheadTime === viewState.playheadTime
		)
			return;
		this.active = {
			...this.active,
			timelineViewState: viewState,
		};
		this.editor.save.markDirty();
		this.notify();
	}

	getSavedProjects(): TProjectMetadata[] {
		return this.savedProjects;
	}

	getIsLoading(): boolean {
		return this.isLoading;
	}

	getIsInitialized(): boolean {
		return this.isInitialized;
	}

	getMigrationState(): MigrationState {
		return this.migrationState;
	}

	setActiveProject({ project }: { project: TProject }): void {
		this.resetExitCoordination();
		this.settingsDraft = null;
		this.pendingTimelineViewState = null;
		this.active = project;
		this.notify();
	}

	private resetExitCoordination(): void {
		this.isExiting = false;
		this.exitPromise = null;
		this.exitPreparationPromise = null;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private updateMetadata(project: TProject): void {
		const index = this.savedProjects.findIndex(
			(p) => p.id === project.metadata.id,
		);

		if (index !== -1) {
			this.savedProjects = this.savedProjects.with(index, project.metadata);
		} else {
			this.savedProjects = [project.metadata, ...this.savedProjects];
		}

		this.notify();
	}

	private notify(): void {
		this.listeners.forEach((fn) => {
			fn();
		});
	}
}
