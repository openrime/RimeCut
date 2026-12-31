import type { TProject, TProjectMetadata } from "@/lib/project/types";
import { migratePanoramaScenesJson, parseProjectFileJson } from "rimecut-wasm";
import type { ProjectDocument } from "@rimecut/api/headless";
import {
	hydrateSceneDates,
	projectTimelineScenePayloads,
} from "@/core/managers/headless-project-adapter";
import { needsPanoramaCameraMigration } from "./migrations/panorama-camera";
import {
	migrateProjectProviders,
	normalizeProviderConfigKeys,
	normalizeStoredDocumentBundle,
	projectProviderLocks,
} from "@/lib/project/provider-migration";
import { getProjectDurationFromScenes } from "@/lib/scenes";
import type { MediaAsset } from "@/lib/media/types";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { loadTelemetryMeta } from "@rimecut/media-telemetry";
import { IndexedDBAdapter } from "./indexeddb-adapter";
import { OPFSAdapter } from "./opfs-adapter";
import { mapWithConcurrency } from "@/lib/project/loading-progress";
import {
	type StorageCapacityCheckResult,
	StorageQuotaExceededError,
	evaluateStorageCapacity,
	isStorageQuotaExceededError,
	readStorageQuotaStatus,
} from "./quota";
import type {
	MediaAssetData,
	PixelMaskAssetData,
	LutAssetData,
	StorageConfig,
	SerializedProject,
	SerializedScene,
} from "./types";
import type {
	SavedSoundsData,
	SavedSound,
	SoundEffect,
} from "@/lib/sounds/types";
import {
	migrations,
	runStorageMigrations,
} from "@/services/storage/migrations";
import type { Bookmark, SceneTracks, TScene } from "@/lib/timeline";
import { roundMediaTime } from "@/lib/wasm";

function normalizeBookmarks({ raw }: { raw: unknown }): Bookmark[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.map((item): Bookmark | null => {
			if (typeof item === "number") {
				return { time: roundMediaTime({ time: item }) };
			}
			const obj = item as Record<string, unknown>;
			if (
				typeof obj !== "object" ||
				obj === null ||
				typeof obj.time !== "number"
			) {
				return null;
			}
			return {
				time: roundMediaTime({ time: obj.time }),
				...(typeof obj.note === "string" && { note: obj.note }),
				...(typeof obj.color === "string" && { color: obj.color }),
				...(typeof obj.duration === "number" && {
					duration: roundMediaTime({ time: obj.duration }),
				}),
			};
		})
		.filter((b): b is Bookmark => b !== null);
}

function containsLutReference(value: unknown, assetId: string): boolean {
	if (Array.isArray(value))
		return value.some((entry) => containsLutReference(entry, assetId));
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	if (record.lutAssetId === assetId) return true;
	return Object.values(record).some((entry) =>
		containsLutReference(entry, assetId),
	);
}

function projectReferencesLutAsset(project: unknown, assetId: string): boolean {
	if (typeof project !== "object" || project === null) return false;
	const value = project as Record<string, unknown>;
	return (
		containsLutReference(value.scenes, assetId) ||
		containsLutReference(value.commandHistory, assetId)
	);
}

async function restoreGyroMetadata(
	gyro: Record<string, unknown> | undefined,
	assetId: string,
): Promise<Record<string, unknown> | undefined> {
	if (
		!gyro ||
		typeof gyro !== "object" ||
		(gyro.hasCurrentOrientations !== undefined &&
			gyro.hasStabilizationTargets !== undefined)
	) {
		return gyro;
	}

	try {
		const imuRef =
			typeof gyro.imuDataRef === "string" ? gyro.imuDataRef : assetId;
		const meta = await loadTelemetryMeta(imuRef);
		if (!meta) return gyro;

		return {
			...gyro,
			...(gyro.hasCurrentOrientations === undefined &&
			typeof meta.hasCurrentOrientations === "boolean"
				? { hasCurrentOrientations: meta.hasCurrentOrientations }
				: {}),
			...(gyro.hasStabilizationTargets === undefined &&
			typeof meta.hasStabilizationTargets === "boolean"
				? { hasStabilizationTargets: meta.hasStabilizationTargets }
				: {}),
		};
	} catch {
		// Missing telemetry/cache errors must not block opening project
		return gyro;
	}
}

