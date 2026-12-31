import {
	ensureAssetAudioMetadata,
	mediaAssetLacksAudioMeta,
} from "@/lib/media/audio-metadata-probe";
import type { MediaRejectionItem } from "@/stores/media-admission-store";
import { mediaAssetToProjectSource } from "@/lib/headless/media-source-adapter";
import type { EditorCore } from "@/core";
import { toast } from "sonner";
import type { EditorSelectionSnapshot } from "@/lib/selection/editor-selection";
import type { MediaAsset } from "@/lib/media/types";
import { storageService } from "@/services/storage/service";
import { authorizeProjectMediaLocator } from "@/services/storage/project-file-io";
import { generateUUID } from "@/utils/id";
import { waveformCache } from "@/services/waveform-cache/service";
import { thumbnailStripCache } from "@/services/thumbnail-cache/service";
import { videoCache } from "@/services/video-cache/service";
import { buildWaveformSourceKey } from "@/lib/media/waveform-summary";
import {
	discardMediaAssetBackgroundTask,
	MediaAssetBackgroundTaskController,
	type MediaAssetBackgroundPatch,
} from "@/lib/media/background-processing";
import type {
	HeadlessProjectAdapter,
	MediaResourceTransition,
	PreparedMediaResourceTransition,
} from "./headless-project-adapter";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { mediaAssetToDescriptor } from "@/lib/headless/media-source-adapter";
import { portableMediaMetadata } from "@/lib/headless/portable-media-metadata";
import { initializeVideoFrameTimes } from "@rimecut/media-telemetry";
import {
	releaseAllGyroSessions,
	releaseGyroSession,
} from "@rimecut/plugin-gyro-stabilizer/runtime";
import { checkMediaAdmission } from "@/lib/media/media-admission";
import { restoreMediaAssetBackgroundTasks } from "@/lib/media/processing";
import {
	formatLoadingItemLabel,
	mapWithConcurrency,
	reportProjectLoadingProgress,
} from "@/lib/project/loading-progress";
import { registerVideoPosterBackgroundTask } from "@/lib/media/video-poster";
import { useMediaAdmissionStore } from "@/stores/media-admission-store";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import type {
	ProjectCommandResult,
	ProjectMediaRef,
	ProjectTransactionOperation,
} from "@rimecut/api/headless";

type AppliedProjectCommand = Extract<
	ProjectCommandResult,
	{ status: "applied" }
>;

export class MediaManager {
	private assets: MediaAsset[] = [];
	/** Persisted project assets whose external source is currently missing on disk. */
	private offlineAssets: MediaAsset[] = [];
	/** Every host-owned resource, including media currently inactive in Session history. */
	private readonly archiveMap = new Map<string, MediaAsset>();
	/** Runtime handles acquired before coordinator attachment are already open. */
	private openMediaIds = new Set<string>();
	private readonly pendingImports = new Set<string>();
	private isLoading = false;
	private listeners = new Set<() => void>();
	private readonly backgroundTasks = new MediaAssetBackgroundTaskController();
	private readonly sessionReadyListeners = new Set<() => void>();
	private backgroundTaskGeneration = 0;
	private backgroundRestoreController = new AbortController();
	private backgroundPatchTail = Promise.resolve();
	private headlessAdapter: HeadlessProjectAdapter | null = null;
	private unregisterMediaResources: (() => void) | null = null;
	private sessionGeneration = 0;

	constructor(private editor: EditorCore) {}

	private normalizeAsset(asset: MediaAsset): MediaAsset {
		const contributions = injectionDispatcher.dispatch("media.normalizeAsset", {
			asset: asset as Record<string, unknown>,
		});
		let current = asset;
		for (const patch of contributions) {
			if (patch) current = { ...current, ...patch } as MediaAsset;
		}
		return current;
	}

	attachHeadlessSession(adapter: HeadlessProjectAdapter | null): void {
		this.unregisterMediaResources?.();
		this.unregisterMediaResources = null;
		this.headlessAdapter = adapter;
		const generation = ++this.sessionGeneration;
		this.openMediaIds = new Set(this.assets.map((asset) => asset.id));
		const openIds = this.openMediaIds;
		if (!adapter?.registerMediaResources) return;
		const coordinator = {
			prepare: (plan: MediaResourceTransition) =>
				this.prepareMediaResources({ plan, adapter, generation, openIds }),
		};
		this.unregisterMediaResources = adapter.registerMediaResources(coordinator);
		// EditorCore binds the thumbnail Worker before attaching this adapter.
		// Only now can restored poster tasks open their independent streams.
		for (const ready of this.sessionReadyListeners) ready();
		// Background stages can finish while the Session's initial descriptors are opening.
		const projectId = this.editor.project.getActiveOrNull?.()?.metadata.id;
		if (projectId && adapter.updateMediaMetadata) {
			const synchronize = this.backgroundPatchTail.then(async () => {
				await initializeVideoFrameTimes();
				for (const asset of this.assets) {
					if (!this.isCurrent({ projectId, adapter, generation })) return;
					await adapter.updateMediaMetadata?.(
						asset.id,
						portableMediaMetadata(asset),
					);
				}
			});
			this.backgroundPatchTail = synchronize.catch((error) =>
				console.warn(
					"[media-import] Session metadata synchronization failed",
					error,
				),
			);
		}
	}

	private isCurrent({
		projectId,
		adapter,
		generation,
		isCurrent,
	}: {
		projectId: string;
		adapter: HeadlessProjectAdapter;
		generation: number;
		isCurrent?: () => boolean;
	}): boolean {
		return (
			this.headlessAdapter === adapter &&
			this.sessionGeneration === generation &&
			this.editor.project.getActiveOrNull?.()?.metadata.id === projectId &&
			(isCurrent?.() ?? true)
		);
	}

	private async admitAsset(asset: MediaAsset): Promise<boolean> {
		const admission = await checkMediaAdmission(asset.source);
		if (admission.admitted) return true;
		if (admission.rejection) {
			useMediaAdmissionStore.getState().showRejections([admission.rejection]);
		}
		return false;
	}

