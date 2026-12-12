import { recoverImportedMedia } from "@/lib/headless/media-recovery";
import { create } from "zustand";
import type { TProjectMetadata } from "@/lib/project/types";
import { storageService } from "@/services/storage/service";
import { generateUUID } from "@/utils/id";
import { buildDefaultScene, getProjectDurationFromScenes } from "@/lib/scenes";
import { DEFAULT_BACKGROUND_COLOR } from "@/lib/background/color";
import { DEFAULT_CANVAS_SIZE } from "@/lib/canvas/sizes";
import { DEFAULT_FPS } from "@/lib/fps/defaults";
import { CURRENT_PROJECT_VERSION } from "@/services/storage/migrations";
import type { TProject } from "@/lib/project/types";
import type { MigrationProgress } from "@/services/storage/migrations/runner";
import {
	migrations,
	runStorageMigrations,
} from "@/services/storage/migrations";
import { toast } from "sonner";
import {
	renameStoredProjectDocument,
	forkStoredProjectDocument,
} from "@/lib/headless/project-document-bundle";

import { importProjectFile as parseImportedProjectFile } from "@/lib/headless/project-file-import";

export interface MigrationState {
	isMigrating: boolean;
	fromVersion: number | null;
	toVersion: number | null;
	projectName: string | null;
}

interface ProjectsDataState {
	projects: TProjectMetadata[];
	isLoading: boolean;
	isInitialized: boolean;
	migrationState: MigrationState;
	loadAllProjects: () => Promise<void>;
	createNewProject: (args: { name: string }) => Promise<string>;
	importProjectFile: (args: {
		text: string;
	}) => Promise<{ id: string; hasLocators: boolean }>;
	deleteProjects: (args: { ids: string[] }) => Promise<void>;
	duplicateProjects: (args: { ids: string[] }) => Promise<string[]>;
	renameProject: (args: { id: string; name: string }) => Promise<void>;
}

export function shouldLoadProjects({
	isInitialized,
	visibilityState,
}: {
	isInitialized: boolean;
	visibilityState: DocumentVisibilityState;
}): boolean {
	return visibilityState !== "hidden" || !isInitialized;
}

let migrationPromise: Promise<void> | null = null;

async function ensureMigrations(
	onProgress?: (progress: MigrationProgress) => void,
): Promise<void> {
	if (migrationPromise) {
		await migrationPromise;
		return;
	}
	migrationPromise = runStorageMigrations({ migrations, onProgress }).then(
		() => undefined,
	);
	await migrationPromise;
}

export const useProjectsData = create<ProjectsDataState>()((set, get) => ({
	projects: [],
	isLoading: true,
	isInitialized: false,
	migrationState: {
		isMigrating: false,
		fromVersion: null,
		toVersion: null,
		projectName: null,
	},

	loadAllProjects: async () => {
		set({ isLoading: true });

		try {
			await ensureMigrations((progress) => {
				set({ migrationState: progress });
			});
			const metadata = await storageService.loadAllProjectsMetadata();
			set({ projects: metadata });
		} catch (error) {
			console.error("Failed to load projects:", error);
		} finally {
			set({
				isLoading: false,
				isInitialized: true,
				migrationState: {
					isMigrating: false,
					fromVersion: null,
					toVersion: null,
					projectName: null,
				},
			});
		}
	},

	createNewProject: async ({ name }) => {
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

		await storageService.saveProject({ project: newProject });
		set((state) => ({
			projects: [newProject.metadata, ...state.projects],
		}));
		return newProject.metadata.id;
	},

	importProjectFile: async ({ text }) => {
		const project = parseImportedProjectFile(text, generateUUID());
		const hasLocators = (
			project.headlessDocumentBundle?.document.media ?? []
		).some((media) => !!media.source?.locator);
		await storageService.saveProject({ project });
		const document = project.headlessDocumentBundle?.document;
		if (document) {
			await recoverImportedMedia({ document, projectId: project.metadata.id });
		}
		set((state) => ({
			projects: [project.metadata, ...state.projects],
		}));
		return { id: project.metadata.id, hasLocators };
	},

	deleteProjects: async ({ ids }) => {
		const uniqueIds = Array.from(new Set(ids));
		if (uniqueIds.length === 0) return;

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
			set((state) => ({
				projects: state.projects.filter((p) => !idSet.has(p.id)),
			}));
		} catch (error) {
			console.error("Failed to delete projects:", error);
		}
	},

	duplicateProjects: async ({ ids }) => {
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

			const missing = loadResults.filter((r) => !r.project);
			if (missing.length > 0) {
				toast.error("Project not found");
				throw new Error(
					`Projects not found: ${missing.map((r) => r.projectId).join(", ")}`,
				);
			}

			const projectsToDuplicate = loadResults.flatMap((r) =>
				r.project ? [r.project] : [],
			);

			const { projects: currentProjects } = get();
			const maxNumberByBaseName = new Map<string, number>();
			for (const project of currentProjects) {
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

			const plans = await Promise.all(
				projectsToDuplicate.map(async (project) => {
					const { baseName } = getDuplicateBaseName({
						name: project.metadata.name,
					});
					const nextNumber = nextNumberByBaseName.get(baseName) ?? 1;
					nextNumberByBaseName.set(baseName, nextNumber + 1);

					const timestamp = Date.now();
					const newProject = await forkStoredProjectDocument(project, {
						projectId: generateUUID(),
						title: `(${nextNumber}) ${baseName}`,
						createdAtMs: timestamp,
						updatedAtMs: timestamp,
					});

					return { newProject, sourceProjectId: project.metadata.id };
				}),
			);

			await Promise.all(
				plans.map(({ newProject }) =>
					storageService.saveProject({ project: newProject }),
				),
			);

			await Promise.all(
				plans.map(async ({ sourceProjectId, newProject }) => {
					const sourceMediaAssets = await storageService.loadAllMediaAssets({
						projectId: sourceProjectId,
					});
					await Promise.all(
						sourceMediaAssets.map((mediaAsset) =>
							storageService.saveMediaAsset({
								projectId: newProject.metadata.id,
								mediaAsset,
							}),
						),
					);
					const sourceLuts = await storageService.loadAllLutAssets({
						projectId: sourceProjectId,
					});
					await Promise.all(
						sourceLuts.map(({ metadata, file }) =>
							storageService.saveLutAsset({
								projectId: newProject.metadata.id,
								lutAsset: metadata,
								file,
							}),
						),
					);
				}),
			);

			set((state) => ({
				projects: [
					...plans.map((p) => p.newProject.metadata),
					...state.projects,
				],
			}));

			return plans.map((p) => p.newProject.metadata.id);
		} catch (error) {
			console.error("Failed to duplicate projects:", error);
			toast.error("Failed to duplicate projects");
			throw error;
		}
	},

	renameProject: async ({ id, name }) => {
		try {
			const result = await storageService.loadProject({ id });
			if (!result) {
				toast.error("Project not found");
				return;
			}

			const updatedProject = await renameStoredProjectDocument(
				result.project,
				name,
				Date.now(),
			);
			await storageService.saveProject({ project: updatedProject });

			set((state) => ({
				projects: state.projects.map((p) =>
					p.id === id ? updatedProject.metadata : p,
				),
			}));
		} catch (error) {
			console.error("Failed to rename project:", error);
			toast.error("Failed to rename project");
		}
	},
}));
