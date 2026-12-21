"use client";

import Image from "next/image";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import type { MediaSource } from "@rimecut/api";
import {
	Image02Icon,
	MusicNote03Icon,
	Video01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { IconSvgElement } from "@hugeicons/react";
import { toast } from "sonner";
import { DraggableItem } from "@/components/editor/panels/assets/draggable-item";
import {
	MediaFileBrowser,
	type SelectedNetworkFileImport,
} from "./media-file-browser";
import { NetworkSourceDialog } from "./network-source-dialog";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/lib/timeline/creation";
import { mediaTimeFromSeconds } from "@/lib/wasm";
import type { MediaTime } from "@/lib/wasm";
import { useEditor } from "@/hooks/use-editor";
import { useFileUpload } from "@/hooks/use-file-upload";
import { invokeAction } from "@/lib/actions";
import { useT } from "@/lib/i18n";
import { mediaFormatRegistry } from "@/lib/plugins/format-registry";
import { processMediaAssets } from "@/lib/media/processing";
import { showMediaUploadToast } from "@/lib/media/upload-toast";
import { buildElementFromMedia } from "@/lib/timeline/element-utils";
import { MASKABLE_ELEMENT_TYPES } from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import { fileUploadSource } from "@/lib/media/file-upload-source";
import {
	networkFolderSourceId,
	parseNetworkFolderSourceId,
} from "@/lib/media/file-browser";
import {
	downloadDirectNetworkFile,
	downloadNetworkSourceFile,
	isNetworkSourceSupported,
	listNetworkSourceConfigs,
	listNetworkSourceDirectory,
	removeNetworkSourceConfig,
	saveNetworkSourceConfig,
	testNetworkSourceConnection,
} from "@/lib/media/network-source";
import { filterSupportedNetworkEntries } from "@/lib/media/network-source-utils";
import type {
	DirectNetworkDownloadInput,
	NetworkRemoteEntry,
	NetworkSourceSummary,
	SaveNetworkSourceInput,
} from "@/lib/media/network-source-utils";
import { cn } from "@/utils/ui";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import {
	MEDIA_ORGANIZATION_EXTENSION,
	MEDIA_ROOT_FOLDER_ID,
	readMediaOrganization,
} from "@/lib/media/folders";
import type { MediaOrganization } from "@/lib/media/folders";

export function MediaView() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaFiles = useEditor((e) => e.media.getAssets());
	const activeProject = useEditor((e) => e.project.getActive());
	const [isProcessing, setIsProcessing] = useState(false);
	const processingRef = useRef(false);
	const [currentFolderId, setCurrentFolderId] = useState(MEDIA_ROOT_FOLDER_ID);
	const importFolderIdRef = useRef<string | undefined>(undefined);
	const networkSupported = isNetworkSourceSupported();
	const [networkSources, setNetworkSources] = useState<NetworkSourceSummary[]>(
		[],
	);
	const [networkDirectories, setNetworkDirectories] = useState<
		ReadonlyMap<string, readonly NetworkRemoteEntry[]>
	>(() => new Map());
	const [loadingNetworkFolderIds, setLoadingNetworkFolderIds] = useState<
		ReadonlySet<string>
	>(() => new Set());
	const networkDirectoriesRef = useRef(networkDirectories);
	networkDirectoriesRef.current = networkDirectories;
	const inFlightNetworkFoldersRef = useRef(new Set<string>());
	const [networkDialogOpen, setNetworkDialogOpen] = useState(false);
	const [editingNetworkSource, setEditingNetworkSource] =
		useState<NetworkSourceSummary | null>(null);

	const organization = useMemo(
		() => readMediaOrganization(activeProject?.settings),
		[activeProject?.settings],
	);
	const persistOrganization = useCallback(
		async (value: MediaOrganization) => {
			await editor.project.updateSettingsExtension({
				key: MEDIA_ORGANIZATION_EXTENSION,
				value,
			});
		},
		[editor.project],
	);

	useEffect(() => {
		if (!networkSupported) return;
		let cancelled = false;
		void listNetworkSourceConfigs()
			.then((configs) => {
				if (!cancelled) setNetworkSources(configs);
			})
			.catch((error) => {
				console.error("[network-source] failed to load configs:", error);
			});
		return () => {
			cancelled = true;
		};
	}, [networkSupported]);

	const loadNetworkFolder = useCallback(
		async (
			folderId: string,
			options?: { force?: boolean },
		): Promise<boolean> => {
			if (!networkSupported) return false;
			const parsed = parseNetworkFolderSourceId(folderId);
			if (!parsed) return false;
			if (!options?.force && networkDirectoriesRef.current.has(folderId)) {
				return true;
			}
			if (inFlightNetworkFoldersRef.current.has(folderId)) {
				return true;
			}
			inFlightNetworkFoldersRef.current.add(folderId);
			setLoadingNetworkFolderIds((prev) => {
				const next = new Set(prev);
				next.add(folderId);
				return next;
			});
			try {
				const rawEntries = await listNetworkSourceDirectory({
					sourceId: parsed.networkSourceId,
					remotePath: parsed.remotePath,
				});
				const filtered = filterSupportedNetworkEntries(rawEntries, (fileName) =>
					mediaFormatRegistry.getMediaType(fileName),
				);
				setNetworkDirectories((prev) => {
					const next = new Map(prev);
					next.set(folderId, filtered);
					return next;
				});
				return true;
			} catch (error) {
				toast.error(t("assets.network.load_failed"), {
					description: error instanceof Error ? error.message : String(error),
				});
				return false;
			} finally {
				inFlightNetworkFoldersRef.current.delete(folderId);
				setLoadingNetworkFolderIds((prev) => {
					if (!prev.has(folderId)) return prev;
					const next = new Set(prev);
					next.delete(folderId);
					return next;
				});
			}
		},
		[networkSupported, t],
	);

	const ingestProcessedAssets = async ({
		sources,
		folderId,
		projectId,
	}: {
		sources: MediaSource[];
		folderId: string;
		projectId: string;
	}) => {
		const processedAssets = await processMediaAssets({ sources });
		const savedAssets: MediaAsset[] = [];
		for (const asset of processedAssets) {
			if (editor.project.getActive()?.metadata.id !== projectId)
				return { uploadedCount: 0 };
			const saved = await editor.media.addMediaAsset({
				projectId,
				asset,
			});
			if (saved) savedAssets.push(saved);
		}
		if (
			savedAssets.length > 0 &&
			editor.project.getActive()?.metadata.id === projectId
		) {
			const latest = readMediaOrganization(
				editor.project.getActive()?.settings,
			);
			const targetId = latest.folders.some((folder) => folder.id === folderId)
				? folderId
				: MEDIA_ROOT_FOLDER_ID;
			if (targetId !== MEDIA_ROOT_FOLDER_ID) {
				const assetFolderIds = { ...latest.assetFolderIds };
				for (const asset of savedAssets) assetFolderIds[asset.id] = targetId;
				await persistOrganization({ ...latest, assetFolderIds });
			}
		}
		return {
			uploadedCount: savedAssets.length,
			assetNames: savedAssets.map((asset) => asset.name),
		};
	};

	const processSources = async ({
		sources,
		folderId = currentFolderId,
	}: {
		sources: MediaSource[];
		folderId?: string;
	}) => {
		if (sources.length === 0 || processingRef.current) return;
		if (!activeProject) {
			toast.error(t("assets.media.toast_no_active_project"));
			return;
		}
		const projectId = activeProject.metadata.id;
		const localFolderId = parseNetworkFolderSourceId(folderId)
			? MEDIA_ROOT_FOLDER_ID
			: folderId;
		processingRef.current = true;
		setIsProcessing(true);
		try {
			await showMediaUploadToast({
				filesCount: sources.length,
				promise: () =>
					ingestProcessedAssets({
						sources,
						folderId: localFolderId,
						projectId,
					}),
			});
		} catch (error) {
			console.error("Error processing files:", error);
		} finally {
			processingRef.current = false;
			setIsProcessing(false);
		}
	};

	const handleImportNetworkFiles = async (
		files: SelectedNetworkFileImport[],
		targetLocalFolderId: string,
	) => {
		if (files.length === 0 || processingRef.current) return;
		if (!activeProject) {
			toast.error(t("assets.media.toast_no_active_project"));
			return;
		}
		const projectId = activeProject.metadata.id;
		processingRef.current = true;
		setIsProcessing(true);
		try {
			await showMediaUploadToast({
				filesCount: files.length,
				promise: async () => {
					const downloadedSources: MediaSource[] = [];
					for (const remoteFile of files) {
						const localPath = await downloadNetworkSourceFile({
							sourceId: remoteFile.networkSourceId,
							remotePath: remoteFile.remotePath,
						});
						downloadedSources.push({ kind: "native-path", path: localPath });
					}
					return ingestProcessedAssets({
						sources: downloadedSources,
						folderId: targetLocalFolderId,
						projectId,
					});
				},
			});
		} catch (error) {
			console.error("[network-source] import failed:", error);
		} finally {
			processingRef.current = false;
			setIsProcessing(false);
		}
	};

	const handleDirectImportNetworkFile = async (
		input: DirectNetworkDownloadInput,
	) => {
		if (processingRef.current) return;
		if (!activeProject) {
			toast.error(t("assets.media.toast_no_active_project"));
			return;
		}
		const projectId = activeProject.metadata.id;
		const localFolderId = parseNetworkFolderSourceId(currentFolderId)
			? MEDIA_ROOT_FOLDER_ID
			: currentFolderId;
		processingRef.current = true;
		setIsProcessing(true);
		try {
			await showMediaUploadToast({
				filesCount: 1,
				promise: async () => {
					const localPath = await downloadDirectNetworkFile(input);
					return ingestProcessedAssets({
						sources: [{ kind: "native-path", path: localPath }],
						folderId: localFolderId,
						projectId,
					});
				},
			});
		} finally {
			processingRef.current = false;
			setIsProcessing(false);
		}
	};

	const handleSaveNetworkSource = async (input: SaveNetworkSourceInput) => {
		const saved = await saveNetworkSourceConfig(input);
		setNetworkSources((prev) => {
			const existingIndex = prev.findIndex((item) => item.id === saved.id);
			if (existingIndex >= 0) {
				const next = [...prev];
				next[existingIndex] = saved;
				return next;
			}
			return [...prev, saved];
		});
		const prefix = `netdir:${encodeURIComponent(saved.id)}:`;
		setNetworkDirectories((prev) => {
			const next = new Map(prev);
			for (const key of next.keys()) {
				if (key.startsWith(prefix)) next.delete(key);
			}
			return next;
		});
		const rootFolderId = networkFolderSourceId(saved.id, saved.basePath);
		void loadNetworkFolder(rootFolderId, { force: true });
	};

	const handleRemoveNetworkSources = async (sourceIds: string[]) => {
		for (const sourceId of sourceIds) {
			await removeNetworkSourceConfig(sourceId);
		}
		const removedSet = new Set(sourceIds);
		setNetworkSources((prev) =>
			prev.filter((item) => !removedSet.has(item.id)),
		);
		const prefixes = sourceIds.map((id) => `netdir:${encodeURIComponent(id)}:`);
		setNetworkDirectories((prev) => {
			const next = new Map(prev);
			for (const key of next.keys()) {
				if (prefixes.some((prefix) => key.startsWith(prefix))) {
					next.delete(key);
				}
			}
			return next;
		});
		const parsedCurrent = parseNetworkFolderSourceId(currentFolderId);
		if (parsedCurrent && removedSet.has(parsedCurrent.networkSourceId)) {
			setCurrentFolderId(MEDIA_ROOT_FOLDER_ID);
		}
	};

	const pluginSnapshot = useSyncExternalStore(
		injectionDispatcher.subscribe.bind(injectionDispatcher),
		() => mediaFormatRegistry.getAcceptString(),
		() => mediaFormatRegistry.getAcceptString(),
	);
	const fileAccept = useMemo(() => {
		void pluginSnapshot;
		const registered = mediaFormatRegistry.getAcceptString();
		return registered
			? `image/*,video/*,audio/*,${registered}`
			: "image/*,video/*,audio/*";
	}, [pluginSnapshot]);
	useEffect(() => {
		void editor
			.ensureAllPlugins()
			.catch((error) =>
				console.error("[plugins] optional activation failed:", error),
			);
	}, [editor]);
	const { openFilePicker, fileInputProps } = useFileUpload({
		accept: fileAccept,
		multiple: true,
		onSourcesSelected: (sources) => {
			const folderId = importFolderIdRef.current ?? currentFolderId;
			importFolderIdRef.current = undefined;
			void processSources({ sources, folderId });
		},
	});
	const handleOpenImport = useCallback(
		(targetFolderId?: string) => {
			importFolderIdRef.current = targetFolderId ?? currentFolderId;
			openFilePicker();
		},
		[currentFolderId, openFilePicker],
	);
	const renderPreview = useCallback(
		(asset: MediaAsset) => (
			<MediaAssetDraggable
				item={asset}
				preview={<MediaPreview item={asset} />}
			/>
		),
		[],
	);
	if (!activeProject) return null;
	return (
		<>
			<input {...fileInputProps} data-testid="media-import-input" />
			<MediaFileBrowser
				key={activeProject.metadata.id}
				organization={organization}
				assets={mediaFiles}
				currentFolderId={currentFolderId}
				onOpenFolder={setCurrentFolderId}
				onUpdateOrganization={persistOrganization}
				onImport={handleOpenImport}
				onDropFiles={async (files, folderId) => {
					const sources = await fileUploadSource.normalize(files);
					await processSources({ sources, folderId });
				}}
				onDeleteAssets={(assetIds) =>
					invokeAction("remove-media-assets", {
						projectId: activeProject.metadata.id,
						assetIds,
					})
				}
				renderPreview={renderPreview}
				isProcessing={isProcessing}
				networkSupported={networkSupported}
				networkSources={networkSources}
				networkDirectories={networkDirectories}
				loadingNetworkFolderIds={loadingNetworkFolderIds}
				onAddNetworkSource={() => {
					setEditingNetworkSource(null);
					setNetworkDialogOpen(true);
				}}
				onEditNetworkSource={(sourceId) => {
					const found =
						networkSources.find((item) => item.id === sourceId) ?? null;
					setEditingNetworkSource(found);
					setNetworkDialogOpen(true);
				}}
				onRemoveNetworkSources={handleRemoveNetworkSources}
				onLoadNetworkFolder={loadNetworkFolder}
				onImportNetworkFiles={handleImportNetworkFiles}
			/>
			{networkSupported ? (
				<NetworkSourceDialog
					open={networkDialogOpen}
					onOpenChange={setNetworkDialogOpen}
					editingSource={editingNetworkSource}
					onSave={handleSaveNetworkSource}
					onTestConnection={(draft) => testNetworkSourceConnection(draft)}
					onDirectImportFile={handleDirectImportNetworkFile}
				/>
			) : null}
		</>
	);
}