class StorageService {
	private projectsAdapter: IndexedDBAdapter<SerializedProject>;
	private savedSoundsAdapter: IndexedDBAdapter<SavedSoundsData>;
	private config: StorageConfig;
	private migrationsPromise: Promise<void> | null = null;

	constructor() {
		this.config = {
			projectsDb: "video-editor-projects",
			mediaDb: "video-editor-media",
			savedSoundsDb: "video-editor-saved-sounds",
			version: 1,
		};

		this.projectsAdapter = new IndexedDBAdapter<SerializedProject>(
			this.config.projectsDb,
			"projects",
			this.config.version,
		);

		this.savedSoundsAdapter = new IndexedDBAdapter<SavedSoundsData>(
			this.config.savedSoundsDb,
			"saved-sounds",
			this.config.version,
		);
	}

	private async ensureMigrations(): Promise<void> {
		if (this.migrationsPromise) {
			await this.migrationsPromise;
			return;
		}

		this.migrationsPromise = runStorageMigrations({ migrations }).then(
			() => undefined,
		);
		await this.migrationsPromise;
	}

	/** Read raw metadata only; do not run plugin-dependent restore or migrations. */
	async canDeferEmptyProjectPlugins(id: string): Promise<boolean> {
		try {
			const { isSafeEmptyProject } = await import(
				"@/lib/plugins/empty-project"
			);
			const raw = await this.projectsAdapter.get(id);
			const mediaAdapters = this.getProjectMediaAdapters({ projectId: id });
			const pixelMaskAdapters = this.getProjectPixelMaskAdapters({
				projectId: id,
			});
			const lutAdapters = this.getProjectLutAdapters({ projectId: id });
			const resourceCounts = await Promise.all([
				mediaAdapters.mediaMetadataAdapter.list(),
				mediaAdapters.mediaAssetsAdapter.list(),
				pixelMaskAdapters.pixelMaskMetadataAdapter.list(),
				pixelMaskAdapters.pixelMaskAssetsAdapter.list(),
				lutAdapters.lutMetadataAdapter.list(),
				lutAdapters.lutAssetsAdapter.list(),
			]);
			return isSafeEmptyProject(
				raw,
				resourceCounts.reduce((count, entries) => count + entries.length, 0),
			);
		} catch {
			return false;
		}
	}

	private getProjectMediaAdapters({ projectId }: { projectId: string }) {
		const mediaMetadataAdapter = new IndexedDBAdapter<MediaAssetData>(
			`${this.config.mediaDb}-${projectId}`,
			"media-metadata",
			this.config.version,
		);

		const mediaAssetsAdapter = new OPFSAdapter(`media-files-${projectId}`);

		return { mediaMetadataAdapter, mediaAssetsAdapter };
	}

	private getProjectPixelMaskAdapters({ projectId }: { projectId: string }) {
		const pixelMaskMetadataAdapter = new IndexedDBAdapter<PixelMaskAssetData>(
			`${this.config.mediaDb}-pixelmask-${projectId}`,
			"pixelmask-metadata",
			this.config.version,
		);
		const pixelMaskAssetsAdapter = new OPFSAdapter(
			`pixelmask-files-${projectId}`,
		);

		return { pixelMaskMetadataAdapter, pixelMaskAssetsAdapter };
	}

	private getProjectLutAdapters({ projectId }: { projectId: string }) {
		const lutMetadataAdapter = new IndexedDBAdapter<LutAssetData>(
			`${this.config.mediaDb}-lut-${projectId}`,
			"lut-metadata",
			this.config.version,
		);
		const lutAssetsAdapter = new OPFSAdapter(`lut-files-${projectId}`);
		return { lutMetadataAdapter, lutAssetsAdapter };
	}

