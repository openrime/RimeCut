"use client";

import {
	ChonkyActions,
	ChonkyIconName,
	FileHelper,
	FullFileBrowser,
	reduxActions,
	selectClipboard,
	selectCurrentFolder,
	selectInstanceId,
	selectOptionValue,
	selectSortOrder,
	thunkRequestFileAction,
} from "chonky2";
import type {
	ChonkyIconProps,
	FileAction,
	FileActionHandler,
	FileBrowserHandle,
} from "chonky2";
import {
	ArrowDown,
	ArrowLeft,
	ArrowRight,
	ArrowUp,
	Check,
	ChevronDown,
	ChevronRight,
	ClipboardPaste,
	Download,
	File,
	Folder,
	FolderOpen,
	FolderPlus,
	Grid2X2,
	Import,
	ListTree,
	LoaderCircle,
	Pencil,
	Scissors,
	Search,
	Trash2,
	X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { useLocale, useT } from "@/lib/i18n";
import {
	buildMediaBrowser,
	collectAncestorFolderIds,
	deleteMediaBrowserFolders,
	mediaBrowserId,
	moveMediaBrowserEntries,
	renameMediaBrowserFolders,
} from "@/lib/media/file-browser";
import type { MediaBrowserEntry } from "@/lib/media/file-browser";
import type { MediaOrganization } from "@/lib/media/folders";
import { createMediaFolder, MEDIA_ROOT_FOLDER_ID } from "@/lib/media/folders";
import type { MediaAsset } from "@/lib/media/types";
import { exportImageAsset } from "@/lib/media/export-image-asset";
import { isExportSaveTargetPickerSupported } from "@/lib/export/save-target";
import { activateScope } from "@/lib/selection/scope";
import { useAssetsPanelStore } from "@/stores/assets-panel-store";
import type { MediaSortKey, MediaViewMode } from "@/stores/assets-panel-store";
import "./media-file-browser.css";

const SHOW_FOLDERS_FIRST_OPTION_ID = "rimecut_show_folders_first";

const PreviewContext = createContext<{
	assets: Map<string, MediaAsset>;
	treeEntries: Map<string, MediaBrowserEntry>;
	isTreeView: boolean;
	onToggleFolder: (folderId: string) => void;
	formatExpandLabel: (name: string, expanded: boolean) => string;
	renderPreview: (asset: MediaAsset) => ReactNode;
} | null>(null);

const browserIcons: Record<string, LucideIcon | undefined> = {
	[ChonkyIconName.folder]: Folder,
	[ChonkyIconName.folderOpen]: FolderOpen,
	[ChonkyIconName.folderCreate]: FolderPlus,
	[ChonkyIconName.goBack]: ArrowLeft,
	[ChonkyIconName.goForward]: ArrowRight,
	[ChonkyIconName.openParentFolder]: ArrowUp,
	[ChonkyIconName.folderChainSeparator]: ChevronRight,
	[ChonkyIconName.dropdown]: ChevronDown,
	[ChonkyIconName.openFiles]: FolderOpen,
	[ChonkyIconName.rename]: Pencil,
	[ChonkyIconName.trash]: Trash2,
	[ChonkyIconName.upload]: Import,
	[ChonkyIconName.download]: Download,
	[ChonkyIconName.cut]: Scissors,
	[ChonkyIconName.paste]: ClipboardPaste,
	[ChonkyIconName.search]: Search,
	[ChonkyIconName.close]: X,
	[ChonkyIconName.clearSelection]: X,
	[ChonkyIconName.selectAllFiles]: Check,
	[ChonkyIconName.list]: ListTree,
	[ChonkyIconName.smallThumbnail]: Grid2X2,
	[ChonkyIconName.sortAsc]: ArrowUp,
	[ChonkyIconName.sortDesc]: ArrowDown,
	[ChonkyIconName.toggleOn]: Check,
	[ChonkyIconName.toggleOff]: X,
	[ChonkyIconName.loading]: LoaderCircle,
};

const sortActionIds: Record<MediaSortKey, string> = {
	name: ChonkyActions.SortFilesByName.id,
	size: ChonkyActions.SortFilesBySize.id,
	type: "rimecut-sort-media-type",
	duration: "rimecut-sort-media-duration",
};
const disabledDefaultActions = [
	ChonkyActions.ToggleHiddenFiles.id,
	ChonkyActions.SortFilesByDate.id,
	ChonkyActions.ToggleShowFoldersFirst.id,
];

export function MediaBrowserIcon({ icon, className, style }: ChonkyIconProps) {
	const previews = useContext(PreviewContext);
	const treeEntry = previews?.isTreeView
		? previews.treeEntries.get(icon)
		: undefined;
	if (treeEntry && previews) {
		const isExpanded = Boolean(treeEntry.expanded);
		const label = previews.formatExpandLabel(treeEntry.name, isExpanded);
		const asset =
			treeEntry.kind === "asset" ? previews.assets.get(icon) : undefined;
		const FolderIcon =
			isExpanded && treeEntry.hasChildren ? FolderOpen : Folder;
		return (
			<div
				className="rimecut-media-tree-lead"
				data-tree-depth={treeEntry.depth}
				style={
					{
						"--rimecut-tree-depth": treeEntry.depth,
					} as CSSProperties
				}
			>
				{treeEntry.kind === "folder" && treeEntry.hasChildren ? (
					<button
						type="button"
						className="rimecut-media-tree-toggle"
						data-testid={`media-tree-toggle-${treeEntry.sourceId}`}
						aria-label={label}
						title={label}
						aria-expanded={isExpanded}
						onClick={(event) => {
							event.preventDefault();
							event.stopPropagation();
							previews.onToggleFolder(treeEntry.sourceId);
						}}
						onDoubleClick={(event) => {
							event.preventDefault();
							event.stopPropagation();
						}}
						onMouseDown={(event) => {
							event.stopPropagation();
						}}
					>
						{isExpanded ? (
							<ChevronDown size={14} aria-hidden />
						) : (
							<ChevronRight size={14} aria-hidden />
						)}
					</button>
				) : (
					<span className="rimecut-media-tree-spacer" aria-hidden />
				)}
				{asset ? (
					<div
						className="rimecut-media-browser-preview"
						data-testid={`media-item-${asset.id}`}
					>
						{previews.renderPreview(asset)}
					</div>
				) : (
					<FolderIcon
						className="rimecut-media-tree-folder-icon"
						size={18}
						aria-hidden
					/>
				)}
			</div>
		);
	}
	const asset = previews?.assets.get(icon);
	if (asset && previews) {
		return (
			<div
				className="rimecut-media-browser-preview"
				data-testid={`media-item-${asset.id}`}
			>
				{previews.renderPreview(asset)}
			</div>
		);
	}
	const Icon = browserIcons[icon] ?? File;
	return (
		<Icon
			className={className}
			style={style}
			size="1em"
			aria-hidden
			data-testid={
				icon === ChonkyIconName.upload ? "media-import-icon" : undefined
			}
		/>
	);
}

export function MediaFileBrowser({
	organization,
	assets,
	currentFolderId,
	onOpenFolder,
	onUpdateOrganization,
	onDeleteAssets,
	onImport,
	onDropFiles,
	renderPreview,
	isProcessing,
}: {
	organization: MediaOrganization;
	assets: MediaAsset[];
	currentFolderId: string;
	onOpenFolder: (folderId: string) => void;
	onUpdateOrganization: (value: MediaOrganization) => Promise<void>;
	onDeleteAssets: (ids: string[]) => void;
	onImport: (targetFolderId?: string) => void;
	onDropFiles: (files: File[], folderId: string) => Promise<void>;
	renderPreview: (asset: MediaAsset) => ReactNode;
	isProcessing: boolean;
}) {
	const t = useT("editor.panels");
	const locale = useLocale();
	const { resolvedTheme } = useTheme();
	const browserRef = useRef<FileBrowserHandle>(null);
	const mutationRef = useRef(false);
	const pendingCreatedFolderIdRef = useRef<string | null>(null);
	const [isMutating, setIsMutating] = useState(false);
	const [hasSelection, setHasSelection] = useState(false);
	const [foldersFirst, setFoldersFirst] = useState(true);
	const [searchQuery, setSearchQuery] = useState("");
	const [expandedFolderIds, setExpandedFolderIds] = useState<
		ReadonlySet<string>
	>(() => new Set());
	const {
		mediaViewMode,
		setMediaViewMode,
		highlightMediaId,
		clearHighlight,
		mediaSortBy,
		mediaSortOrder,
		setMediaSort,
	} = useAssetsPanelStore();
	const mediaViewModeRef = useRef<MediaViewMode>(mediaViewMode);
	mediaViewModeRef.current = mediaViewMode;
	const initialSort = useRef({ key: mediaSortBy, order: mediaSortOrder });
	const didRestoreSort = useRef(false);

	const expandFolders = useCallback((folderIds: Iterable<string>) => {
		setExpandedFolderIds((previous) => {
			let next: Set<string> | undefined;
			for (const id of folderIds) {
				if (id === MEDIA_ROOT_FOLDER_ID || previous.has(id)) continue;
				next ??= new Set(previous);
				next.add(id);
			}
			return next ?? previous;
		});
	}, []);

	const toggleFolderExpanded = useCallback((folderId: string) => {
		if (folderId === MEDIA_ROOT_FOLDER_ID) return;
		setExpandedFolderIds((previous) => {
			const next = new Set(previous);
			if (next.has(folderId)) next.delete(folderId);
			else next.add(folderId);
			return next;
		});
	}, []);

	const model = useMemo(
		() =>
			buildMediaBrowser({
				organization,
				assets,
				currentFolderId,
				rootName: t("assets.folders.root"),
				viewMode: mediaViewMode,
				expandedFolderIds,
				sortBy: mediaSortBy,
				sortOrder: mediaSortOrder,
				foldersFirst,
				searchQuery,
			}),
		[
			organization,
			assets,
			currentFolderId,
			t,
			mediaViewMode,
			expandedFolderIds,
			mediaSortBy,
			mediaSortOrder,
			foldersFirst,
			searchQuery,
		],
	);
	const modelRef = useRef(model);
	modelRef.current = model;

	const isTreeView = mediaViewMode === "tree";
	const browserFiles = useMemo(
		() =>
			model.files.map((file) =>
				isTreeView || file.kind === "asset" ? { ...file, icon: file.id } : file,
			),
		[model.files, isTreeView],
	);
	const treeEntries = useMemo(
		() => new Map(model.files.map((entry) => [entry.id, entry])),
		[model.files],
	);
	const formatExpandLabel = useCallback(
		(name: string, expanded: boolean) =>
			t(expanded ? "assets.folders.collapse" : "assets.folders.expand", {
				name,
			}),
		[t],
	);
	const previewContext = useMemo(
		() => ({
			assets: new Map(
				assets.map((asset) => [mediaBrowserId("asset", asset.id), asset]),
			),
			treeEntries,
			isTreeView,
			onToggleFolder: toggleFolderExpanded,
			formatExpandLabel,
			renderPreview,
		}),
		[
			assets,
			treeEntries,
			isTreeView,
			toggleFolderExpanded,
			formatExpandLabel,
			renderPreview,
		],
	);
	const busy = isProcessing || isMutating;
	const fileActions = useMemo<FileAction[]>(
		() => [
			ChonkyActions.CreateFolder,
			ChonkyActions.UploadFiles,
			{
				...ChonkyActions.RenameFile,
				button: { ...ChonkyActions.RenameFile.button, toolbar: false },
			},
			{
				...ChonkyActions.DeleteFiles,
				button: {
					name: t("assets.browser.delete"),
					tooltip: t("assets.browser.delete"),
					icon: ChonkyIconName.trash,
					iconOnly: true,
					toolbar: true,
					contextMenu: true,
				},
			},
			{
				...ChonkyActions.CutFiles,
				effect: ({ state, reduxDispatch }) => {
					const files = state.selectedFilesForAction;
					if (files.length === 0) return;
					const entries = modelRef.current.entries;
					const parentIds = new Set(
						files.map((file) => entries.get(file.id)?.parentFolderId),
					);
					const commonParentId =
						parentIds.size === 1 ? [...parentIds][0] : undefined;
					const source = commonParentId
						? (entries.get(mediaBrowserId("folder", commonParentId)) ?? null)
						: null;
					reduxDispatch(
						reduxActions.setClipboard({
							mode: "cut",
							files,
							source,
						}),
					);
				},
			},
			{
				...ChonkyActions.PasteFiles,
				effect: ({ state, reduxDispatch, getReduxState }) => {
					const reduxState = getReduxState();
					const clipboard = selectClipboard(reduxState);
					if (!clipboard) return true;
					const currentFolder = selectCurrentFolder(reduxState) ?? null;
					const trigger = state.contextMenuTriggerFile;
					const selectedSingle =
						mediaViewModeRef.current === "tree" &&
						state.selectedFiles.length === 1
							? state.selectedFiles[0]
							: null;
					const candidate =
						trigger?.isDir && FileHelper.isDroppable(trigger)
							? trigger
							: selectedSingle?.isDir &&
									FileHelper.isDroppable(selectedSingle) &&
									!clipboard.files.some((file) => file.id === selectedSingle.id)
								? selectedSingle
								: currentFolder;
					if (!FileHelper.isDroppable(candidate) || !candidate) return true;
					const filesToMove = clipboard.files.filter(
						(file) => file.id !== candidate.id,
					);
					if (filesToMove.length === 0) return true;
					if (
						clipboard.mode === "cut" &&
						clipboard.source?.id === candidate.id
					) {
						reduxDispatch(reduxActions.setClipboard(null));
						return true;
					}
					reduxDispatch(reduxActions.setClipboard(null));
					reduxDispatch(
						thunkRequestFileAction(ChonkyActions.MoveFiles, {
							sourceInstanceId: selectInstanceId(reduxState),
							source: clipboard.source ?? null,
							draggedFile: filesToMove[0],
							selectedFiles: filesToMove,
							destination: candidate,
							copy: false,
							files: filesToMove,
						}),
					);
					return true;
				},
			},
			{
				...ChonkyActions.EnableGridView,
				fileViewConfig: {
					...ChonkyActions.EnableGridView.fileViewConfig,
					entryWidth: 112,
					entryHeight: 128,
				},
			},
			{
				...ChonkyActions.EnableListView,
				fileViewConfig: {
					...ChonkyActions.EnableListView.fileViewConfig,
					entryHeight: 64,
				},
			},
			{
				id: ChonkyActions.ToggleShowFoldersFirst.id,
				option: {
					id: SHOW_FOLDERS_FIRST_OPTION_ID,
					defaultValue: true,
				},
				button: {
					...ChonkyActions.ToggleShowFoldersFirst.button,
				},
				effect: ({ getReduxState }) => {
					setFoldersFirst(
						Boolean(
							selectOptionValue(SHOW_FOLDERS_FIRST_OPTION_ID)(getReduxState()),
						),
					);
				},
			},
			...(["name", "size", "type", "duration"] as const).map(
				(key): FileAction => ({
					id: sortActionIds[key],
					// Entries are hierarchically sorted per directory level in buildMediaBrowser.
					sortKeySelector: () => 0,
					button: {
						name: t(`assets.sort_key.${key}`),
						toolbar: true,
						group: "Options",
					},
					effect: ({ getReduxState }) => {
						setMediaSort(
							key,
							selectSortOrder(getReduxState()) === "desc" ? "desc" : "asc",
						);
					},
				}),
			),
			{
				...ChonkyActions.DownloadFiles,
				fileFilter: (file) => {
					const asset = file && previewContext.assets.get(file.id);
					return Boolean(
						asset?.type === "image" && isExportSaveTargetPickerSupported(),
					);
				},
				button: {
					...ChonkyActions.DownloadFiles.button,
					name: t("assets.context_menu.export_clips"),
				},
			},
		],
		[t, previewContext.assets, setMediaSort],
	);
	useEffect(() => {
		if (didRestoreSort.current || !browserRef.current) return;
		let cancelled = false;
		// Chonky's default-sort effect toggles the order. Start unsorted and restore
		// after its action registration, once across React Strict Mode's effect replay.
		queueMicrotask(() => {
			const browser = browserRef.current;
			if (cancelled || didRestoreSort.current || !browser) return;
			const action = fileActions.find(
				(action) => action.id === sortActionIds[initialSort.current.key],
			);
			if (!action) return;
			didRestoreSort.current = true;
			void browser.requestFileAction(action, undefined);
			if (initialSort.current.order === "desc")
				void browser.requestFileAction(action, undefined);
		});
		return () => {
			cancelled = true;
		};
	}, [fileActions]);

	useEffect(() => {
		const createdId = pendingCreatedFolderIdRef.current;
		if (!createdId) return;
		if (!browserFiles.some((file) => file.id === createdId)) return;
		pendingCreatedFolderIdRef.current = null;
		const renameAction = fileActions.find(
			(action) => action.id === ChonkyActions.RenameFile.id,
		);
		const browser = browserRef.current;
		if (!browser || !renameAction) return;
		queueMicrotask(() => {
			browser.setFileSelection(new Set([createdId]));
			void browser.requestFileAction(renameAction, undefined);
		});
	}, [browserFiles, fileActions]);

	useEffect(() => {
		if (!hasSelection) return;
		return activateScope({
			entry: {
				hasSelection: () =>
					(browserRef.current?.getFileSelection().size ?? 0) > 0,
				clear: () => browserRef.current?.setFileSelection(new Set()),
			},
		});
	}, [hasSelection]);

	useEffect(() => {
		if (!highlightMediaId) return;
		const asset = assets.find(
			(asset) => asset.id === highlightMediaId && !asset.ephemeral,
		);
		if (!asset) return;
		const folderId =
			organization.assetFolderIds[asset.id] ?? MEDIA_ROOT_FOLDER_ID;
		const targetBrowserId = mediaBrowserId("asset", asset.id);
		if (mediaViewMode === "tree") {
			const { folderIds, withinStopFolder } = collectAncestorFolderIds(
				organization,
				folderId,
				model.currentFolderId,
			);
			if (!withinStopFolder && model.currentFolderId !== MEDIA_ROOT_FOLDER_ID) {
				const allAncestors = collectAncestorFolderIds(
					organization,
					folderId,
					MEDIA_ROOT_FOLDER_ID,
				).folderIds;
				expandFolders(allAncestors);
				onOpenFolder(MEDIA_ROOT_FOLDER_ID);
				return;
			}
			const missingExpanded = folderIds.some(
				(id) => !expandedFolderIds.has(id),
			);
			if (missingExpanded) {
				expandFolders(folderIds);
				return;
			}
			browserRef.current?.revealFiles([targetBrowserId]);
			clearHighlight();
			return;
		}
		if (folderId !== model.currentFolderId) {
			onOpenFolder(folderId);
			return;
		}
		browserRef.current?.revealFiles([targetBrowserId]);
		clearHighlight();
	}, [
		highlightMediaId,
		assets,
		organization,
		mediaViewMode,
		expandedFolderIds,
		expandFolders,
		model.currentFolderId,
		onOpenFolder,
		clearHighlight,
	]);

	const resolveContextualFolderId = (selectedEntries: MediaBrowserEntry[]) => {
		if (mediaViewMode !== "tree" || selectedEntries.length !== 1) {
			return model.currentFolderId;
		}
		const single = selectedEntries[0];
		return single.kind === "folder" ? single.sourceId : single.parentFolderId;
	};

	const handleTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!isTreeView || busy) return;
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
			return;
		}
		if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
		const target = event.target;
		if (
			target instanceof HTMLInputElement ||
			target instanceof HTMLTextAreaElement ||
			(target instanceof HTMLElement && target.isContentEditable)
		) {
			return;
		}
		const selection = browserRef.current?.getFileSelection();
		if (!selection || selection.size !== 1) return;
		const selectedId = [...selection][0];
		const entry = treeEntries.get(selectedId);
		if (!entry) return;
		if (event.key === "ArrowRight") {
			if (
				entry.kind === "folder" &&
				entry.hasChildren &&
				!expandedFolderIds.has(entry.sourceId)
			) {
				event.preventDefault();
				event.stopPropagation();
				expandFolders([entry.sourceId]);
			}
			return;
		}
		if (
			entry.kind === "folder" &&
			entry.hasChildren &&
			expandedFolderIds.has(entry.sourceId)
		) {
			event.preventDefault();
			event.stopPropagation();
			toggleFolderExpanded(entry.sourceId);
			return;
		}
		if (entry.parentFolderId !== model.currentFolderId) {
			const parentBrowserId = mediaBrowserId("folder", entry.parentFolderId);
			if (treeEntries.has(parentBrowserId)) {
				event.preventDefault();
				event.stopPropagation();
				browserRef.current?.revealFiles([parentBrowserId]);
			}
		}
	};

	const handleAction: FileActionHandler = async (data) => {
		if (data.id === ChonkyActions.ChangeSelection.id) {
			setHasSelection(data.payload.selection.size > 0);
			return;
		}
		if (data.id === ChonkyActions.ChangeSearch.id) {
			setSearchQuery(data.payload.searchString);
			return;
		}
		if (data.id === ChonkyActions.EnableGridView.id) {
			setMediaViewMode("grid");
			return;
		}
		if (data.id === ChonkyActions.EnableListView.id) {
			if (model.currentFolderId !== MEDIA_ROOT_FOLDER_ID) {
				const ancestors = collectAncestorFolderIds(
					organization,
					model.currentFolderId,
					MEDIA_ROOT_FOLDER_ID,
				).folderIds;
				expandFolders(ancestors);
				onOpenFolder(MEDIA_ROOT_FOLDER_ID);
			}
			setMediaViewMode("tree");
			return;
		}
		if (data.id === ChonkyActions.OpenFiles.id) {
			const target = data.payload.targetFile ?? data.payload.files[0];
			const entry = target && model.entries.get(target.id);
			if (entry?.kind !== "folder" || busy) return;
			const isChainNavigation = model.folderChain.some(
				(item) => item.id === entry.id,
			);
			if (mediaViewMode === "tree" && !isChainNavigation) {
				if (entry.hasChildren) toggleFolderExpanded(entry.sourceId);
				return;
			}
			onOpenFolder(entry.sourceId);
			return;
		}
		if (busy || mutationRef.current) return;
		const selected = data.state.selectedFilesForAction.flatMap((file) => {
			const entry = model.entries.get(file.id);
			return entry ? [entry] : [];
		});
		const selectedAll = data.state.selectedFiles.flatMap((file) => {
			const entry = model.entries.get(file.id);
			return entry ? [entry] : [];
		});
		if (data.id === ChonkyActions.UploadFiles.id) {
			const targetFolderId = resolveContextualFolderId(selectedAll);
			if (mediaViewMode === "tree" && targetFolderId !== MEDIA_ROOT_FOLDER_ID) {
				expandFolders([targetFolderId]);
			}
			onImport(targetFolderId);
			return;
		}
		if (data.id === ChonkyActions.DropFiles.id) {
			const destination = model.entries.get(data.payload.destination.id);
			if (destination?.kind !== "folder") return;
			mutationRef.current = true;
			setIsMutating(true);
			try {
				if (
					mediaViewMode === "tree" &&
					destination.sourceId !== MEDIA_ROOT_FOLDER_ID
				) {
					expandFolders([destination.sourceId]);
				}
				await onDropFiles(data.payload.files, destination.sourceId);
			} catch (error) {
				toast.error(t("assets.browser.failed"), {
					description: error instanceof Error ? error.message : undefined,
				});
			} finally {
				mutationRef.current = false;
				setIsMutating(false);
			}
			return;
		}
		let updated: MediaOrganization | undefined;
		let deletedAssetIds: string[] = [];
		try {
			if (data.id === ChonkyActions.DownloadFiles.id) {
				mutationRef.current = true;
				setIsMutating(true);
				for (const entry of selected) {
					const asset = previewContext.assets.get(entry.id);
					if (asset?.type !== "image") continue;
					const filename = await exportImageAsset(asset);
					if (filename) toast.success(t("assets.context_menu.export_saved"));
				}
				return;
			} else if (data.id === ChonkyActions.CreateFolder.id) {
				const parentFolderId = resolveContextualFolderId(selectedAll);
				const existingFolderIds = new Set(
					organization.folders.map((folder) => folder.id),
				);
				updated = createMediaFolder(
					organization,
					t("assets.folders.new"),
					parentFolderId,
				);
				const createdFolder = updated.folders.find(
					(folder) => !existingFolderIds.has(folder.id),
				);
				pendingCreatedFolderIdRef.current = createdFolder
					? mediaBrowserId("folder", createdFolder.id)
					: null;
				if (
					mediaViewMode === "tree" &&
					parentFolderId !== MEDIA_ROOT_FOLDER_ID
				) {
					expandFolders([parentFolderId]);
				}
			} else if (data.id === ChonkyActions.ChangeFileName.id) {
				const entry = model.entries.get(data.payload.file.id);
				if (entry)
					updated = renameMediaBrowserFolders(
						organization,
						[entry],
						data.payload.name,
					);
			} else if (data.id === ChonkyActions.DeleteFiles.id) {
				const deletedFolderIds = selected
					.filter((entry) => entry.kind === "folder")
					.map((entry) => entry.sourceId);
				updated = deleteMediaBrowserFolders(organization, selected);
				deletedAssetIds = selected
					.filter((entry) => entry.kind === "asset")
					.map((entry) => entry.sourceId);
				if (deletedFolderIds.length > 0) {
					setExpandedFolderIds((previous) => {
						let next: Set<string> | undefined;
						for (const id of deletedFolderIds) {
							if (!previous.has(id)) continue;
							next ??= new Set(previous);
							next.delete(id);
						}
						return next ?? previous;
					});
				}
			} else if (data.id === ChonkyActions.MoveFiles.id) {
				const destination = model.entries.get(data.payload.destination.id);
				if (destination?.kind !== "folder") return;
				const entries = data.payload.files.flatMap((file) => {
					const entry = model.entries.get(file.id);
					return entry ? [entry] : [];
				});
				updated = moveMediaBrowserEntries(
					organization,
					entries,
					destination.sourceId,
				);
				if (
					mediaViewMode === "tree" &&
					destination.sourceId !== MEDIA_ROOT_FOLDER_ID
				) {
					expandFolders([destination.sourceId]);
				}
			}
			if (!updated) return;
			mutationRef.current = true;
			setIsMutating(true);
			if (updated !== organization) await onUpdateOrganization(updated);
			if (deletedAssetIds.length > 0) onDeleteAssets(deletedAssetIds);
		} catch (error) {
			pendingCreatedFolderIdRef.current = null;
			toast.error(t("assets.browser.failed"), {
				description: error instanceof Error ? error.message : undefined,
			});
		} finally {
			mutationRef.current = false;
			setIsMutating(false);
		}
	};

	const i18n = useMemo(
		() => ({
			locale,
			messages: {
				"chonky.actions.create_folder.button.name": t("assets.folders.new"),
				"chonky.actions.create_folder.button.tooltip": t("assets.folders.new"),
				"chonky.actions.upload_files.button.name": t("assets.actions.import"),
				"chonky.actions.upload_files.button.tooltip": t(
					"assets.actions.import",
				),
				"chonky.actions.delete_files.button.name": t("assets.browser.delete"),
				"chonky.actions.rename_file.button.name": t("assets.folders.rename"),
				"chonky.actions.go_back.button.name": t("assets.browser.back"),
				"chonky.actions.go_forward.button.name": t("assets.browser.forward"),
				"chonky.actions.open_parent_folder.button.name": t("assets.browser.up"),
				"chonky.actions.enable_list_view.button.name": t(
					"assets.actions.switch_to_tree",
				),
				"chonky.actions.enable_grid_view.button.name": t(
					"assets.actions.switch_to_grid",
				),
				"chonky.actions.open_selection.button.name": t("assets.browser.open"),
				"chonky.actions.select_all_files.button.name": t(
					"assets.browser.select_all",
				),
				"chonky.actions.clear_selection.button.name": t(
					"assets.browser.clear_selection",
				),
				"chonky.actions.cut_files.button.name": t("assets.browser.cut"),
				"chonky.actions.paste_files.button.name": t("assets.browser.paste"),
				"chonky.actions.download_files.button.name": t(
					"assets.context_menu.export_clips",
				),
				"chonky.actions.sort_files_by_name.button.name": t(
					"assets.browser.sort_name",
				),
				"chonky.actions.sort_files_by_size.button.name": t(
					"assets.browser.sort_size",
				),
				"chonky.actions.toggle_show_folders_first.button.name": t(
					"assets.browser.folders_first",
				),
				"chonky.actionGroups.Actions": t("assets.browser.actions"),
				"chonky.actionGroups.Options": t("assets.browser.options"),
				"chonky.toolbar.searchPlaceholder": t("assets.browser.search"),
				"chonky.toolbar.clearSearch": t("assets.browser.clear_search"),
				"chonky.toolbar.selectAll": t("assets.browser.select_all"),
				"chonky.toolbar.cancelSelection": t("assets.browser.cancel"),
				"chonky.toolbar.visibleFileCount": `{fileCount, plural, one {${t("assets.browser.items_one", { count: "#" })}} other {${t("assets.browser.items", { count: "#" })}}}`,
				"chonky.toolbar.selectedFileCount": `{fileCount, plural, =0 {} other {${t("assets.browser.selected", { count: "#" })}}}`,
				"chonky.toolbar.selectionModeCount": t("assets.browser.selected", {
					count: "{count}",
				}),
				"chonky.toolbar.hiddenFileCount": `{fileCount, plural, =0 {} other {${t("assets.browser.hidden", { count: "#" })}}}`,
				"chonky.fileList.nameColumn": t("assets.browser.name"),
				"chonky.fileList.typeColumn": t("assets.browser.type"),
				"chonky.fileList.sizeColumn": t("assets.browser.size"),
				"chonky.fileList.modDateColumn": t("assets.browser.date"),
				"chonky.fileList.nothingToShow": t("assets.browser.empty"),
				"chonky.fileList.loading": t("assets.browser.loading"),
			},
		}),
		[locale, t],
	);

	return (
		<PreviewContext.Provider value={previewContext}>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: delegates ArrowLeft/ArrowRight tree fold keys from focused Chonky entries */}
			<div
				className="rimecut-media-browser h-full min-h-0"
				data-testid="media-file-browser"
				data-editor-keyboard-scope="local"
				data-view-mode={mediaViewMode}
				aria-busy={busy}
				onKeyDown={handleTreeKeyDown}
			>
				<FullFileBrowser
					ref={browserRef}
					files={browserFiles}
					folderChain={model.folderChain}
					defaultSortActionId={null}
					fileActions={fileActions}
					onFileAction={handleAction}
					iconComponent={MediaBrowserIcon}
					loading={busy}
					disableSelection={busy}
					defaultFileViewActionId={
						mediaViewMode === "grid"
							? ChonkyActions.EnableGridView.id
							: ChonkyActions.EnableListView.id
					}
					disableDefaultFileActions={disabledDefaultActions}
					i18n={i18n}
					darkMode={resolvedTheme !== "light"}
				/>
			</div>
		</PreviewContext.Provider>
	);
}