function MediaAssetDraggable({
	item,
	preview,
}: {
	item: MediaAsset;
	preview: ReactNode;
}) {
	const editor = useEditor();

	const addElementAtTime = ({
		asset,
		startTime,
	}: {
		asset: MediaAsset;
		startTime: MediaTime;
	}) => {
		const duration =
			asset.duration != null
				? mediaTimeFromSeconds({ seconds: asset.duration })
				: DEFAULT_NEW_ELEMENT_DURATION;
		const element = buildElementFromMedia({
			mediaId: asset.id,
			mediaType: asset.type,
			name: asset.name,
			duration,
			startTime,
		});
		void editor.timeline
			.insertElement({
				element,
				placement: { mode: "auto" },
			})
			.catch((error) => console.error("Timeline mutation failed:", error));
	};

	return (
		<DraggableItem
			name={item.name}
			preview={preview}
			dragData={{
				id: item.id,
				type: "media",
				mediaType: item.type,
				name: item.name,
				...(item.type !== "audio" && {
					targetElementTypes: [...MASKABLE_ELEMENT_TYPES],
				}),
			}}
			shouldShowPlusOnDrag={false}
			onAddToTimeline={({ currentTime }) =>
				addElementAtTime({ asset: item, startTime: currentTime })
			}
			variant="card"
			containerClassName="w-full"
			shouldShowLabel={false}
			isRounded={false}
			onDragStart={({ e }) => e.stopPropagation()}
		/>
	);
}