	async canStoreFile({
		size,
	}: {
		size: number;
	}): Promise<StorageCapacityCheckResult> {
		const quotaStatus = await readStorageQuotaStatus();
		return evaluateStorageCapacity({
			requiredBytes: size,
			quotaStatus,
		});
	}

	isQuotaExceededError({ error }: { error: unknown }): boolean {
		return isStorageQuotaExceededError({ error });
	}

	private stripAudioBuffers({ tracks }: { tracks: SceneTracks }): SceneTracks {
		return {
			...tracks,
			audio: tracks.audio.map((track) => ({
				...track,
				elements: track.elements.map((element) => {
					const { buffer: _buffer, ...rest } = element;
					return rest;
				}),
			})),
		};
	}

	async saveProject({ project }: { project: TProject }): Promise<void> {
		const duration =
			project.metadata.duration ??
			getProjectDurationFromScenes({ scenes: project.scenes });
		const serializedScenes: SerializedScene[] = project.scenes.map((scene) => ({
			id: scene.id,
			name: scene.name,
			isMain: scene.isMain,
			...(scene.order !== undefined ? { order: scene.order } : {}),
			tracks: this.stripAudioBuffers({ tracks: scene.tracks }),
			bookmarks: scene.bookmarks,
			createdAt: scene.createdAt.toISOString(),
			updatedAt: scene.updatedAt.toISOString(),
		}));

		const bundle = project.headlessDocumentBundle
			? normalizeStoredDocumentBundle(
					project.headlessDocumentBundle,
					project.metadata.id,
				)
			: undefined;
		// The bundle owns canonical configuration; legacy values never override it.
		// Still normalize persisted mirror keys on save. An ambiguous mirror must
		// fail the write rather than silently discard data or reintroduce old IDs.
		const providerState = bundle
			? undefined
			: migrateProjectProviders({
					projectSchemaVersion: project.projectSchemaVersion,
					providers: project.providers,
					providerConfig: project.providerConfig ?? {},
					settings: project.settings,
				});
		const providers = bundle
			? projectProviderLocks(bundle.document.providers)
			: (providerState?.providers ?? {});
		const providerConfig = bundle
			? normalizeProviderConfigKeys(project.providerConfig ?? {})
			: (providerState?.providerConfig ?? {});

		const serializedProject: SerializedProject = {
			metadata: {
				id: project.metadata.id,
				name: project.metadata.name,
				thumbnail: project.metadata.thumbnail,
				duration,
				createdAt: project.metadata.createdAt.toISOString(),
				updatedAt: project.metadata.updatedAt.toISOString(),
			},
			scenes: serializedScenes,
			currentSceneId: project.currentSceneId,
			settings: project.settings,
			projectSchemaVersion: 2,
			providers,
			providerConfig,
			version: project.version,
			timelineViewState: project.timelineViewState,
			agentHistory: project.agentHistory,
			commandHistory: project.commandHistory,
			headlessDocumentBundle: bundle,
		};

		await this.projectsAdapter.set(project.metadata.id, serializedProject);
	}

