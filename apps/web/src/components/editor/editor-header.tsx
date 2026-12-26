"use client";

import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
	DialogFooter,
} from "../ui/dialog";
import { Button } from "../ui/button";
import { useEffect, useRef, useState } from "react";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { RenameProjectDialog } from "./dialogs/rename-project-dialog";
import { DeleteProjectDialog } from "./dialogs/delete-project-dialog";
import { useRouter } from "next/navigation";
import { ExportButton } from "./export-button";
import { ProjectFileExportDialog } from "./project-file-export-button";
import { ThemeToggle } from "../theme-toggle";
import { toast } from "sonner";
import { useEditor } from "@/hooks/use-editor";
import {
	CommandIcon,
	Logout05Icon,
	CpuIcon,
	LicenseDraftIcon,
	GlobalSearchIcon,
	Menu02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { ShortcutsDialog } from "./dialogs/shortcuts-dialog";
import { CapabilityDialog } from "./dialogs/capability-dialog";
import { OpenSourceDialog } from "./dialogs/open-source-dialog";
import { cn } from "@/utils/ui";
import { useDialogSwitcher } from "@/hooks/use-dialog-switcher";
import { useT } from "@/lib/i18n";
import {
	LOCALES,
	LOCALE_LABELS,
	useLocale,
	useSetLocale,
	type Locale,
} from "@/lib/i18n";
import { AboutDialog } from "./dialogs/about-dialog";
import { desktopUpdater } from "@/lib/desktop-updater";
import { usePreferencesStore } from "@/stores/preferences-store";

export function EditorHeader() {
	return (
		<>
			<ProjectDropdown />
			<EditableProjectName />
			<div className="ml-auto flex shrink-0 items-center gap-1 border-l border-border pl-2">
				<ExportButton />
				<ThemeToggle />
			</div>
		</>
	);
}

function ProjectDropdown() {
	const dialogs = useDialogSwitcher<
		| "delete"
		| "rename"
		| "shortcuts"
		| "capability"
		| "opensource"
		| "project-relink"
		| "project-export"
	>();
	const [fileBusy, setFileBusy] = useState(false);
	const router = useRouter();
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActive());
	const t = useT("common");
	const te = useT("editor");
	const tp = useT("projects");
	const relinkInput = useRef<HTMLInputElement>(null);
	const batchRelinkInput = useRef<HTMLInputElement>(null);
	const [relinkFiles, setRelinkFiles] = useState<{ id: string; file: File }[]>(
		[],
	);
	const [relinkMappings, setRelinkMappings] = useState<Record<string, string>>(
		{},
	);
	const [relinkMediaId, setRelinkMediaId] = useState<string | null>(null);
	const assets = useEditor((e) => e.media.getAssets());
	const offlineAssets = useEditor((e) => e.media.getOfflineAssets());
	const canonicalMedia = activeProject.headlessDocumentBundle?.document.media;
	const missingMedia = canonicalMedia
		? canonicalMedia.filter(
				(media) => !assets.some((asset) => asset.id === media.mediaId),
			)
		: offlineAssets.map((asset) => ({
				mediaId: asset.id,
				descriptorVersion: 1,
				metadata: {
					name: asset.name,
					type: asset.type,
					size: asset.size,
				},
			}));
	const [hasCheckedImportedProject, setHasCheckedImportedProject] =
		useState(false);
	const isMediaLoading = useEditor((e) => e.media.isLoadingMedia());
	useEffect(() => {
		if (
			hasCheckedImportedProject ||
			!activeProject?.metadata.id ||
			isMediaLoading
		)
			return;
		const key = `rimecut:imported-project:${activeProject.metadata.id}`;
		const marker = sessionStorage.getItem(key);
		if (!marker) return;
		sessionStorage.removeItem(key);
		setHasCheckedImportedProject(true);
		if (marker === "no-locators" && missingMedia.length > 0) {
			setRelinkFiles([]);
			setRelinkMappings({});
			dialogs.open("project-relink");
		}
	}, [
		activeProject?.metadata.id,
		dialogs,
		hasCheckedImportedProject,
		isMediaLoading,
		missingMedia.length,
	]);

	const selectedMappings = missingMedia.flatMap((media) => {
		const file = relinkFiles.find(
			(candidate) => candidate.id === relinkMappings[media.mediaId],
		)?.file;
		return file
			? [
					{
						mediaId: media.mediaId,
						name: String(media.metadata.name ?? media.mediaId),
						file,
					},
				]
			: [];
	});
	const handleBatchRelink = async () => {
		if (fileBusy || selectedMappings.length === 0) return;
		const projectId = activeProject.metadata.id;
		setFileBusy(true);
		const succeeded: string[] = [];
		const failures: string[] = [];
		try {
			for (const mapping of selectedMappings) {
				try {
					if (editor.project.getActive().metadata.id !== projectId)
						throw new Error(t("project_file.project_changed"));
					await editor.media.relinkProjectMedia(mapping.mediaId, mapping.file);
					succeeded.push(mapping.mediaId);
				} catch (error) {
					failures.push(
						`${mapping.name}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			setRelinkMappings((current) => {
				const remaining = { ...current };
				for (const mediaId of succeeded) delete remaining[mediaId];
				return remaining;
			});
			if (failures.length > 0) {
				toast.error(
					t("project_file.batch_failed", {
						succeeded: succeeded.length,
						failed: failures.length,
					}),
					{
						description: failures.join("; "),
					},
				);
			} else {
				toast.success(
					t("project_file.batch_success", { count: succeeded.length }),
				);
			}
		} finally {
			setFileBusy(false);
		}
	};

	const handleExit = async () => {
		try {
			await editor.project.exitProject();
		} finally {
			router.push("/projects");
		}
	};

	const handleSaveProjectName = async (newName: string) => {
		if (
			activeProject &&
			newName.trim() &&
			newName !== activeProject.metadata.name
		) {
			try {
				await editor.project.renameProject({
					id: activeProject.metadata.id,
					name: newName.trim(),
				});
			} catch (error) {
				toast.error(te("toasts.rename_failed_title"), {
					description:
						error instanceof Error ? error.message : te("toasts.generic_retry"),
				});
			} finally {
				dialogs.close();
			}
		}
	};

	const handleDeleteProject = async () => {
		if (activeProject) {
			try {
				await editor.project.deleteProjects({
					ids: [activeProject.metadata.id],
				});
				router.push("/projects");
			} catch (error) {
				toast.error(te("toasts.delete_failed_title"), {
					description:
						error instanceof Error ? error.message : te("toasts.generic_retry"),
				});
			} finally {
				dialogs.close();
			}
		}
	};

	return (
		<>
			<AboutDialog />
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						data-testid="project-menu-trigger"
						variant="ghost"
						size="icon"
						className="p-1 rounded-sm size-8"
						aria-label={tp("toolbar.project_menu")}
					>
						<HugeiconsIcon icon={Menu02Icon} aria-hidden="true" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="z-100 w-44">
					<DropdownMenuItem
						data-testid="project-export-menu-item"
						onClick={() => dialogs.open("project-export")}
						icon={
							<svg
								viewBox="0 0 24 24"
								fill="currentColor"
								aria-hidden="true"
								className="size-4"
							>
								<path d="M13 5V7H5V19H17V11H19V20C19 20.5523 18.5523 21 18 21H4C3.44772 21 3 20.5523 3 20V6C3 5.44772 3.44772 5 4 5H13ZM21 3V9H19V6.413L10.7071 14.7071L9.29289 13.2929L17.585 5H15V3H21Z" />
							</svg>
						}
					>
						{t("project_file.export_button")}
					</DropdownMenuItem>
					{missingMedia.length > 0 && (
						<DropdownMenuItem
							data-testid="project-relink-menu-item"
							onClick={() => {
								setRelinkFiles([]);
								setRelinkMappings({});
								dialogs.open("project-relink");
							}}
						>
							{t("project_file.relink")}
						</DropdownMenuItem>
					)}
					<DropdownMenuItem onClick={() => desktopUpdater.setAboutOpen(true)}>
						{t("updater.about")}
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem
						data-testid="exit-project-menu-item"
						onClick={handleExit}
						disabled={editor.project.getIsExiting()}
						icon={<HugeiconsIcon icon={Logout05Icon} />}
					>
						{t("editor_header.exit_project")}
					</DropdownMenuItem>

					<DropdownMenuItem
						onClick={() => dialogs.open("shortcuts")}
						icon={<HugeiconsIcon icon={CommandIcon} />}
					>
						{t("editor_header.shortcuts")}
					</DropdownMenuItem>

					<DropdownMenuSeparator />

					<LanguageSubMenu />

					<DropdownMenuSeparator />

					<DropdownMenuItem
						onClick={() => dialogs.open("capability")}
						icon={<HugeiconsIcon icon={CpuIcon} />}
					>
						{t("editor_header.capability")}
					</DropdownMenuItem>

					<DropdownMenuItem
						onClick={() => dialogs.open("opensource")}
						icon={<HugeiconsIcon icon={LicenseDraftIcon} />}
					>
						{t("editor_header.acknowledgement")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<ProjectFileExportDialog
				open={dialogs.isOpen("project-export")}
				onOpenChange={dialogs.onOpenChange("project-export")}
			/>
			<input
				data-testid="project-relink-input"
				ref={relinkInput}
				type="file"
				className="hidden"
				onChange={async (event) => {
					const file = event.target.files?.[0];
					event.target.value = "";
					if (!file || !relinkMediaId) return;
					setFileBusy(true);
					try {
						await editor.media.relinkProjectMedia(relinkMediaId, file);
					} catch (error) {
						toast.error(error instanceof Error ? error.message : String(error));
					} finally {
						setFileBusy(false);
					}
				}}
			/>
			<input
				data-testid="project-relink-batch-input"
				ref={batchRelinkInput}
				type="file"
				multiple
				className="hidden"
				disabled={fileBusy}
				onChange={(event) => {
					const files = Array.from(event.target.files ?? []);
					event.target.value = "";
					if (files.length === 0) return;
					setRelinkFiles(
						files.map((file) => ({ id: crypto.randomUUID(), file })),
					);
					setRelinkMappings({});
				}}
			/>
			<Dialog
				open={dialogs.isOpen("project-relink")}
				onOpenChange={(open) => {
					if (!fileBusy) dialogs.onOpenChange("project-relink")(open);
				}}
			>
				<DialogContent
					data-testid="project-relink-dialog"
					className="max-w-2xl"
				>
					<DialogHeader>
						<DialogTitle>{t("project_file.relink")}</DialogTitle>
						<DialogDescription>{t("project_file.offline")}</DialogDescription>
					</DialogHeader>
					<div className="space-y-3 p-6">
						<Button
							data-testid="project-relink-batch-choose"
							disabled={fileBusy || missingMedia.length === 0}
							variant="outline"
							onClick={() => batchRelinkInput.current?.click()}
						>
							{t("project_file.choose_files")}
						</Button>
						<p className="text-sm text-muted-foreground">
							{t("project_file.batch_hint")}
						</p>
						<p className="text-sm" data-testid="project-relink-file-count">
							{t("project_file.files_selected", { count: relinkFiles.length })}
						</p>
						<div className="max-h-80 overflow-y-auto">
							{missingMedia.length === 0 && (
								<p>{t("project_file.no_missing")}</p>
							)}
							{missingMedia.map((media) => (
								<div
									key={media.mediaId}
									data-testid="project-relink-row"
									data-media-id={media.mediaId}
									className="flex flex-wrap items-end gap-3 border-b py-3"
								>
									<label className="min-w-0 flex-1 space-y-1">
										<span className="block break-all">
											{String(media.metadata.name ?? media.mediaId)}
										</span>
										<span className="block break-all text-xs text-muted-foreground">
											{media.mediaId}
										</span>
										<select
											data-testid="project-relink-mapping"
											className="w-full min-w-0 rounded-md border bg-background p-2 text-sm"
											disabled={fileBusy || relinkFiles.length === 0}
											value={relinkMappings[media.mediaId] ?? ""}
											onChange={(event) => {
												const value = event.target.value;
												setRelinkMappings((current) => ({
													...current,
													[media.mediaId]: value,
												}));
											}}
										>
											<option value="">{t("project_file.not_selected")}</option>
											{relinkFiles.map(({ id, file }, index) => (
												<option key={id} value={id}>
													{index + 1}. {file.name} ({file.size} B)
												</option>
											))}
										</select>
									</label>
									<Button
										data-testid="project-relink-single-choose"
										disabled={fileBusy}
										variant="outline"
										onClick={() => {
											setRelinkMediaId(media.mediaId);
											relinkInput.current?.click();
										}}
									>
										{t("project_file.choose")}
									</Button>
								</div>
							))}
						</div>
					</div>
					<DialogFooter>
						<Button
							data-testid="project-relink-batch-apply"
							disabled={fileBusy || selectedMappings.length === 0}
							onClick={handleBatchRelink}
						>
							{t(
								fileBusy
									? "project_file.relinking"
									: "project_file.apply_selected",
								{ count: selectedMappings.length },
							)}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			<RenameProjectDialog
				isOpen={dialogs.isOpen("rename")}
				onOpenChange={dialogs.onOpenChange("rename")}
				onConfirm={(newName) => handleSaveProjectName(newName)}
				projectName={activeProject?.metadata.name || ""}
			/>
			<DeleteProjectDialog
				isOpen={dialogs.isOpen("delete")}
				onOpenChange={dialogs.onOpenChange("delete")}
				onConfirm={handleDeleteProject}
				projectNames={[activeProject?.metadata.name || ""]}
			/>
			<ShortcutsDialog
				isOpen={dialogs.isOpen("shortcuts")}
				onOpenChange={dialogs.onOpenChange("shortcuts")}
			/>
			<CapabilityDialog
				isOpen={dialogs.isOpen("capability")}
				onOpenChange={dialogs.onOpenChange("capability")}
			/>
			<OpenSourceDialog
				isOpen={dialogs.isOpen("opensource")}
				onOpenChange={dialogs.onOpenChange("opensource")}
			/>
		</>
	);
}

function LanguageSubMenu() {
	const t = useT("common");
	const locale = useLocale();
	const setProviderLocale = useSetLocale();
	const setStoreLocale = usePreferencesStore((s) => s.setLocale);

	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger>
				<HugeiconsIcon icon={GlobalSearchIcon} className="mr-2 size-4" />
				{t("language.label")}
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent className="z-100">
				<DropdownMenuRadioGroup
					value={locale}
					onValueChange={(next) => {
						// The provider setter is what actually loads the new
						// bundle and re-renders the tree; the store setter keeps
						// zustand's slice in sync so any listener outside the
						// React tree observes the change too.
						setProviderLocale(next as Locale);
						setStoreLocale(next as Locale);
					}}
				>
					{LOCALES.map((code) => (
						<DropdownMenuRadioItem key={code} value={code}>
							{LOCALE_LABELS[code]}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}

function EditableProjectName() {
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActive());
	const te = useT("editor");
	const td = useT("editor.dialogs");
	const [isEditing, setIsEditing] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const originalNameRef = useRef("");

	const projectName = activeProject?.metadata.name || "";

	const startEditing = () => {
		if (isEditing) return;
		originalNameRef.current = projectName;
		setIsEditing(true);

		requestAnimationFrame(() => {
			inputRef.current?.select();
		});
	};

	const saveEdit = async () => {
		if (!isEditing || !inputRef.current || !activeProject) return;
		const newName = inputRef.current.value.trim();
		setIsEditing(false);

		if (!newName) {
			inputRef.current.value = originalNameRef.current;
			return;
		}

		if (newName !== originalNameRef.current) {
			try {
				await editor.project.renameProject({
					id: activeProject.metadata.id,
					name: newName,
				});
			} catch (error) {
				toast.error(te("toasts.rename_failed_title"), {
					description:
						error instanceof Error ? error.message : te("toasts.generic_retry"),
				});
			}
		}
	};

	const handleKeyDown = (event: React.KeyboardEvent) => {
		if (event.key === "Enter") {
			event.preventDefault();
			inputRef.current?.blur();
		} else if (event.key === "Escape") {
			event.preventDefault();
			if (inputRef.current) {
				inputRef.current.value = originalNameRef.current;
				inputRef.current.setSelectionRange(0, 0);
			}
			setIsEditing(false);
			inputRef.current?.blur();
		}
	};

	return (
		<input
			ref={inputRef}
			type="text"
			aria-label={td("rename.new_name_label")}
			title={projectName}
			defaultValue={projectName}
			readOnly={!isEditing}
			onClick={startEditing}
			onBlur={saveEdit}
			onKeyDown={handleKeyDown}
			style={{ fieldSizing: "content" }}
			className={cn(
				"text-[0.9rem] h-8 min-w-0 flex-1 truncate px-2 py-1 rounded-sm bg-transparent outline-none cursor-pointer hover:bg-accent hover:text-accent-foreground",
				isEditing && "ring-1 ring-ring cursor-text hover:bg-transparent",
			)}
		/>
	);
}