function formatDuration({ duration }: { duration: number }) {
	const min = Math.floor(duration / 60);
	const sec = Math.floor(duration % 60);
	return `${min}:${sec.toString().padStart(2, "0")}`;
}

function MediaDurationBadge({ duration }: { duration?: number }) {
	if (!duration) return null;

	return (
		<div className="absolute right-1 bottom-1 rounded bg-black/70 px-1 text-xs text-white">
			{formatDuration({ duration })}
		</div>
	);
}

function PluginBadges({ item }: { item: MediaAsset }) {
	const badges = injectionDispatcher
		.dispatch("ui.assetBadges", item)
		.map((badge, index) =>
			badge ? (
				// biome-ignore lint/suspicious/noArrayIndexKey: dispatcher registration order is stable for a given asset.
				<span key={`${item.id}-plugin-badge-${index}`}>{badge}</span>
			) : null,
		)
		.filter(Boolean);
	if (badges.length === 0) return null;
	return (
		<div className="absolute left-1 bottom-1 flex items-center gap-0.5 rounded bg-black/70 px-1 py-0.5 text-white">
			{badges}
		</div>
	);
}

function MediaDurationLabel({ duration }: { duration?: number }) {
	if (!duration) return null;

	return (
		<span className="text-xs opacity-70">{formatDuration({ duration })}</span>
	);
}