	async loadProject({
		id,
	}: {
		id: string;
	}): Promise<{ project: TProject } | null> {
		await this.ensureMigrations();
		const serializedProject = await this.projectsAdapter.get(id);

		if (!serializedProject) return null;

		if (
			typeof serializedProject !== "object" ||
			serializedProject === null ||
			typeof serializedProject.metadata !== "object" ||
			serializedProject.metadata === null
		) {
			console.warn(
				"[storage] Skipping malformed project entry (missing metadata):",
				{ id, entry: serializedProject },
			);
			return null;
		}

		let bundle = serializedProject.headlessDocumentBundle
			? normalizeStoredDocumentBundle(
					serializedProject.headlessDocumentBundle,
					serializedProject.metadata.id,
				)
			: undefined;
		let canonicalScenes: TScene[] | undefined;
		let storedScenes = serializedProject.scenes;
		if (bundle && needsPanoramaCameraMigration(bundle.document.scenes)) {
			const document = JSON.parse(
				parseProjectFileJson(JSON.stringify(bundle)),
			) as ProjectDocument;
			bundle = { bundleVersion: bundle.bundleVersion, document };
			canonicalScenes =
				projectTimelineScenePayloads(document).map(hydrateSceneDates);
		} else if (!bundle && needsPanoramaCameraMigration(storedScenes)) {
			const canvasSize = serializedProject.settings?.canvasSize;
			const aspect = canvasSize ? canvasSize.width / canvasSize.height : 16 / 9;
			storedScenes = JSON.parse(
				migratePanoramaScenesJson(JSON.stringify(storedScenes), aspect),
			) as SerializedScene[];
		}
		const scenes =
			canonicalScenes ??
			storedScenes?.map((scene) => ({
				id: scene.id,
				name: scene.name,
				isMain: scene.isMain,
				...(scene.order !== undefined ? { order: scene.order } : {}),
				tracks: scene.tracks,
				bookmarks: normalizeBookmarks({ raw: scene.bookmarks }),
				createdAt: new Date(scene.createdAt),
				updatedAt: new Date(scene.updatedAt),
			})) ??
			[];

		// With a canonical checkpoint its own document is authoritative; a
		// stale/conflicting legacy mirror is retained verbatim as an opaque
		// projection and cannot block the canonical read.
		const providerState = bundle
			? undefined
			: migrateProjectProviders({
					projectSchemaVersion: serializedProject.projectSchemaVersion,
					providers: serializedProject.providers,
					providerConfig: serializedProject.providerConfig ?? {},
					settings: serializedProject.settings,
				});

		const project: TProject = {
			metadata: {
				id: serializedProject.metadata.id,
				name: serializedProject.metadata.name,
				thumbnail: serializedProject.metadata.thumbnail,
				duration: roundMediaTime({
					time:
						serializedProject.metadata.duration ??
						getProjectDurationFromScenes({ scenes }),
				}),
				createdAt: new Date(serializedProject.metadata.createdAt),
				updatedAt: new Date(serializedProject.metadata.updatedAt),
			},
			scenes,
			currentSceneId: serializedProject.currentSceneId || "",
			settings: serializedProject.settings,
			projectSchemaVersion: 2,
			providers: bundle
				? projectProviderLocks(bundle.document.providers)
				: (providerState?.providers ?? {}),
			providerConfig: bundle
				? (serializedProject.providerConfig ?? {})
				: (providerState?.providerConfig ?? {}),
			version: serializedProject.version,
			timelineViewState: serializedProject.timelineViewState,
			agentHistory: serializedProject.agentHistory,
			commandHistory: serializedProject.commandHistory,
			headlessDocumentBundle: bundle,
		};

		return { project };
	}

	async loadAllProjects(): Promise<TProject[]> {
		const projectIds = await this.projectsAdapter.list();
		const projects: TProject[] = [];

		for (const id of projectIds) {
			const result = await this.loadProject({ id });
			if (result?.project) {
				projects.push(result.project);
			}
		}

		return projects.sort(
			(a, b) => b.metadata.updatedAt.getTime() - a.metadata.updatedAt.getTime(),
		);
	}

	async loadAllProjectsMetadata(): Promise<TProjectMetadata[]> {
		await this.ensureMigrations();
		const serializedProjects = await this.projectsAdapter.getAll();

		const metadata: TProjectMetadata[] = [];
		for (const serializedProject of serializedProjects) {
			if (
				typeof serializedProject !== "object" ||
				serializedProject === null ||
				typeof serializedProject.metadata !== "object" ||
				serializedProject.metadata === null
			) {
				console.warn(
					"[storage] Skipping malformed project entry (missing metadata):",
					serializedProject,
				);
				continue;
			}

			metadata.push({
				id: serializedProject.metadata.id,
				name: serializedProject.metadata.name,
				thumbnail: serializedProject.metadata.thumbnail,
				duration: roundMediaTime({
					time:
						serializedProject.metadata.duration ??
						getProjectDurationFromScenes({
							scenes: (serializedProject.scenes ?? []) as unknown as TScene[],
						}),
				}),
				createdAt: new Date(serializedProject.metadata.createdAt),
				updatedAt: new Date(serializedProject.metadata.updatedAt),
			});
		}

		return metadata.sort(
			(a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
		);
	}

	async deleteProject({ id }: { id: string }): Promise<void> {
		await this.projectsAdapter.remove(id);
	}

	async saveMediaAsset({
		projectId,
		mediaAsset,
		metadataOnly = false,
	}: {
		projectId: string;
		mediaAsset: MediaAsset;
		metadataOnly?: boolean;
	}): Promise<void> {
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId });

		const { source, url: _url, ...restMediaAsset } = mediaAsset;
		const file = source.kind === "file" ? source.file : null;

		const metadata: MediaAssetData = {
			...restMediaAsset,
			id: mediaAsset.id,
			name: mediaAsset.name,
			type: mediaAsset.type,
			size: file?.size ?? mediaAsset.size,
			lastModified: file?.lastModified ?? mediaAsset.lastModified,
			...(source.kind !== "file" && { source }),
		};

		try {
			if (file && !metadataOnly)
				await mediaAssetsAdapter.set(mediaAsset.id, file);
			await mediaMetadataAdapter.set(mediaAsset.id, metadata);
		} catch (error) {
			try {
				if (!metadataOnly) await mediaAssetsAdapter.remove(mediaAsset.id);
			} catch {
				// Ignore cleanup failures so the original storage error is preserved.
			}

			if (this.isQuotaExceededError({ error })) {
				throw new StorageQuotaExceededError({
					requiredBytes: file?.size ?? metadata.size,
				});
			}

			throw error;
		}
	}

	/** Capture persisted state without authorizing sources, creating URLs, or enriching metadata. */
	async captureMediaAssetState({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}) {
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId });
		const metadata = await mediaMetadataAdapter.get(id);
		const file = await mediaAssetsAdapter.get(id);
		return { metadata, file };
	}

	/** Restore even metadata whose external source or OPFS bytes are unavailable. */
	async restoreMediaAssetState({
		projectId,
		id,
		state,
	}: {
		projectId: string;
		id: string;
		state: { metadata: MediaAssetData | null; file: File | null };
	}): Promise<void> {
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId });
		const results = await Promise.allSettled([
			state.file
				? mediaAssetsAdapter.set(id, state.file)
				: mediaAssetsAdapter.remove(id),
			state.metadata
				? mediaMetadataAdapter.set(id, state.metadata)
				: mediaMetadataAdapter.remove(id),
		]);
		const errors = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (errors.length)
			throw new AggregateError(errors, "Media storage restoration failed");
	}

	async loadMediaAsset({
		projectId,
		id,
		forWorker = false,
		includeDisplayUrl = true,
		allowUnauthorizedNativeSource = false,
	}: {
		projectId: string;
		id: string;
		/** Skip main-thread-only Tauri IPC (prepareWorkerSource/convertFileSrc). */
		forWorker?: boolean;
		/** Skip URL creation for consumers that only need media bytes. */
		includeDisplayUrl?: boolean;
		/** Allow project restore to keep declined/unapproved native paths visible as offline assets. */
		allowUnauthorizedNativeSource?: boolean;
	}): Promise<MediaAsset | null> {
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId });
		const metadata = await mediaMetadataAdapter.get(id);
		if (!metadata) return null;

		const file =
			metadata.source === undefined ? await mediaAssetsAdapter.get(id) : null;
		if (metadata.source === undefined && !file) return null;

		let url: string | undefined;
		if (file && includeDisplayUrl) {
			if (metadata.type === "image" && (!file.type || file.type === "")) {
				try {
					const text = await file.text();
					if (text.trim().startsWith("<svg")) {
						const svgBlob = new Blob([text], { type: "image/svg+xml" });
						url = URL.createObjectURL(svgBlob);
					} else {
						url = URL.createObjectURL(file);
					}
				} catch {
					url = URL.createObjectURL(file);
				}
			} else {
				url = URL.createObjectURL(file);
			}
		}

		const { source: persistedSource, ...restMetadata } = metadata;
		const source =
			persistedSource ?? (file ? { kind: "file" as const, file } : null);
		if (!source) return null;
		if (persistedSource && !forWorker) {
			if (
				persistedSource.kind === "native-path" ||
				persistedSource.kind === "app-container-path"
			) {
				if (allowUnauthorizedNativeSource) {
					try {
						await mediaInputSourceAdapter.prepareWorkerSource?.(
							persistedSource.path,
						);
					} catch {
						// Declined or unavailable native sources surface as offline
						// assets during project restore instead of vanishing.
					}
				} else {
					await mediaInputSourceAdapter.prepareWorkerSource?.(
						persistedSource.path,
					);
				}
			}
			url = mediaInputSourceAdapter.createDisplayUrl(persistedSource);
		}

		if (restMetadata.gyro !== undefined) {
			restMetadata.gyro = await restoreGyroMetadata(
				restMetadata.gyro,
				metadata.id ?? id,
			);
		}

		return {
			...restMetadata,
			source,
			...(url && { url }),
		};
	}

	async listProjectLocalMediaPaths({
		projectId,
		ids,
	}: {
		projectId: string;
		ids?: readonly string[];
	}): Promise<string[]> {
		try {
			const { mediaMetadataAdapter } = this.getProjectMediaAdapters({
				projectId,
			});
			const mediaIds = ids ? [...ids] : await mediaMetadataAdapter.list();
			const records = await mapWithConcurrency(mediaIds, 8, (id) =>
				mediaMetadataAdapter.get(id).catch(() => null),
			);
			const paths = new Set<string>();
			for (const record of records) {
				const source = record?.source;
				if (
					source &&
					(source.kind === "native-path" ||
						source.kind === "app-container-path") &&
					source.path &&
					!/^(?:recording:|content:|https?:|asset:)/i.test(source.path)
				) {
					paths.add(source.path);
				}
			}
			return [...paths];
		} catch {
			return [];
		}
	}

	async loadAllMediaAssets({
		projectId,
		allowUnauthorizedNativeSource = false,
	}: {
		projectId: string;
		allowUnauthorizedNativeSource?: boolean;
	}): Promise<MediaAsset[]> {
		const { mediaMetadataAdapter } = this.getProjectMediaAdapters({
			projectId,
		});

		const mediaIds = await mediaMetadataAdapter.list();
		const loaded = await mapWithConcurrency(mediaIds, 8, (id) =>
			this.loadMediaAsset({
				projectId,
				id,
				allowUnauthorizedNativeSource,
			}),
		);

		return loaded.filter((item): item is MediaAsset => item !== null);
	}

	async deleteMediaAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<void> {
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId });

		await Promise.all([
			mediaAssetsAdapter.remove(id),
			mediaMetadataAdapter.remove(id),
		]);
	}

	async savePixelMaskAsset({
		projectId,
		pixelMaskAsset,
		file,
	}: {
		projectId: string;
		pixelMaskAsset: PixelMaskAssetData;
		file: File;
	}): Promise<void> {
		const { pixelMaskMetadataAdapter, pixelMaskAssetsAdapter } =
			this.getProjectPixelMaskAdapters({ projectId });

		try {
			await pixelMaskAssetsAdapter.set(pixelMaskAsset.id, file);
			await pixelMaskMetadataAdapter.set(pixelMaskAsset.id, pixelMaskAsset);
		} catch (error) {
			try {
				await pixelMaskAssetsAdapter.remove(pixelMaskAsset.id);
			} catch {
				// Preserve the storage failure when compensating cleanup also fails.
			}
			if (this.isQuotaExceededError({ error })) {
				throw new StorageQuotaExceededError({
					requiredBytes: pixelMaskAsset.byteLength,
				});
			}
			throw error;
		}
	}

	async loadPixelMaskAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<{ metadata: PixelMaskAssetData; file: File } | null> {
		const { pixelMaskMetadataAdapter, pixelMaskAssetsAdapter } =
			this.getProjectPixelMaskAdapters({ projectId });
		const metadata = await pixelMaskMetadataAdapter.get(id);
		if (!metadata) return null;
		const file = await pixelMaskAssetsAdapter.get(id);
		return file ? { metadata, file } : null;
	}

	async deletePixelMaskAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<void> {
		const { pixelMaskMetadataAdapter, pixelMaskAssetsAdapter } =
			this.getProjectPixelMaskAdapters({ projectId });
		await Promise.all([
			pixelMaskAssetsAdapter.remove(id),
			pixelMaskMetadataAdapter.remove(id),
		]);
	}

	async saveLutAsset({
		projectId,
		lutAsset,
		file,
	}: {
		projectId: string;
		lutAsset: LutAssetData;
		file: File;
	}): Promise<void> {
		if (file.size !== lutAsset.byteLength)
			throw new Error("LUT asset byte length does not match its file");
		const { lutMetadataAdapter, lutAssetsAdapter } = this.getProjectLutAdapters(
			{ projectId },
		);
		try {
			await lutAssetsAdapter.set(lutAsset.id, file);
			await lutMetadataAdapter.set(lutAsset.id, lutAsset);
		} catch (error) {
			try {
				await lutAssetsAdapter.remove(lutAsset.id);
			} catch {
				// Preserve the storage failure when compensating cleanup also fails.
			}
			if (this.isQuotaExceededError({ error }))
				throw new StorageQuotaExceededError({
					requiredBytes: lutAsset.byteLength,
				});
			throw error;
		}
	}

	async loadLutAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<{ metadata: LutAssetData; file: File } | null> {
		const { lutMetadataAdapter, lutAssetsAdapter } = this.getProjectLutAdapters(
			{ projectId },
		);
		const metadata = await lutMetadataAdapter.get(id);
		if (!metadata) return null;
		const file = await lutAssetsAdapter.get(id);
		return file ? { metadata, file } : null;
	}

	async loadAllLutAssets({
		projectId,
	}: {
		projectId: string;
	}): Promise<{ metadata: LutAssetData; file: File }[]> {
		const { lutMetadataAdapter, lutAssetsAdapter } = this.getProjectLutAdapters(
			{ projectId },
		);
		const metadata = await lutMetadataAdapter.getAll();
		const assets = await Promise.all(
			metadata.map(async (item) => {
				const file = await lutAssetsAdapter.get(item.id);
				return file ? { metadata: item, file } : null;
			}),
		);
		return assets.filter(
			(asset): asset is NonNullable<typeof asset> => asset !== null,
		);
	}

	async deleteLutAsset({
		projectId,
		id,
		project,
	}: {
		projectId: string;
		id: string;
		project?: TProject;
	}): Promise<void> {
		const persistedProject = await this.projectsAdapter.get(projectId);
		if (
			projectReferencesLutAsset(project, id) ||
			projectReferencesLutAsset(persistedProject, id)
		) {
			throw new Error("Cannot delete a LUT asset referenced by this project");
		}
		const { lutMetadataAdapter, lutAssetsAdapter } = this.getProjectLutAdapters(
			{ projectId },
		);
		await Promise.all([
			lutAssetsAdapter.remove(id),
			lutMetadataAdapter.remove(id),
		]);
	}

	async deleteProjectMedia({
		projectId,
	}: {
		projectId: string;
	}): Promise<void> {
		const { mediaMetadataAdapter, mediaAssetsAdapter } =
			this.getProjectMediaAdapters({ projectId });
		const { pixelMaskMetadataAdapter, pixelMaskAssetsAdapter } =
			this.getProjectPixelMaskAdapters({ projectId });
		const { lutMetadataAdapter, lutAssetsAdapter } = this.getProjectLutAdapters(
			{ projectId },
		);

		await Promise.all([
			mediaMetadataAdapter.clear(),
			mediaAssetsAdapter.clear(),
			pixelMaskMetadataAdapter.clear(),
			pixelMaskAssetsAdapter.clear(),
			lutMetadataAdapter.clear(),
			lutAssetsAdapter.clear(),
		]);
	}

	async clearAllData(): Promise<void> {
		await this.projectsAdapter.clear();
		// project-specific media and timelines cleaned up when projects are deleted
	}

	async getStorageInfo(): Promise<{
		projects: number;
		isOPFSSupported: boolean;
		isIndexedDBSupported: boolean;
	}> {
		const projectIds = await this.projectsAdapter.list();

		return {
			projects: projectIds.length,
			isOPFSSupported: this.isOPFSSupported(),
			isIndexedDBSupported: this.isIndexedDBSupported(),
		};
	}

	async getProjectStorageInfo({ projectId }: { projectId: string }): Promise<{
		mediaItems: number;
	}> {
		const { mediaMetadataAdapter } = this.getProjectMediaAdapters({
			projectId,
		});

		const mediaIds = await mediaMetadataAdapter.list();

		return {
			mediaItems: mediaIds.length,
		};
	}

	async loadSavedSounds(): Promise<SavedSoundsData> {
		try {
			const savedSoundsData = await this.savedSoundsAdapter.get("user-sounds");
			return (
				savedSoundsData || {
					sounds: [],
					lastModified: new Date().toISOString(),
				}
			);
		} catch (error) {
			console.error("Failed to load saved sounds:", error);
			return { sounds: [], lastModified: new Date().toISOString() };
		}
	}

	async saveSoundEffect({
		soundEffect,
	}: {
		soundEffect: SoundEffect;
	}): Promise<void> {
		try {
			const currentData = await this.loadSavedSounds();

			if (currentData.sounds.some((sound) => sound.id === soundEffect.id)) {
				return; // Already saved
			}

			const savedSound: SavedSound = {
				id: soundEffect.id,
				name: soundEffect.name,
				username: soundEffect.username,
				previewUrl: soundEffect.previewUrl,
				downloadUrl: soundEffect.downloadUrl,
				duration: soundEffect.duration,
				tags: soundEffect.tags,
				license: soundEffect.license,
				savedAt: new Date().toISOString(),
			};

			const updatedData: SavedSoundsData = {
				sounds: [...currentData.sounds, savedSound],
				lastModified: new Date().toISOString(),
			};

			await this.savedSoundsAdapter.set("user-sounds", updatedData);
		} catch (error) {
			console.error("Failed to save sound effect:", error);
			throw error;
		}
	}

	async removeSavedSound({ soundId }: { soundId: number }): Promise<void> {
		try {
			const currentData = await this.loadSavedSounds();

			const updatedData: SavedSoundsData = {
				sounds: currentData.sounds.filter((sound) => sound.id !== soundId),
				lastModified: new Date().toISOString(),
			};

			await this.savedSoundsAdapter.set("user-sounds", updatedData);
		} catch (error) {
			console.error("Failed to remove saved sound:", error);
			throw error;
		}
	}

	async isSoundSaved({ soundId }: { soundId: number }): Promise<boolean> {
		try {
			const currentData = await this.loadSavedSounds();
			return currentData.sounds.some((sound) => sound.id === soundId);
		} catch (error) {
			console.error("Failed to check if sound is saved:", error);
			return false;
		}
	}

	async clearSavedSounds(): Promise<void> {
		try {
			await this.savedSoundsAdapter.remove("user-sounds");
		} catch (error) {
			console.error("Failed to clear saved sounds:", error);
			throw error;
		}
	}

	isOPFSSupported(): boolean {
		return OPFSAdapter.isSupported();
	}

	isIndexedDBSupported(): boolean {
		return "indexedDB" in window;
	}

	isFullySupported(): boolean {
		return this.isIndexedDBSupported() && this.isOPFSSupported();
	}
}

export const storageService = new StorageService();
export { StorageService };