	private async assetForId({
		projectId,
		mediaId,
		ensureCurrent,
	}: {
		projectId: string;
		mediaId: string;
		ensureCurrent: () => void;
	}): Promise<MediaAsset> {
		const archived = this.archiveMap.get(mediaId);
		if (archived) return archived;
		const loaded = await storageService.loadMediaAsset({
			projectId,
			id: mediaId,
		});
		ensureCurrent();
		if (!loaded) throw new Error(`Media resource ${mediaId} is unavailable`);
		if (!(await this.admitAsset(loaded))) {
			throw new Error(`Media resource ${mediaId} failed admission`);
		}
		ensureCurrent();
		const normalized = this.normalizeAsset(loaded);
		this.archiveMap.set(mediaId, normalized);
		return normalized;
	}

	private async workerLocator(asset: MediaAsset): Promise<string | undefined> {
		return asset.source.kind === "native-path" ||
			asset.source.kind === "app-container-path"
			? mediaInputSourceAdapter.prepareWorkerSource?.(asset.source.path)
			: undefined;
	}

	private async openResource({
		projectId,
		asset,
		adapter,
		openIds,
	}: {
		projectId: string;
		asset: MediaAsset;
		adapter: HeadlessProjectAdapter;
		openIds: Set<string>;
	}): Promise<void> {
		if (openIds.has(asset.id)) return;
		if (!adapter.openMedia)
			throw new Error("Media Session cannot open source resources");
		await initializeVideoFrameTimes();
		const locator = await this.workerLocator(asset);
		await adapter.openMedia(mediaAssetToDescriptor(projectId, asset, locator));
		openIds.add(asset.id);
	}

	private async prepareMediaResources({
		plan,
		adapter,
		generation,
		openIds,
	}: {
		plan: MediaResourceTransition;
		adapter: HeadlessProjectAdapter;
		generation: number;
		openIds: Set<string>;
	}): Promise<PreparedMediaResourceTransition> {
		const projectId = this.editor.project.getActiveOrNull?.()?.metadata.id;
		if (!projectId || !this.isCurrent({ projectId, adapter, generation })) {
			throw new Error("Media resource Session changed before preparation");
		}
		const opened: MediaAsset[] = [];
		const closed: MediaAsset[] = [];
		const ensureCurrent = () => {
			if (!this.isCurrent({ projectId, adapter, generation })) {
				throw new Error("Media resource Session changed during preparation");
			}
		};
		try {
			for (const mediaId of plan.addedIds) {
				ensureCurrent();
				const asset = await this.assetForId({
					projectId,
					mediaId,
					ensureCurrent,
				});
				ensureCurrent();
				if (
					asset.source.kind !== "file" &&
					mediaInputSourceAdapter.isSourceAvailable &&
					!(await mediaInputSourceAdapter.isSourceAvailable(asset.source))
				) {
					ensureCurrent();
					if (!this.offlineAssets.some((item) => item.id === asset.id)) {
						this.offlineAssets = [...this.offlineAssets, asset];
					}
					continue;
				}
				ensureCurrent();
				const wasOpen = openIds.has(mediaId);
				await this.openResource({ projectId, asset, adapter, openIds });
				if (!wasOpen && openIds.has(mediaId)) opened.push(asset);
				ensureCurrent();
			}
			for (const mediaId of plan.removedIds) {
				ensureCurrent();
				if (!openIds.has(mediaId)) continue;
				if (!adapter.closeMedia)
					throw new Error("Media Session cannot close source resources");
				const asset = await this.assetForId({
					projectId,
					mediaId,
					ensureCurrent,
				});
				ensureCurrent();
				await adapter.closeMedia(mediaId);
				openIds.delete(mediaId);
				closed.push(asset);
				ensureCurrent();
			}
		} catch (error) {
			try {
				await this.rollbackResources({
					projectId,
					adapter,
					opened,
					closed,
					openIds,
				});
			} catch (rollbackError) {
				throw new AggregateError(
					[error, rollbackError],
					"Media preparation and rollback failed",
				);
			}
			throw error;
		}
		return {
			commit: (target) => {
				if (this.isCurrent({ projectId, adapter, generation })) {
					this.commitMediaResources({ target, plan });
				}
			},
			rollback: () =>
				this.rollbackResources({ projectId, adapter, opened, closed, openIds }),
		};
	}

