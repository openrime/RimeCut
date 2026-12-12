"use client";

import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useRouter } from "next/navigation";
import { useEditor } from "@/hooks/use-editor";
import { invokeAction } from "@/lib/actions";
import {
	Logout05Icon,
	CommandIcon,
	CpuIcon,
	PauseIcon,
	PlayIcon,
	ArrowTurnBackwardIcon,
	ArrowTurnForwardIcon,
	FolderLibraryIcon,
	PropertyEditIcon,
	LicenseDraftIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { ShortcutsDialog } from "@/components/editor/dialogs/shortcuts-dialog";
import { CapabilityDialog } from "@/components/editor/dialogs/capability-dialog";
import { OpenSourceDialog } from "@/components/editor/dialogs/open-source-dialog";
import { ExportButton } from "@/components/editor/export-button";
import { DEFAULT_LOGO_URL } from "@/lib/site/brand";
import { useDialogSwitcher } from "@/hooks/use-dialog-switcher";
import Image from "next/image";
import { useT } from "@/lib/i18n";

interface MobileHeaderProps {
	onOpenAssets: () => void;
	onOpenProperties: () => void;
}

export function MobileHeader({
	onOpenAssets,
	onOpenProperties,
}: MobileHeaderProps) {
	const isPlaying = useEditor((e) => e.playback.getIsPlaying());
	const activeProject = useEditor((e) => e.project.getActive());
	const projectName = activeProject?.metadata.name || "";

	return (
		<header className="bg-background flex h-[2.8rem] shrink-0 items-center justify-between gap-1 border-b px-2">
			<div className="flex items-center gap-0.5">
				<ProjectMenu />
				<Button
					variant="ghost"
					size="icon"
					className="size-7"
					onClick={onOpenAssets}
					data-testid="mobile-assets-button"
				>
					<HugeiconsIcon icon={FolderLibraryIcon} className="size-4" />
				</Button>
				<Button
					variant="ghost"
					size="icon"
					className="size-7"
					onClick={onOpenProperties}
					data-testid="mobile-properties-button"
				>
					<HugeiconsIcon icon={PropertyEditIcon} className="size-4" />
				</Button>
			</div>

			<span className="truncate text-xs font-medium">{projectName}</span>

			<div className="flex items-center gap-0.5">
				<Button
					variant="ghost"
					size="icon"
					className="size-7"
					onClick={() => invokeAction("toggle-play")}
				>
					<HugeiconsIcon
						icon={isPlaying ? PauseIcon : PlayIcon}
						className="size-4"
					/>
				</Button>
				<Button
					variant="ghost"
					size="icon"
					className="size-7"
					onClick={() => invokeAction("undo")}
				>
					<HugeiconsIcon icon={ArrowTurnBackwardIcon} className="size-4" />
				</Button>
				<Button
					variant="ghost"
					size="icon"
					className="size-7"
					onClick={() => invokeAction("redo")}
				>
					<HugeiconsIcon icon={ArrowTurnForwardIcon} className="size-4" />
				</Button>
				<ExportButton />
			</div>
		</header>
	);
}

function ProjectMenu() {
	const dialogs = useDialogSwitcher<
		"shortcuts" | "capability" | "opensource"
	>();
	const router = useRouter();
	const editor = useEditor();
	const t = useT("common");

	const handleExit = async () => {
		try {
			await editor.project.exitProject();
		} finally {
			router.push("/projects");
		}
	};

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						size="icon"
						className="size-7 rounded-sm p-1"
						data-testid="project-menu-trigger"
					>
						<Image
							src={DEFAULT_LOGO_URL}
							alt="Menu"
							width={28}
							height={28}
							className="size-4 rounded-sm"
						/>
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="z-100 w-44">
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