function MediaTypePlaceholder({
	icon,
	label,
	duration,
	variant,
}: {
	icon: IconSvgElement;
	label: string;
	duration?: number;
	variant: "muted" | "bordered";
}) {
	const iconClassName = cn("size-6", variant === "bordered" && "mb-1");

	return (
		<div
			className={cn(
				"text-muted-foreground flex size-full flex-col items-center justify-center rounded",
				variant === "muted" ? "bg-muted/30" : "border",
			)}
		>
			<HugeiconsIcon icon={icon} className={iconClassName} />
			<span className="text-xs">{label}</span>
			<MediaDurationLabel duration={duration} />
		</div>
	);
}

function MediaPreview({
	item,
	variant = "grid",
}: {
	item: MediaAsset;
	variant?: "grid" | "compact";
}) {
	const t = useT("editor.panels");
	const shouldShowDurationBadge = variant === "grid";

	if (item.type === "image") {
		return (
			<div className="relative flex size-full items-center justify-center bg-muted">
				<Image
					src={item.url ?? ""}
					alt={item.name}
					fill
					sizes="100vw"
					className="object-cover"
					loading="lazy"
					unoptimized
				/>
			</div>
		);
	}

	if (item.type === "video") {
		if (item.thumbnailUrl) {
			return (
				<div className="relative size-full bg-muted">
					<Image
						src={item.thumbnailUrl}
						alt={item.name}
						fill
						sizes="100vw"
						className="rounded object-cover"
						loading="lazy"
						unoptimized
					/>
					<PluginBadges item={item} />
					{shouldShowDurationBadge ? (
						<MediaDurationBadge duration={item.duration} />
					) : null}
				</div>
			);
		}

		return (
			<div className="relative size-full">
				<MediaTypePlaceholder
					icon={Video01Icon}
					label={t("assets.media.type.video")}
					duration={item.duration}
					variant="muted"
				/>
				<PluginBadges item={item} />
			</div>
		);
	}

	if (item.type === "audio") {
		return (
			<MediaTypePlaceholder
				icon={MusicNote03Icon}
				label={
					item.freesound
						? t("assets.media.freesound_label")
						: t("assets.media.type.audio")
				}
				duration={item.duration}
				variant="bordered"
			/>
		);
	}

	return (
		<MediaTypePlaceholder
			icon={Image02Icon}
			label={t("assets.media.type.unknown")}
			variant="muted"
		/>
	);
}