	private async rollbackResources({
		projectId,
		adapter,
		opened,
		closed,
		openIds,
	}: {
		projectId: string;
		adapter: HeadlessProjectAdapter;
		opened: readonly MediaAsset[];
		closed: readonly MediaAsset[];
		openIds: Set<string>;
	}): Promise<void> {
		const errors: unknown[] = [];
		for (const asset of closed.toReversed()) {
			try {
				await this.openResource({ projectId, asset, adapter, openIds });
			} catch (error) {
				errors.push(error);
			}
		}
		for (const asset of opened.toReversed()) {
			try {
				if (adapter.closeMedia) await adapter.closeMedia(asset.id);
				openIds.delete(asset.id);
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 0) {
			throw new AggregateError(
				errors,
				"Media resource rollback was incomplete",
			);
		}
	}

	private displayAsset(asset: MediaAsset): MediaAsset {
		if (asset.url || asset.source.kind !== "file") return asset;
		try {
			const displayed = {
				...asset,
				url: mediaInputSourceAdapter.createDisplayUrl(asset.source),
			};
			this.archiveMap.set(asset.id, displayed);
			return displayed;
		} catch (error) {
			console.error(
				`Failed to recreate media display URL for ${asset.id}`,
				error,
			);
			return asset;
		}
	}

	private clearRuntimeCaches(asset: MediaAsset): void {
		try {
			releaseGyroSession(asset.id);
		} catch (error) {
			console.error(`Failed to release gyro session for ${asset.id}`, error);
		}
		try {
			videoCache.clearVideo({ mediaId: asset.id });
		} catch (error) {
			console.error(`Failed to clear video cache for ${asset.id}`, error);
		}
		try {
			waveformCache.clearSource({
				sourceKey: buildWaveformSourceKey({ kind: "media", id: asset.id }),
			});
		} catch (error) {
			console.error(`Failed to clear waveform cache for ${asset.id}`, error);
		}
		try {
			thumbnailStripCache.clearSource({ mediaId: asset.id });
		} catch (error) {
			console.error(`Failed to clear thumbnail cache for ${asset.id}`, error);
		}
	}

	private commitMediaResources({
		target,
		plan,
	}: {
		target: readonly ProjectMediaRef[];
		plan: MediaResourceTransition;
	}): void {
		const targetIds = new Set(target.map((media) => media.mediaId));
		for (const mediaId of plan.removedIds) {
			if (targetIds.has(mediaId)) continue;
			const asset = this.archiveMap.get(mediaId);
			if (!asset) continue;
			// Keep the archive and its recoverable URL/bytes for Session undo.
			this.clearRuntimeCaches(asset);
		}
		const visible: MediaAsset[] = [];
		for (const media of target) {
			const asset = this.archiveMap.get(media.mediaId);
			if (!asset) {
				if (!this.offlineAssets.some((item) => item.id === media.mediaId)) {
					console.error(
						`Canonical media ${media.mediaId} has no host resource`,
					);
				}
				continue;
			}
			if (
				!this.openMediaIds.has(media.mediaId) &&
				this.offlineAssets.some((item) => item.id === media.mediaId)
			) {
				continue;
			}
			visible.push(this.displayAsset(asset));
		}
		this.offlineAssets = this.offlineAssets.filter(
			(asset) =>
				targetIds.has(asset.id) &&
				!visible.some((online) => online.id === asset.id),
		);
		this.assets = visible;
		// Media resources (incl. native-path allow-listing in Tauri hosts)
		// are committed here — retry any audio metadata probe that failed
		// at import time because the source was not yet readable.
		this.kickAudioMetadataProbes(visible);
		try {
			this.backgroundTasks.reconcile({
				activeAssetIds: new Set(visible.map((asset) => asset.id)),
			});
		} catch (error) {
			console.error("Failed to reconcile media background tasks", error);
		}
		try {
			this.editor.save.markDirty();
		} catch (error) {
			console.error("Failed to mark media project dirty", error);
		}
		try {
			this.notify();
		} catch (error) {
			console.error("Failed to notify media subscribers", error);
		}
	}

	async importMediaWithOperations({
		projectId,
		assets,
		operations,
		isCurrent,
		selection,
	}: {
		projectId: string;
		assets: readonly MediaAsset[];
		operations: readonly ProjectTransactionOperation[];
		isCurrent?: () => boolean;
		selection?: {
			previousSelection: EditorSelectionSnapshot;
			selectionOverride:
				| EditorSelectionSnapshot
				| ((result: AppliedProjectCommand) => EditorSelectionSnapshot);
			previousSceneId?: string;
			sceneId?: string;
		};
	}): Promise<{
		assets: readonly MediaAsset[];
		result: AppliedProjectCommand;
	}> {
		await initializeVideoFrameTimes();
		if (assets.length === 0) {
			throw new Error("Media import requires at least one asset");
		}
		const adapter = this.headlessAdapter;
		const generation = this.sessionGeneration;
		if (
			!adapter ||
			!adapter.registerMediaResources ||
			!this.isCurrent({ projectId, adapter, generation, isCurrent })
		) {
			throw new Error("Media edits require an active headless Session");
		}

		const normalizedAssets = assets.map((asset) =>
			this.normalizeAsset({
				...asset,
				id: asset.id || generateUUID(),
			}),
		);
		const ids = normalizedAssets.map((asset) => asset.id);
		if (new Set(ids).size !== ids.length) {
			throw new Error("Media import contains duplicate resource IDs");
		}
		for (const asset of normalizedAssets) {
			if (!(await this.admitAsset(asset))) {
				throw new Error(`Media asset ${asset.name} failed admission`);
			}
		}
		if (!this.isCurrent({ projectId, adapter, generation, isCurrent })) {
			throw new Error("Media edit Session changed during admission");
		}

		const importKeys = ids.map((id) => JSON.stringify([projectId, id]));
		if (
			importKeys.some((key) => this.pendingImports.has(key)) ||
			normalizedAssets.some((asset) => this.archiveMap.has(asset.id))
		) {
			throw new Error("Media resource already exists in this Session");
		}
		// Reserve every ID before any fallible storage operation. The
		// project-scoped key also prevents an old Session from racing a
		// replacement Session with the same resource ID.
		for (const key of importKeys) this.pendingImports.add(key);

		const savedIds: string[] = [];
		let committed = false;
		try {
			for (const asset of normalizedAssets) {
				const existing = await storageService.loadMediaAsset({
					projectId,
					id: asset.id,
				});
				if (!this.isCurrent({ projectId, adapter, generation, isCurrent })) {
					throw new Error(
						"Media edit Session changed during storage preparation",
					);
				}
				if (existing || this.archiveMap.has(asset.id)) {
					throw new Error(
						`Media resource ${asset.id} already exists in storage`,
					);
				}
			}

			for (const asset of normalizedAssets) {
				// A rejected write may have persisted bytes before surfacing.
				savedIds.push(asset.id);
				await storageService.saveMediaAsset({
					projectId,
					mediaAsset: asset,
				});
				if (!this.isCurrent({ projectId, adapter, generation, isCurrent })) {
					throw new Error(
						"Media edit Session changed during storage preparation",
					);
				}
				this.archiveMap.set(asset.id, asset);
			}
			if (!this.isCurrent({ projectId, adapter, generation, isCurrent })) {
				throw new Error("Media edit Session changed before dispatch");
			}

			const result = await adapter.executeProjectTransaction(
				{
					payloadVersion: 2,
					history: "record",
					operations: [
						...normalizedAssets.map((asset) => ({
							op: "media.import" as const,
							media: {
								mediaId: asset.id,
								descriptorVersion: 1,
								source: mediaAssetToProjectSource(projectId, asset),
								metadata: portableMediaMetadata(asset),
							},
						})),
						...operations,
					],
				},
				{
					isCurrent: () =>
						this.isCurrent({ projectId, adapter, generation, isCurrent }),
				},
			);
			if (result.status === "failed") throw new Error(result.error.message);
			if (result.status === "unchanged") {
				throw new Error("Media import was unchanged");
			}
			committed = true;
			// Probe audio channel metadata immediately so plugin gates
			// (e.g. panorama spatial audio) work without waiting for
			// playback to initialise the AudioContext.
			this.kickAudioMetadataProbes(normalizedAssets);
			if (this.isCurrent({ projectId, adapter, generation })) {
				let resolvedSelection: EditorSelectionSnapshot | undefined;
				if (selection) {
					try {
						resolvedSelection =
							typeof selection.selectionOverride === "function"
								? selection.selectionOverride(result)
								: selection.selectionOverride;
					} catch (error) {
						console.error(
							"Failed to resolve media transaction selection",
							error,
						);
						resolvedSelection = selection.previousSelection;
					}
				}
				try {
					this.editor.command.pushProjectTransaction(
						result,
						selection && {
							...selection,
							selectionOverride:
								resolvedSelection ?? selection.previousSelection,
						},
					);
				} catch (error) {
					console.error("Failed to publish media transaction history", error);
				}
			}
			return {
				assets: normalizedAssets.map(
					(asset) => this.archiveMap.get(asset.id) ?? asset,
				),
				result,
			};
		} catch (error) {
			if (!committed) {
				const cleanupErrors: unknown[] = [];
				for (const id of savedIds.toReversed()) {
					const staged = normalizedAssets.find((asset) => asset.id === id);
					if (this.archiveMap.get(id) === staged) this.archiveMap.delete(id);
					try {
						await storageService.deleteMediaAsset({ projectId, id });
					} catch (cleanupError) {
						cleanupErrors.push(cleanupError);
					}
				}
				if (cleanupErrors.length > 0) {
					throw new AggregateError(
						[error, ...cleanupErrors],
						"Media import cleanup failed",
					);
				}
			}
			throw error;
		} finally {
			for (const key of importKeys) this.pendingImports.delete(key);
		}
	}

	async addMediaAsset({
		projectId,
		asset,
	}: {
		projectId: string;
		asset: MediaAsset;
	}): Promise<MediaAsset | null> {
		const generation = this.backgroundTaskGeneration;
		try {
			const imported = await this.importMediaWithOperations({
				projectId,
				assets: [asset],
				operations: [],
				isCurrent: () => generation === this.backgroundTaskGeneration,
			});
			if (generation !== this.backgroundTaskGeneration) {
				throw new Error("Media import was cancelled");
			}
			const importedAsset = imported.assets[0];
			if (!importedAsset) return null;
			this.startMediaAssetBackgroundTask({
				projectId,
				sourceAsset: asset,
				targetAssetId: importedAsset.id,
			});
			return importedAsset;
		} catch (error) {
			discardMediaAssetBackgroundTask({ asset });
			console.error("Failed to save media asset:", error);
			if (storageService.isQuotaExceededError({ error })) {
				toast.error("Not enough browser storage", {
					description: error instanceof Error ? error.message : undefined,
				});
			}
			return null;
		}
	}

	private didGyroTelemetryChange(
		previous: MediaAsset | undefined,
		next: MediaAsset,
	): boolean {
		if (!previous) return false;
		return (
			previous.telemetryStatus !== next.telemetryStatus ||
			previous.telemetryFingerprint !== next.telemetryFingerprint ||
			JSON.stringify(previous.gyro ?? null) !==
				JSON.stringify(next.gyro ?? null)
		);
	}

	async refreshAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<MediaAsset | null> {
		const generation = this.backgroundTaskGeneration;
		const reloaded = await storageService.loadMediaAsset({ projectId, id });
		if (!reloaded || generation !== this.backgroundTaskGeneration) return null;
		if (!(await this.admitAsset(reloaded))) return null;
		if (this.editor.project.getActiveOrNull?.()?.metadata.id !== projectId)
			return null;
		const previous = this.archiveMap.get(id);
		const normalized = this.normalizeAsset(reloaded);
		const gyroChanged = this.didGyroTelemetryChange(previous, normalized);
		if (gyroChanged) releaseGyroSession(id);
		this.archiveMap.set(id, normalized);
		if (this.assets.some((asset) => asset.id === id)) {
			this.assets = this.assets.map((asset) =>
				asset.id === id ? normalized : asset,
			);
			this.notify();
			if (gyroChanged) this.editor.renderer?.invalidate?.();
		}
		return normalized;
	}

	async removeMediaAsset({
		projectId,
		id,
	}: {
		projectId: string;
		id: string;
	}): Promise<void> {
		await this.removeMediaAssets({ projectId, ids: [id] });
	}

	async removeMediaAssets({
		projectId,
		ids,
	}: {
		projectId: string;
		ids: string[];
	}): Promise<void> {
		const mediaIds = [...new Set(ids)].filter((id) =>
			this.assets.some((asset) => asset.id === id),
		);
		if (mediaIds.length === 0) return;
		const adapter = this.headlessAdapter;
		const generation = this.sessionGeneration;
		if (
			!adapter ||
			!adapter.registerMediaResources ||
			!this.isCurrent({ projectId, adapter, generation })
		) {
			throw new Error("Media edits require an active headless Session");
		}
		const previousSelection = this.editor.selection.getSnapshot();
		const previousSceneId = this.editor.scenes.getActiveSceneOrNull()?.id;
		const result = await adapter.executeProjectTransaction(
			{
				payloadVersion: 2,
				history: "record",
				operations: [{ op: "media.remove", mediaIds }],
			},
			{ isCurrent: () => this.isCurrent({ projectId, adapter, generation }) },
		);
		if (result.status === "failed") throw new Error(result.error.message);
		if (result.status === "unchanged") return;
		if (!this.isCurrent({ projectId, adapter, generation })) return;
		this.editor.command.pushProjectTransaction(result, {
			previousSelection,
			selectionOverride: this.editor.selection.getSnapshot(),
			previousSceneId,
			sceneId: this.editor.scenes.getActiveSceneOrNull()?.id,
		});
	}

	async clearProjectMedia({ projectId }: { projectId: string }): Promise<void> {
		await this.removeMediaAssets({
			projectId,
			ids: this.assets.map((asset) => asset.id),
		});
		waveformCache.clearAll();
		thumbnailStripCache.clearAll();
	}

	/** Explicit user-confirmed local mapping; never edits the canonical timeline. */
	async relinkProjectMedia(mediaId: string, file: File): Promise<void> {
		const project = this.editor.project.getActive();
		const adapter = this.headlessAdapter;
		const generation = this.sessionGeneration;
		const offlineAsset = this.offlineAssets.find((item) => item.id === mediaId);
		const reference =
			project.headlessDocumentBundle?.document.media?.find(
				(media) => media.mediaId === mediaId,
			) ??
			(offlineAsset
				? {
						mediaId: offlineAsset.id,
						descriptorVersion: 1,
						source: mediaAssetToProjectSource(
							project.metadata.id,
							offlineAsset,
						),
						metadata: portableMediaMetadata(offlineAsset),
					}
				: undefined);
		if (!reference || !adapter?.openMedia || !adapter.closeMedia)
			throw new Error(
				"Media relinking requires an active project media reference",
			);
		const type = reference.metadata.type;
		if (type !== "image" && type !== "video" && type !== "audio")
			throw new Error("Unsupported project media type");
		const asset: MediaAsset = {
			...reference.metadata,
			id: mediaId,
			type,
			name: file.name,
			size: file.size,
			lastModified: file.lastModified,
			source: { kind: "file", file },
		};
		if (!(await this.admitAsset(asset)))
			throw new Error("Replacement media failed admission");
		const projectId = project.metadata.id;
		if (!this.isCurrent({ projectId, adapter, generation }))
			throw new Error("Project Session changed");
		// This UI reconnects missing resources only; do not overwrite an active
		// decoder/source, whose rollback would require a separate replacement flow.
		if (this.openMediaIds.has(mediaId))
			throw new Error("Media is already connected");
		const reservation = JSON.stringify([projectId, mediaId]);
		if (this.pendingImports.has(reservation))
			throw new Error("Media relink is already pending");
		this.pendingImports.add(reservation);
		const openIds = this.openMediaIds;
		let previous:
			| Awaited<ReturnType<typeof storageService.captureMediaAssetState>>
			| undefined;
		let staged = false;
		try {
			previous = await storageService.captureMediaAssetState({
				projectId,
				id: mediaId,
			});
			if (!this.isCurrent({ projectId, adapter, generation }))
				throw new Error("Project Session changed");
			staged = true;
			await storageService.saveMediaAsset({ projectId, mediaAsset: asset });
			if (!this.isCurrent({ projectId, adapter, generation }))
				throw new Error("Project Session changed");
			await this.openResource({ projectId, asset, adapter, openIds });
			if (!this.isCurrent({ projectId, adapter, generation }))
				throw new Error("Project Session changed");
		} catch (error) {
			const errors: unknown[] = [error];
			try {
				if (openIds.has(mediaId)) {
					await adapter.closeMedia(mediaId);
					openIds.delete(mediaId);
				}
			} catch (cleanupError) {
				errors.push(cleanupError);
			}
			try {
				if (staged && previous)
					await storageService.restoreMediaAssetState({
						projectId,
						id: mediaId,
						state: previous,
					});
			} catch (rollbackError) {
				errors.push(rollbackError);
			}
			if (errors.length > 1)
				throw new AggregateError(errors, "Media relink and rollback failed");
			throw error;
		} finally {
			this.pendingImports.delete(reservation);
		}
		const normalized = this.displayAsset(this.normalizeAsset(asset));
		releaseGyroSession(mediaId);
		this.offlineAssets = this.offlineAssets.filter(
			(item) => item.id !== mediaId,
		);
		this.archiveMap.set(mediaId, normalized);
		this.assets = [
			...this.assets.filter((item) => item.id !== mediaId),
			normalized,
		];
		registerVideoPosterBackgroundTask({ asset: normalized });
		this.startMediaAssetBackgroundTask({
			projectId,
			sourceAsset: normalized,
			targetAssetId: mediaId,
		});
		this.notify();
		this.editor.save.markDirty();
	}

	async loadProjectMedia({ projectId }: { projectId: string }): Promise<void> {
		await initializeVideoFrameTimes();
		this.cancelMediaAssetBackgroundTasks();
		const generation = this.backgroundTaskGeneration;
		const signal = this.backgroundRestoreController.signal;
		this.isLoading = true;
		this.notify();
		try {
			reportProjectLoadingProgress("Reading media catalog...");
			const bundle =
				this.editor.project.getActiveOrNull?.()?.headlessDocumentBundle;
			const canonicalIds = bundle
				? new Set((bundle.document.media ?? []).map((media) => media.mediaId))
				: undefined;
			const preAuthPathSet = new Set<string>();
			for (const ref of bundle?.document.media ?? []) {
				if (
					ref.source &&
					(ref.source.kind === "native-path" ||
						ref.source.kind === "app-container-path") &&
					ref.source.locator &&
					!/^(?:recording:|content:|https?:|asset:)/i.test(ref.source.locator)
				) {
					preAuthPathSet.add(ref.source.locator);
				}
			}
			for (const path of (await storageService.listProjectLocalMediaPaths?.({
				projectId,
				ids: canonicalIds ? [...canonicalIds] : undefined,
			})) ?? []) {
				preAuthPathSet.add(path);
			}
			if (preAuthPathSet.size > 0) {
				await authorizeProjectMediaLocator([...preAuthPathSet]);
			}
			const rawAssets = canonicalIds
				? (
						await mapWithConcurrency([...canonicalIds], 8, async (id) => {
							try {
								return await storageService.loadMediaAsset({
									projectId,
									id,
									allowUnauthorizedNativeSource: true,
								});
							} catch (error) {
								console.warn(`Media ${id} is offline`, error);
								return null;
							}
						})
					).filter((asset): asset is MediaAsset => asset !== null)
				: await storageService.loadAllMediaAssets({
						projectId,
						allowUnauthorizedNativeSource: true,
					});
			const current = () =>
				generation === this.backgroundTaskGeneration &&
				this.editor.project.getActiveOrNull?.()?.metadata.id === projectId;
			if (!current()) return;
			const remainingLocalPaths = rawAssets.flatMap((raw) =>
				(raw.source.kind === "native-path" ||
					raw.source.kind === "app-container-path") &&
				raw.source.path &&
				!preAuthPathSet.has(raw.source.path) &&
				!/^(?:recording:|content:|https?:|asset:)/i.test(raw.source.path)
					? [raw.source.path]
					: [],
			);
			if (remainingLocalPaths.length > 0) {
				const granted = await authorizeProjectMediaLocator(remainingLocalPaths);
				if (!current()) return;
				if (granted) {
					await Promise.all(
						remainingLocalPaths.map((path) =>
							mediaInputSourceAdapter
								.prepareWorkerSource?.(path)
								.catch(() => undefined),
						),
					);
					if (!current()) return;
				}
			}
			const totalAssets = rawAssets.length;
			let startedAssets = 0;
			let finishedAssets = 0;
			type AssetRestoreOutcome =
				| { readonly kind: "cancelled" }
				| { readonly kind: "offline"; readonly asset: MediaAsset }
				| {
						readonly kind: "rejected";
						readonly rejection?: MediaRejectionItem;
				  }
				| { readonly kind: "admitted"; readonly restored: MediaAsset };
			const outcomes = await mapWithConcurrency(
				rawAssets,
				4,
				async (raw): Promise<AssetRestoreOutcome> => {
					if (!current()) return { kind: "cancelled" };
					startedAssets++;
					const label = formatLoadingItemLabel(raw.name, raw.id);
					reportProjectLoadingProgress(
						`Loading media: ${label} (${startedAssets}/${totalAssets})`,
					);
					if (
						raw.source.kind !== "file" &&
						mediaInputSourceAdapter.isSourceAvailable &&
						!(await mediaInputSourceAdapter.isSourceAvailable(raw.source))
					) {
						if (!current()) return { kind: "cancelled" };
						console.warn(`Media ${raw.id} (${label}) is offline`);
						finishedAssets++;
						reportProjectLoadingProgress(
							`Offline media: ${label} (${finishedAssets}/${totalAssets})`,
						);
						return { kind: "offline", asset: raw };
					}
					const admission = await checkMediaAdmission(raw.source);
					if (!current()) return { kind: "cancelled" };
					if (!admission.admitted) {
						finishedAssets++;
						return { kind: "rejected", rejection: admission.rejection };
					}
					const restored = await restoreMediaAssetBackgroundTasks(raw, signal);
					if (!current()) {
						discardMediaAssetBackgroundTask({ asset: restored });
						return { kind: "cancelled" };
					}
					finishedAssets++;
					reportProjectLoadingProgress(
						`Loaded media: ${label} (${finishedAssets}/${totalAssets})`,
					);
					return { kind: "admitted", restored };
				},
				{ isCancelled: () => !current() },
			);
			if (!current()) {
				for (const outcome of outcomes) {
					if (outcome?.kind === "admitted") {
						discardMediaAssetBackgroundTask({ asset: outcome.restored });
					}
				}
				return;
			}
			const admittedAssets: MediaAsset[] = [];
			const offlineAssets: MediaAsset[] = [];
			const rejections: MediaRejectionItem[] = [];
			const restoredSources = new Map<string, MediaAsset>();
			for (const outcome of outcomes) {
				if (!outcome || outcome.kind === "cancelled") continue;
				if (outcome.kind === "offline") {
					offlineAssets.push(this.normalizeAsset(outcome.asset));
					continue;
				}
				if (outcome.kind === "rejected") {
					if (outcome.rejection) rejections.push(outcome.rejection);
					continue;
				}
				const restored = outcome.restored;
				// Native hosts alias restoration to their telemetry pipeline. Register
				// the shared poster stage too; Web restoration already registers it.
				if (mediaInputSourceAdapter.prepareWorkerSource)
					registerVideoPosterBackgroundTask({ asset: restored });
				const normalized = this.normalizeAsset(restored);
				this.archiveMap.set(normalized.id, normalized);
				admittedAssets.push(normalized);
				restoredSources.set(normalized.id, restored);
			}
			if (rejections.length > 0)
				useMediaAdmissionStore.getState().showRejections(rejections);
			const activeIds =
				canonicalIds ??
				new Set([
					...admittedAssets.map((asset) => asset.id),
					...offlineAssets.map((asset) => asset.id),
				]);
			this.offlineAssets = offlineAssets.filter((asset) =>
				activeIds.has(asset.id),
			);
			this.assets = admittedAssets.filter((asset) => activeIds.has(asset.id));
			for (const asset of this.assets) this.openMediaIds.add(asset.id);
			this.backgroundTasks.reconcile({ activeAssetIds: activeIds });
			this.notify();
			for (const asset of this.assets) {
				const restored = restoredSources.get(asset.id);
				if (restored)
					this.startMediaAssetBackgroundTask({
						projectId,
						sourceAsset: restored,
						targetAssetId: asset.id,
					});
			}
			// Reopened projects carry assets from storage without in-session audio metadata.
			this.kickAudioMetadataProbes(this.assets);
		} catch (error) {
			if (generation === this.backgroundTaskGeneration)
				console.error("Failed to load media assets:", error);
		} finally {
			if (generation === this.backgroundTaskGeneration) {
				this.isLoading = false;
				this.notify();
			}
		}
	}

	/**
	 * Fire-and-forget audio metadata probe for assets that can carry audio
	 * and lack `audio.channels`. Deduped by the shared probe cache; the
	 * write-back uses the same immutable-replacement pattern as the audio
	 * manager so `useEditor` subscribers see the update.
	 */
	private kickAudioMetadataProbes(assets: readonly MediaAsset[]): void {
		const generation = this.sessionGeneration;
		for (const asset of assets) {
			if (asset.type !== "video" && asset.type !== "audio") continue;
			if (mediaAssetLacksAudioMeta(asset)) {
				this.probeAudioMetadataFor(asset, generation);
			}
		}
	}

	/**
	 * Resolve the probe result onto the asset. A `null` result (no audio
	 * track / probe failure) writes the `{channels: 0, sampleRate: 0}`
	 * sentinel so plugin gates leave their transient "detecting" state
	 * instead of waiting forever.
	 *
	 * The archive entry is patched FIRST: after an import, `this.assets` is
	 * only rebuilt asynchronously by `commitMediaResources` (from
	 * `archiveMap`), and the probe usually wins that race. Patching the
	 * archive means the eventual rebuild carries the metadata; the direct
	 * `setAssets` write-back below additionally covers assets that are
	 * already visible.
	 */
	private probeAudioMetadataFor(asset: MediaAsset, generation: number): void {
		void ensureAssetAudioMetadata(asset)
			.then((meta) => {
				if (generation !== this.sessionGeneration) return;
				// `null` = container parsed, genuinely no audio track →
				// sentinel so gates leave their "detecting" state. Probe
				// FAILURES reject (handled below) and must NOT write the
				// sentinel: an unreadable-at-import source (e.g. a native
				// path before the resource commit allow-lists it) often
				// becomes readable moments later.
				const audio = meta ?? { channels: 0, sampleRate: 0 };
				const archived = this.archiveMap.get(asset.id);
				if (archived && mediaAssetLacksAudioMeta(archived)) {
					this.archiveMap.set(asset.id, { ...archived, audio });
				}
				const current = this.assets.find((a) => a.id === asset.id);
				if (!current || !mediaAssetLacksAudioMeta(current)) return;
				// Field-only patch: the asset id set is unchanged, so skip
				// setAssets' backgroundTasks.reconcile — it would re-enter
				// prepareMediaResources and can race an in-flight import or
				// removal. Subscribers still refresh via notify().
				this.assets = this.assets.map((a) =>
					a.id === asset.id ? { ...a, audio } : a,
				);
				this.notify();
			})
			.catch((error: unknown) => {
				// Transient probe failure — the cache entry was dropped, so
				// the resource-commit kick (or playback reconcile) retries.
				console.debug(
					`[media-manager] audio metadata probe deferred for asset=${asset.id}`,
					error,
				);
			});
	}

	clearAllAssets(): void {
		this.cancelMediaAssetBackgroundTasks();
		releaseAllGyroSessions();
		waveformCache.clearAll();
		thumbnailStripCache.clearAll();
		this.revokeAssetUrlsFor([...this.archiveMap.values()]);
		this.assets = [];
		this.offlineAssets = [];
		this.archiveMap.clear();
		this.openMediaIds = new Set();
		this.unregisterMediaResources?.();
		this.unregisterMediaResources = null;
		this.headlessAdapter = null;
		this.sessionGeneration += 1;
		this.notify();
	}

	getAssets(): MediaAsset[] {
		return this.assets;
	}

	getOfflineAssets(): MediaAsset[] {
		return this.offlineAssets;
	}

	setAssets({ assets }: { assets: MediaAsset[] }): void {
		const normalized = assets.map((asset) => this.normalizeAsset(asset));
		const nextIds = new Set(normalized.map((asset) => asset.id));
		this.offlineAssets = this.offlineAssets.filter(
			(asset) => !nextIds.has(asset.id),
		);
		for (const asset of normalized) {
			this.archiveMap.set(asset.id, asset);
			this.openMediaIds.add(asset.id);
		}
		this.assets = normalized;
		this.backgroundTasks.reconcile({
			activeAssetIds: new Set(normalized.map((asset) => asset.id)),
		});
		this.notify();
	}

	/**
	 * Persist metadata owned by an existing asset without creating timeline
	 * history. The media source and decoder lifetime stay intact, so a project
	 * calibration result is shared by every element referencing the asset.
	 */
	async updateMediaAssetMetadata({
		projectId,
		mediaId,
		patch,
		isCurrent = () => true,
	}: {
		projectId: string;
		mediaId: string;
		patch: Partial<MediaAsset>;
		isCurrent?: () => boolean;
	}): Promise<MediaAsset> {
		const pending = this.backgroundPatchTail.then(() =>
			this.persistMediaAssetMetadata({
				projectId,
				mediaId,
				patch,
				isCurrent,
			}),
		);
		this.backgroundPatchTail = pending.then(
			() => undefined,
			() => undefined,
		);
		return pending;
	}

	private async persistMediaAssetMetadata({
		projectId,
		mediaId,
		patch,
		isCurrent,
	}: {
		projectId: string;
		mediaId: string;
		patch: Partial<MediaAsset>;
		isCurrent: () => boolean;
	}): Promise<MediaAsset> {
		const current = this.archiveMap.get(mediaId);
		if (!current) throw new Error(`Media asset not found: ${mediaId}`);
		const canPublish = () =>
			isCurrent() &&
			this.editor.project.getActiveOrNull?.()?.metadata.id === projectId;
		if (!canPublish()) return current;
		const next = this.normalizeAsset({
			...current,
			...patch,
			id: current.id,
			source: current.source,
		});
		await storageService.saveMediaAsset({
			projectId,
			mediaAsset: next,
			metadataOnly: true,
		});
		if (!canPublish()) {
			await storageService.saveMediaAsset({
				projectId,
				mediaAsset: current,
				metadataOnly: true,
			});
			return current;
		}
		const adapter = this.headlessAdapter;
		const sessionGeneration = this.sessionGeneration;
		const sameSession = () =>
			this.headlessAdapter === adapter &&
			this.sessionGeneration === sessionGeneration &&
			this.editor.project.getActiveOrNull?.()?.metadata.id === projectId;
		const refreshWorker = async (asset: MediaAsset) => {
			await initializeVideoFrameTimes();
			if (!adapter || !this.openMediaIds.has(mediaId)) return;
			if (!adapter.updateMediaMetadata)
				throw new Error("Media Session cannot update source metadata");
			// `onlinePanoramaCalibration` is always sent, including its removal: the
			// portable snapshot drops undefined fields, and the Session merges
			// metadata instead of replacing the complete portable key set. Native
			// IPC also omits undefined object properties, so removal is an explicit
			// JSON null; both the Session and the contract read it as "no override".
			await adapter.updateMediaMetadata(mediaId, {
				...portableMediaMetadata(asset),
				onlinePanoramaCalibration: asset.onlinePanoramaCalibration ?? null,
			});
		};
		let workerFailed = false;
		let workerError: unknown;
		try {
			await refreshWorker(next);
		} catch (error) {
			workerFailed = true;
			workerError = error;
		}
		if (workerFailed || !canPublish() || !sameSession()) {
			const restoreErrors: unknown[] = [];
			try {
				await storageService.saveMediaAsset({
					projectId,
					mediaAsset: current,
					metadataOnly: true,
				});
			} catch (restoreError) {
				restoreErrors.push(restoreError);
			}
			if (sameSession()) {
				try {
					await refreshWorker(current);
				} catch (restoreError) {
					restoreErrors.push(restoreError);
				}
			}
			if (restoreErrors.length > 0) {
				throw new AggregateError(
					workerFailed ? [workerError, ...restoreErrors] : restoreErrors,
					"Media metadata update could not restore previous parameters",
				);
			}
			if (workerFailed) throw workerError;
			return current;
		}
		if (this.didGyroTelemetryChange(current, next)) {
			releaseGyroSession(mediaId);
		}
		this.archiveMap.set(mediaId, next);
		if (this.assets.some((asset) => asset.id === mediaId)) {
			this.assets = this.assets.map((asset) =>
				asset.id === mediaId ? next : asset,
			);
		}
		// Online calibration changes preview/export; timeline thumbnails always
		// render from the source calibration, so their atlas remains valid.
		if (Object.keys(patch).some((key) => key !== "onlinePanoramaCalibration"))
			thumbnailStripCache.clearSource({ mediaId });
		this.notify();
		this.editor.renderer.invalidate();
		return next;
	}

	startMediaAssetBackgroundTask({
		projectId,
		sourceAsset,
		targetAssetId,
	}: {
		projectId: string;
		sourceAsset: MediaAsset;
		targetAssetId: string;
	}): Promise<void> | null {
		if (!this.assets.some((asset) => asset.id === targetAssetId)) {
			discardMediaAssetBackgroundTask({ asset: sourceAsset });
			return null;
		}
		const generation = this.backgroundTaskGeneration;
		return this.backgroundTasks.start({
			sourceAsset,
			getCurrentAsset: () => this.archiveMap.get(targetAssetId),
			waitForStage: ({ stage, signal }) => {
				if (!stage.requiresHeadlessSession || this.headlessAdapter) return;
				return new Promise<void>((resolve) => {
					const ready = () => {
						this.sessionReadyListeners.delete(ready);
						signal.removeEventListener("abort", ready);
						if (
							!signal.aborted &&
							this.editor.project.getActiveOrNull?.()?.metadata.id !== projectId
						)
							this.backgroundTasks.cancel({ targetAssetId });
						resolve();
					};
					this.sessionReadyListeners.add(ready);
					signal.addEventListener("abort", ready, { once: true });
				});
			},
			applyPatch: ({ stageId, patch, signal }) => {
				const commit = this.backgroundPatchTail.then(() =>
					this.applyBackgroundPatch({
						projectId,
						targetAssetId,
						stageId,
						patch,
						generation,
						signal,
					}),
				);
				this.backgroundPatchTail = commit.catch(() => undefined);
				return commit;
			},
			targetAssetId,
			onStageError: ({ stageId, error }) =>
				console.warn(
					`[media-import] phase=${stageId} failed asset=${targetAssetId}`,
					error,
				),
		});
	}

	discardMediaAssetBackgroundTask({ asset }: { asset: MediaAsset }): void {
		discardMediaAssetBackgroundTask({ asset });
	}

	cancelMediaAssetBackgroundTasks(): void {
		this.backgroundTaskGeneration += 1;
		this.backgroundRestoreController.abort();
		this.backgroundRestoreController = new AbortController();
		this.backgroundTasks.cancelAll();
	}

	isLoadingMedia(): boolean {
		return this.isLoading;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		this.listeners.forEach((listener) => {
			try {
				listener();
			} catch (error) {
				console.error("Failed to notify media subscriber", error);
			}
		});
	}

	private revokeAssetUrlsFor(assets: readonly MediaAsset[]): void {
		for (const asset of assets) {
			if (asset.url?.startsWith("blob:")) URL.revokeObjectURL(asset.url);
			if (asset.thumbnailUrl?.startsWith("blob:"))
				URL.revokeObjectURL(asset.thumbnailUrl);
		}
	}

	private async applyBackgroundPatch({
		projectId,
		targetAssetId,
		stageId,
		patch,
		generation,
		signal,
	}: {
		projectId: string;
		targetAssetId: string;
		stageId: string;
		patch: MediaAssetBackgroundPatch;
		generation: number;
		signal: AbortSignal;
	}): Promise<void> {
		await initializeVideoFrameTimes();
		const isCurrent = () =>
			!signal.aborted &&
			generation === this.backgroundTaskGeneration &&
			this.editor.project.getActiveOrNull?.()?.metadata.id === projectId;
		while (isCurrent()) {
			const previousAsset = this.archiveMap.get(targetAssetId);
			if (!previousAsset) return;
			const patchedAsset = this.normalizeAsset({
				...previousAsset,
				...patch,
				id: previousAsset.id,
				source: previousAsset.source,
				url: previousAsset.url,
			});
			if (!isCurrent()) return;
			await storageService.saveMediaAsset({
				projectId,
				mediaAsset: patchedAsset,
				metadataOnly: true,
			});
			const restorePersistedAsset = async () => {
				await initializeVideoFrameTimes();
				const current = isCurrent()
					? this.archiveMap.get(targetAssetId)
					: previousAsset;
				if (current)
					await storageService.saveMediaAsset({
						projectId,
						mediaAsset: current,
						metadataOnly: true,
					});
			};
			const canRebase = () => {
				const latest = this.archiveMap.get(targetAssetId);
				return (
					isCurrent() &&
					latest &&
					latest !== previousAsset &&
					latest.source === previousAsset.source &&
					latest.url === previousAsset.url &&
					Object.keys(patch).every(
						(key) =>
							latest[key as keyof MediaAsset] ===
							previousAsset[key as keyof MediaAsset],
					)
				);
			};
			if (
				!isCurrent() ||
				this.archiveMap.get(targetAssetId) !== previousAsset
			) {
				if (canRebase()) continue;
				await restorePersistedAsset();
				return;
			}
			const adapter = this.headlessAdapter;
			const sessionGeneration = this.sessionGeneration;
			if (adapter && this.openMediaIds.has(targetAssetId)) {
				if (!adapter.updateMediaMetadata) {
					await restorePersistedAsset();
					throw new Error("Media Session cannot update source metadata");
				}
				try {
					await adapter.updateMediaMetadata(
						targetAssetId,
						portableMediaMetadata(patchedAsset),
					);
				} catch (error) {
					await restorePersistedAsset();
					throw error;
				}
				if (
					!isCurrent() ||
					this.archiveMap.get(targetAssetId) !== previousAsset ||
					adapter !== this.headlessAdapter ||
					sessionGeneration !== this.sessionGeneration
				) {
					if (canRebase()) continue;
					await restorePersistedAsset();
					if (
						adapter === this.headlessAdapter &&
						sessionGeneration === this.sessionGeneration &&
						this.openMediaIds.has(targetAssetId)
					) {
						const current = this.archiveMap.get(targetAssetId);
						if (current)
							await adapter.updateMediaMetadata(
								targetAssetId,
								portableMediaMetadata(current),
							);
					}
					return;
				}
			}
			const gyroChanged = this.didGyroTelemetryChange(
				previousAsset,
				patchedAsset,
			);
			if (gyroChanged) {
				releaseGyroSession(targetAssetId);
			}
			this.archiveMap.set(targetAssetId, patchedAsset);
			if (this.assets.some((asset) => asset.id === targetAssetId)) {
				this.assets = this.assets.map((asset) =>
					asset.id === targetAssetId ? patchedAsset : asset,
				);
				this.notify();
				if (gyroChanged) this.editor.renderer?.invalidate?.();
			}
			console.info(
				`[media-import] phase=${stageId} persisted asset=${targetAssetId}`,
			);
			return;
		}
	}
}
