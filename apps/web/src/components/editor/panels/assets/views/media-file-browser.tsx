"use client";

import {
	ChonkyActions,
	ChonkyIconName,
	FullFileBrowser,
	selectSortOrder,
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
	List,
	LoaderCircle,
	Pencil,
	Scissors,
	Search,
	Trash2,
	Upload,
	X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
	createContext,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { ReactNode } from "react";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { useLocale, useT } from "@/lib/i18n";
import {
	buildMediaBrowser,
	deleteMediaBrowserFolders,
	mediaBrowserId,
	moveMediaBrowserEntries,
	renameMediaBrowserFolders,
} from "@/lib/media/file-browser";
import type { MediaOrganization } from "@/lib/media/folders";
import { createMediaFolder, MEDIA_ROOT_FOLDER_ID } from "@/lib/media/folders";
import type { MediaAsset } from "@/lib/media/types";
import { exportImageAsset } from "@/lib/media/export-image-asset";
import { isExportSaveTargetPickerSupported } from "@/lib/export/save-target";
import { activateScope } from "@/lib/selection/scope";
import { useAssetsPanelStore } from "@/stores/assets-panel-store";
import type { MediaSortKey } from "@/stores/assets-panel-store";
import "./media-file-browser.css";

const PreviewContext = createContext<{
	assets: Map<string, MediaAsset>;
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
	[ChonkyIconName.upload]: Upload,
	[ChonkyIconName.download]: Download,
	[ChonkyIconName.cut]: Scissors,
	[ChonkyIconName.paste]: ClipboardPaste,
	[ChonkyIconName.search]: Search,
	[ChonkyIconName.close]: X,
	[ChonkyIconName.clearSelection]: X,
	[ChonkyIconName.selectAllFiles]: Check,
	[ChonkyIconName.list]: List,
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
];

function MediaBrowserIcon({ icon, className, style }: ChonkyIconProps) {
	const previews = useContext(PreviewContext);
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
	onImport: () => void;
	onDropFiles: (files: File[], folderId: string) => Promise<void>;
	renderPreview: (asset: MediaAsset) => ReactNode;
	isProcessing: boolean;
}) {
	const t = useT("editor.panels");
	const locale = useLocale();
	const { resolvedTheme } = useTheme();
	const browserRef = useRef<FileBrowserHandle>(null);
	const mutationRef = useRef(false);
	const [isMutating, setIsMutating] = useState(false);
	const [hasSelection, setHasSelection] = useState(false);
	const {
		mediaViewMode,
		setMediaViewMode,
		highlightMediaId,
		clearHighlight,
		mediaSortBy,
		mediaSortOrder,
		setMediaSort,
	} = useAssetsPanelStore();
	const initialSort = useRef({ key: mediaSortBy, order: mediaSortOrder });
	const didRestoreSort = useRef(false);
	const model = useMemo(
		() =>
			buildMediaBrowser({
				organization,
				assets,
				currentFolderId,
				rootName: t("assets.folders.root"),
			}),
		[organization, assets, currentFolderId, t],
	);
	const browserFiles = useMemo(
		() =>
			model.files.map((file) =>
				file.kind === "asset" ? { ...file, icon: file.id } : file,
			),
		[model.files],
	);
	const previewContext = useMemo(
		() => ({
			assets: new Map(
				assets.map((asset) => [mediaBrowserId("asset", asset.id), asset]),
			),
			renderPreview,
		}),
		[assets, renderPreview],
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
			ChonkyActions.CutFiles,
			ChonkyActions.PasteFiles,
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
			...(["name", "size", "type", "duration"] as const).map(
				(key): FileAction => ({
					id: sortActionIds[key],
					sortKeySelector: (file) => {
						if (key === "name") return file?.name.toLowerCase();
						if (key === "size") return file?.size;
						const asset = file && previewContext.assets.get(file.id);
						return key === "type"
							? (asset?.type ?? "")
							: (asset?.duration ?? 0);
					},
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
		if (folderId !== model.currentFolderId) {
			onOpenFolder(folderId);
			return;
		}
		browserRef.current?.revealFiles([mediaBrowserId("asset", asset.id)]);
		clearHighlight();
	}, [
		highlightMediaId,
		assets,
		organization.assetFolderIds,
		model.currentFolderId,
		onOpenFolder,
		clearHighlight,
	]);

	const handleAction: FileActionHandler = async (data) => {
		if (data.id === ChonkyActions.ChangeSelection.id) {
			setHasSelection(data.payload.selection.size > 0);
			return;
		}
		if (data.id === ChonkyActions.EnableGridView.id) setMediaViewMode("grid");
		if (data.id === ChonkyActions.EnableListView.id) setMediaViewMode("list");
		if (data.id === ChonkyActions.OpenFiles.id) {
			const target = data.payload.targetFile ?? data.payload.files[0];
			const entry = target && model.entries.get(target.id);
			if (entry?.kind === "folder" && !busy) onOpenFolder(entry.sourceId);
			return;
		}
		if (busy || mutationRef.current) return;
		if (data.id === ChonkyActions.UploadFiles.id) {
			onImport();
			return;
		}
		if (data.id === ChonkyActions.DropFiles.id) {
			const destination = model.entries.get(data.payload.destination.id);
			if (destination?.kind !== "folder") return;
			mutationRef.current = true;
			setIsMutating(true);
			try {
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
		const selected = data.state.selectedFilesForAction.flatMap((file) => {
			const entry = model.entries.get(file.id);
			return entry ? [entry] : [];
		});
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
				updated = createMediaFolder(
					organization,
					t("assets.folders.new"),
					model.currentFolderId,
				);
			} else if (data.id === ChonkyActions.ChangeFileName.id) {
				const entry = model.entries.get(data.payload.file.id);
				if (entry)
					updated = renameMediaBrowserFolders(
						organization,
						[entry],
						data.payload.name,
					);
			} else if (data.id === ChonkyActions.DeleteFiles.id) {
				updated = deleteMediaBrowserFolders(organization, selected);
				deletedAssetIds = selected
					.filter((entry) => entry.kind === "asset")
					.map((entry) => entry.sourceId);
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
			}
			if (!updated) return;
			mutationRef.current = true;
			setIsMutating(true);
			if (updated !== organization) await onUpdateOrganization(updated);
			if (deletedAssetIds.length > 0) onDeleteAssets(deletedAssetIds);
		} catch (error) {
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
					"assets.actions.switch_to_list",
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
			<div
				className="rimecut-media-browser h-full min-h-0"
				data-testid="media-file-browser"
				data-editor-keyboard-scope="local"
				aria-busy={busy}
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
