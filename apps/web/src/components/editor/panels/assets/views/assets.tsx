"use client";

import Image from "next/image";
import { useT } from "@/lib/i18n";
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { PanelView } from "@/components/editor/panels/assets/views/base-panel";
import { MediaDragOverlay } from "@/components/editor/panels/assets/drag-overlay";
import { DraggableItem } from "@/components/editor/panels/assets/draggable-item";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { MediaSource } from "@rimecut/api";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/lib/timeline/creation";
import { type MediaTime, mediaTimeFromSeconds } from "@/lib/wasm";
import { useEditor } from "@/hooks/use-editor";
import { useFileUpload } from "@/hooks/use-file-upload";
import { invokeAction } from "@/lib/actions";
import { mediaFormatRegistry } from "@/lib/plugins/format-registry";
import { processMediaAssets } from "@/lib/media/processing";
import { showMediaUploadToast } from "@/lib/media/upload-toast";
import {
	SelectableItem,
	SelectableSurface,
	useSelection,
	useSelectionScope,
} from "@/lib/selection";
import { buildElementFromMedia } from "@/lib/timeline/element-utils";
import {
	type MediaSortKey,
	type MediaSortOrder,
	type MediaViewMode,
	useAssetsPanelStore,
} from "@/stores/assets-panel-store";
import { MASKABLE_ELEMENT_TYPES } from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import { cn } from "@/utils/ui";
import {
	CloudUploadIcon,
	Delete02Icon,
	GridViewIcon,
	LeftToRightListDashIcon,
	SortingOneNineIcon,
	Image02Icon,
	MusicNote03Icon,
	Video01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { exportImageAsset } from "@/lib/media/export-image-asset";
import { isExportSaveTargetPickerSupported } from "@/lib/export/save-target";
import {
	MEDIA_ORGANIZATION_EXTENSION,
	MEDIA_ROOT_FOLDER_ID,
	createMediaFolder,
	folderChildren,
	readMediaOrganization,
	removeMediaFolder,
	updateMediaFolder,
	type MediaFolder,
	type MediaOrganization,
} from "@/lib/media/folders";

export function MediaView() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const mediaFiles = useEditor((e) => e.media.getAssets());
	const activeProject = useEditor((e) => e.project.getActive());

	const {
		mediaViewMode,
		setMediaViewMode,
		highlightMediaId,
		clearHighlight,
		mediaSortBy,
		mediaSortOrder,
		setMediaSort,
	} = useAssetsPanelStore();

	const [isProcessing, setIsProcessing] = useState(false);
	const [progress, setProgress] = useState(0);
	const [selectedIds, setSelectedIds] = useState<string[]>([]);
	const [currentFolderId, setCurrentFolderId] = useState(MEDIA_ROOT_FOLDER_ID);
	const organization = useMemo(
		() => readMediaOrganization(activeProject?.settings),
		[activeProject?.settings],
	);
	const currentFolder = organization.folders.find(
		(folder) => folder.id === currentFolderId,
	) ??
		organization.folders[0] ?? {
			id: MEDIA_ROOT_FOLDER_ID,
			name: "Media",
			parentId: MEDIA_ROOT_FOLDER_ID,
		};
	const childFolders = folderChildren(organization, currentFolder.id);
	const persistOrganization = useCallback(
		(value: MediaOrganization) => {
			void editor.project
				.updateSettingsExtension({
					key: MEDIA_ORGANIZATION_EXTENSION,
					value,
				})
				.catch((error) =>
					toast.error(
						error instanceof Error
							? error.message
							: "Failed to update media folders",
					),
				);
		},
		[editor.project],
	);
	const handleCreateFolder = useCallback(() => {
		const name = window.prompt(t("assets.folders.create_prompt"));
		if (name)
			persistOrganization(
				createMediaFolder(organization, name, currentFolder.id),
			);
	}, [currentFolder.id, organization, persistOrganization, t]);
	const handleDeleteFolder = useCallback(() => {
		if (currentFolder.id === MEDIA_ROOT_FOLDER_ID) return;
		persistOrganization(removeMediaFolder(organization, currentFolder.id));
		setCurrentFolderId(currentFolder.parentId);
	}, [currentFolder, organization, persistOrganization]);
	const handleRenameFolder = useCallback(() => {
		if (currentFolder.id === MEDIA_ROOT_FOLDER_ID) return;
		const name = window.prompt(
			t("assets.folders.rename_prompt"),
			currentFolder.name,
		);
		if (name)
			persistOrganization(
				updateMediaFolder(organization, currentFolder.id, { name }),
			);
	}, [currentFolder, organization, persistOrganization, t]);

	const handleSelectionChange = useCallback(
		(state: { selectedIds: string[] }) => setSelectedIds(state.selectedIds),
		[],
	);

	const processSources = async ({ sources }: { sources: MediaSource[] }) => {
		if (sources.length === 0) return;
		if (!activeProject) {
			toast.error(t("assets.media.toast_no_active_project"));
			return;
		}

		setIsProcessing(true);
		setProgress(0);
		try {
			await showMediaUploadToast({
				filesCount: sources.length,
				promise: async () => {
					const processedAssets = await processMediaAssets({
						sources,
						onProgress: (progress: { progress: number }) =>
							setProgress(progress.progress),
					});
					const savedAssets: MediaAsset[] = [];
					for (const asset of processedAssets) {
						const saved = await editor.media.addMediaAsset({
							projectId: activeProject.metadata.id,
							asset,
						});
						if (saved) savedAssets.push(saved);
					}
					if (
						savedAssets.length > 0 &&
						currentFolder.id !== MEDIA_ROOT_FOLDER_ID
					) {
						const assetFolderIds = { ...organization.assetFolderIds };
						for (const asset of savedAssets)
							assetFolderIds[asset.id] = currentFolder.id;
						persistOrganization({ ...organization, assetFolderIds });
					}
					return {
						uploadedCount: savedAssets.length,
						assetNames: savedAssets.map((asset) => asset.name),
					};
				},
			});
		} catch (error) {
			console.error("Error processing files:", error);
		} finally {
			setIsProcessing(false);
			setProgress(0);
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

	const { isDragOver, dragProps, openFilePicker, fileInputProps } =
		useFileUpload({
			accept: fileAccept,
			multiple: true,
			onSourcesSelected: (sources) => processSources({ sources }),
		});

	const handleRemove = ({
		event,
		ids,
	}: {
		event: React.MouseEvent;
		ids: string[];
	}) => {
		event.stopPropagation();

		invokeAction("remove-media-assets", {
			projectId: activeProject.metadata.id,
			assetIds: ids,
		});
	};

	const handleRemoveSelected = useCallback(
		(event: React.MouseEvent) => {
			event.stopPropagation();
			if (selectedIds.length === 0 || !activeProject) return;
			invokeAction("remove-media-assets", {
				projectId: activeProject.metadata.id,
				assetIds: selectedIds,
			});
		},
		[selectedIds, activeProject],
	);

	const handleSort = ({ key }: { key: MediaSortKey }) => {
		if (mediaSortBy === key) {
			setMediaSort(key, mediaSortOrder === "asc" ? "desc" : "asc");
		} else {
			setMediaSort(key, "asc");
		}
	};

	const filteredMediaItems = useMemo(() => {
		const filtered = mediaFiles.filter(
			(item) =>
				!item.ephemeral &&
				(organization.assetFolderIds[item.id] ?? MEDIA_ROOT_FOLDER_ID) ===
					currentFolder.id,
		);

		filtered.sort((a, b) => {
			let valueA: string | number;
			let valueB: string | number;

			switch (mediaSortBy) {
				case "name":
					valueA = a.name.toLowerCase();
					valueB = b.name.toLowerCase();
					break;
				case "type":
					valueA = a.type;
					valueB = b.type;
					break;
				case "duration":
					valueA = a.duration || 0;
					valueB = b.duration || 0;
					break;
				case "size":
					valueA = a.size;
					valueB = b.size;
					break;
				default:
					return 0;
			}

			if (valueA < valueB) return mediaSortOrder === "asc" ? -1 : 1;
			if (valueA > valueB) return mediaSortOrder === "asc" ? 1 : -1;
			return 0;
		});

		return filtered;
	}, [
		currentFolder.id,
		mediaFiles,
		mediaSortBy,
		mediaSortOrder,
		organization.assetFolderIds,
	]);
	const orderedMediaIds = useMemo(() => {
		return filteredMediaItems.map((item) => item.id);
	}, [filteredMediaItems]);

	return (
		<>
			<input {...fileInputProps} data-testid="media-import-input" />

			<PanelView
				title={t("assets.header.title")}
				actions={
					<MediaActions
						mediaViewMode={mediaViewMode}
						setMediaViewMode={setMediaViewMode}
						isProcessing={isProcessing}
						sortBy={mediaSortBy}
						sortOrder={mediaSortOrder}
						onSort={handleSort}
						onImport={openFilePicker}
						selectedCount={selectedIds.length}
						onDeleteSelected={handleRemoveSelected}
						onCreateFolder={handleCreateFolder}
						onDeleteFolder={handleDeleteFolder}
						onRenameFolder={handleRenameFolder}
						folders={organization.folders}
						currentFolderId={currentFolder.id}
						onMoveSelected={(folderId) => {
							const assetFolderIds = { ...organization.assetFolderIds };
							for (const id of selectedIds) assetFolderIds[id] = folderId;
							persistOrganization({ ...organization, assetFolderIds });
						}}
					/>
				}
				className={cn(isDragOver && "bg-accent/30")}
				contentClassName="h-full"
				{...dragProps}
			>
				<FolderNavigation
					folders={childFolders}
					currentFolder={currentFolder}
					onOpen={(folder) => setCurrentFolderId(folder.id)}
					onRoot={() => setCurrentFolderId(MEDIA_ROOT_FOLDER_ID)}
					onParent={() => setCurrentFolderId(currentFolder.parentId)}
				/>
				{isDragOver || filteredMediaItems.length === 0 ? (
					childFolders.length === 0 || isDragOver ? (
						<MediaDragOverlay
							isVisible={true}
							isProcessing={isProcessing}
							progress={progress}
							onClick={openFilePicker}
						/>
					) : null
				) : (
					<SelectableSurface
						ariaLabel={t("assets.header.aria")}
						orderedIds={orderedMediaIds}
						revealId={highlightMediaId}
						onRevealComplete={clearHighlight}
						onSelectionChange={handleSelectionChange}
					>
						<MediaScopeRegistrar />
						<MediaItemList
							items={filteredMediaItems}
							mode={mediaViewMode}
							onRemove={handleRemove}
						/>
					</SelectableSurface>
				)}
			</PanelView>
		</>
	);
}

function MediaScopeRegistrar() {
	useSelectionScope();
	return null;
}

function MediaAssetDraggable({
	item,
	preview,
	variant,
	isRounded,
}: {
	item: MediaAsset;
	preview: React.ReactNode;
	variant: "card" | "compact";
	isRounded?: boolean;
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
			variant={variant}
			isRounded={isRounded}
		/>
	);
}

function MediaItemWithContextMenu({
	item,
	children,
	onRemove,
}: {
	item: MediaAsset;
	children: React.ReactNode;
	onRemove: ({
		event,
		ids,
	}: {
		event: React.MouseEvent;
		ids: string[];
	}) => void;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const [isExporting, setIsExporting] = useState(false);
	const handleExport = async () => {
		if (isExporting) return;
		if (!isExportSaveTargetPickerSupported()) {
			toast.error(t("assets.context_menu.export_unsupported"));
			return;
		}
		setIsExporting(true);
		try {
			const asset = editor.media
				.getAssets()
				.find((asset) => asset.id === item.id);
			if (!asset) throw new Error("Media asset is unavailable");
			const filename = await exportImageAsset(asset);
			if (filename) toast.success(t("assets.context_menu.export_saved"));
		} catch (error) {
			toast.error(t("assets.context_menu.export_failed"), {
				description: error instanceof Error ? error.message : undefined,
			});
		} finally {
			setIsExporting(false);
		}
	};
	const { isSelected, selectedIds } = useSelection();
	const idsToDelete = isSelected(item.id) ? selectedIds : [item.id];
	const deleteLabel =
		idsToDelete.length > 1
			? t("assets.context_menu.delete_many", { count: idsToDelete.length })
			: t("assets.context_menu.delete_one");

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
			<ContextMenuContent>
				<ContextMenuItem
					disabled={item.type !== "image" || isExporting}
					onSelect={() => void handleExport()}
				>
					{t("assets.context_menu.export_clips")}
				</ContextMenuItem>
				<ContextMenuItem
					variant="destructive"
					onClick={(event: React.MouseEvent<HTMLDivElement>) =>
						onRemove({ event, ids: idsToDelete })
					}
				>
					{deleteLabel}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}

function MediaItemList({
	items,
	mode,
	onRemove,
}: {
	items: MediaAsset[];
	mode: MediaViewMode;
	onRemove: ({
		event,
		ids,
	}: {
		event: React.MouseEvent;
		ids: string[];
	}) => void;
}) {
	const isGrid = mode === "grid";

	return (
		<div
			className={cn(isGrid ? "grid gap-4" : "flex flex-col gap-1.5")}
			style={
				isGrid ? { gridTemplateColumns: "repeat(auto-fill, 7rem)" } : undefined
			}
		>
			{items.map((item) => (
				<MediaItemWithContextMenu item={item} onRemove={onRemove} key={item.id}>
					<SelectableItem
						className={cn(!isGrid && "w-full")}
						id={item.id}
						data-testid={`media-item-${item.id}`}
					>
						<MediaAssetDraggable
							item={item}
							preview={
								<MediaPreview
									item={item}
									variant={isGrid ? "grid" : "compact"}
								/>
							}
							variant={isGrid ? "card" : "compact"}
							isRounded={isGrid ? false : undefined}
						/>
					</SelectableItem>
				</MediaItemWithContextMenu>
			))}
		</div>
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
		.dispatch("ui.assetBadges", item as unknown as Record<string, unknown>)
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
				<div className="relative size-full">
					<Image
						src={item.thumbnailUrl}
						alt={item.name}
						fill
						sizes="100vw"
						className="rounded object-cover"
						loading="lazy"
						unoptimized
					/>
					{shouldShowDurationBadge ? (
						<MediaDurationBadge duration={item.duration} />
					) : null}
					<PluginBadges item={item} />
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

function MediaActions({
	mediaViewMode,
	setMediaViewMode,
	isProcessing,
	sortBy,
	sortOrder,
	onSort,
	onImport,
	selectedCount,
	onDeleteSelected,
	onCreateFolder,
	onDeleteFolder,
	onRenameFolder,
	folders,
	currentFolderId,
	onMoveSelected,
}: {
	mediaViewMode: MediaViewMode;
	setMediaViewMode: (mode: MediaViewMode) => void;
	isProcessing: boolean;
	sortBy: MediaSortKey;
	sortOrder: MediaSortOrder;
	onSort: ({ key }: { key: MediaSortKey }) => void;
	onImport: () => void;
	selectedCount: number;
	onDeleteSelected: (event: React.MouseEvent) => void;
	onCreateFolder: () => void;
	onDeleteFolder: () => void;
	onRenameFolder: () => void;
	folders: MediaFolder[];
	currentFolderId: string;
	onMoveSelected: (folderId: string) => void;
}) {
	const t = useT("editor.panels");
	return (
		<div className="flex flex-wrap items-center gap-1.5">
			<TooltipProvider>
				<Button
					size="sm"
					variant="ghost"
					onClick={onCreateFolder}
					disabled={isProcessing}
				>
					{t("assets.folders.new")}
				</Button>
				{currentFolderId !== MEDIA_ROOT_FOLDER_ID && (
					<Button
						size="sm"
						variant="ghost"
						onClick={onDeleteFolder}
						disabled={isProcessing}
					>
						{t("assets.folders.delete")}
					</Button>
				)}
				{currentFolderId !== MEDIA_ROOT_FOLDER_ID && (
					<Button
						size="sm"
						variant="ghost"
						onClick={onRenameFolder}
						disabled={isProcessing}
					>
						{t("assets.folders.rename")}
					</Button>
				)}
				{selectedCount > 0 && (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								size="icon"
								variant="ghost"
								onClick={onDeleteSelected}
								className="text-destructive hover:text-destructive items-center justify-center"
							>
								<HugeiconsIcon icon={Delete02Icon} />
							</Button>
						</TooltipTrigger>
						<TooltipContent>
							<p>
								{t("assets.actions.delete_selected_tooltip", {
									count: selectedCount,
								})}
							</p>
						</TooltipContent>
					</Tooltip>
				)}
				{selectedCount > 0 && folders.length > 1 && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button size="sm" variant="ghost">
								{t("assets.folders.move")}
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							{folders.map((folder) => (
								<DropdownMenuItem
									key={folder.id}
									onClick={() => onMoveSelected(folder.id)}
								>
									{folder.name}
								</DropdownMenuItem>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							size="icon"
							variant="ghost"
							onClick={() =>
								setMediaViewMode(mediaViewMode === "grid" ? "list" : "grid")
							}
							disabled={isProcessing}
							className="items-center justify-center"
						>
							{mediaViewMode === "grid" ? (
								<HugeiconsIcon icon={LeftToRightListDashIcon} />
							) : (
								<HugeiconsIcon icon={GridViewIcon} />
							)}
						</Button>
					</TooltipTrigger>
					<TooltipContent>
						<p>
							{mediaViewMode === "grid"
								? t("assets.actions.switch_to_list")
								: t("assets.actions.switch_to_grid")}
						</p>
					</TooltipContent>
				</Tooltip>
				<Tooltip>
					<DropdownMenu>
						<TooltipTrigger asChild>
							<DropdownMenuTrigger asChild>
								<Button
									size="icon"
									variant="ghost"
									disabled={isProcessing}
									className="items-center justify-center"
								>
									<HugeiconsIcon icon={SortingOneNineIcon} />
								</Button>
							</DropdownMenuTrigger>
						</TooltipTrigger>
						<DropdownMenuContent align="end">
							<SortMenuItem
								label={t("assets.sort_key.name")}
								sortKey="name"
								currentSortBy={sortBy}
								currentSortOrder={sortOrder}
								onSort={onSort}
							/>
							<SortMenuItem
								label={t("assets.sort_key.type")}
								sortKey="type"
								currentSortBy={sortBy}
								currentSortOrder={sortOrder}
								onSort={onSort}
							/>
							<SortMenuItem
								label={t("assets.sort_key.duration")}
								sortKey="duration"
								currentSortBy={sortBy}
								currentSortOrder={sortOrder}
								onSort={onSort}
							/>
							<SortMenuItem
								label={t("assets.sort_key.size")}
								sortKey="size"
								currentSortBy={sortBy}
								currentSortOrder={sortOrder}
								onSort={onSort}
							/>
						</DropdownMenuContent>
					</DropdownMenu>
					<TooltipContent>
						<p>
							{t("assets.actions.sort_by", {
								key: t(`assets.sort_key.${sortBy}`),
								order: t(`assets.sort_order.${sortOrder}`),
							})}
						</p>
					</TooltipContent>
				</Tooltip>
			</TooltipProvider>
			<Button
				variant="outline"
				onClick={onImport}
				disabled={isProcessing}
				data-testid="import-media-button"
				className="items-center justify-center gap-1.5"
			>
				<HugeiconsIcon icon={CloudUploadIcon} />
				{t("assets.actions.import")}
			</Button>
		</div>
	);
}

function FolderNavigation({
	folders,
	currentFolder,
	onOpen,
	onRoot,
	onParent,
}: {
	folders: MediaFolder[];
	currentFolder: MediaFolder;
	onOpen: (folder: MediaFolder) => void;
	onRoot: () => void;
	onParent: () => void;
}) {
	const t = useT("editor.panels");
	return (
		<div className="mb-3 flex flex-wrap items-center gap-1.5 border-b pb-2">
			<Button size="sm" variant="ghost" onClick={onRoot}>
				{t("assets.folders.root")}
			</Button>
			{currentFolder.id !== MEDIA_ROOT_FOLDER_ID && (
				<Button size="sm" variant="ghost" onClick={onParent}>
					..
				</Button>
			)}
			<span className="text-muted-foreground">/</span>
			<span className="text-sm font-medium">{currentFolder.name}</span>
			{folders.map((folder) => (
				<Button
					key={folder.id}
					size="sm"
					variant="ghost"
					onClick={() => onOpen(folder)}
				>
					{folder.name}
				</Button>
			))}
		</div>
	);
}

function SortMenuItem({
	label,
	sortKey,
	currentSortBy,
	currentSortOrder,
	onSort,
}: {
	label: string;
	sortKey: MediaSortKey;
	currentSortBy: MediaSortKey;
	currentSortOrder: MediaSortOrder;
	onSort: ({ key }: { key: MediaSortKey }) => void;
}) {
	const isActive = currentSortBy === sortKey;
	const arrow = isActive ? (currentSortOrder === "asc" ? "↑" : "↓") : "";

	return (
		<DropdownMenuItem onClick={() => onSort({ key: sortKey })}>
			{label} {arrow}
		</DropdownMenuItem>
	);
}
