"use client";

import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
	SheetTrigger,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Check,
	GripVertical,
	ListCheck,
	ListPlus,
	Plus,
	Save,
	Trash2,
} from "lucide-react";
import { cn } from "@/utils/ui";
import { useCallback, useState } from "react";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
	DialogFooter,
	DialogTrigger,
} from "@/components/ui/dialog";
import { getMainScene } from "@/lib/scenes";
import { toast } from "sonner";
import { useEditor } from "@/hooks/use-editor";
import {
	DragDropContext,
	Droppable,
	Draggable,
	type DropResult,
} from "@hello-pangea/dnd";
import { calculateTotalDuration } from "@/lib/timeline";
import type { TScene } from "@/lib/timeline";
import { addMediaTime, ZERO_MEDIA_TIME, type MediaTime } from "@/lib/wasm";
import { SaveAsTemplateDialog } from "@/components/editor/dialogs/save-as-template-dialog";
import { useT } from "@/lib/i18n";
import { ExportButton } from "./export-button";

export function ScenesView({ children }: { children: React.ReactNode }) {
	const editor = useEditor();
	const orderedScenes = editor.scenes.getOrderedScenes();
	const currentScene = editor.scenes.getActiveScene();
	const t = useT("editor");
	const tc = useT("common");
	const [isSelectMode, setIsSelectMode] = useState(false);
	const [selectedScenes, setSelectedScenes] = useState<Set<string>>(new Set());
	const [newSceneDialogOpen, setNewSceneDialogOpen] = useState(false);
	const [newSceneName, setNewSceneName] = useState("");
	const [saveTemplateScene, setSaveTemplateScene] = useState<TScene | null>(
		null,
	);

	const handleSceneSwitch = async (sceneId: string) => {
		if (isSelectMode) {
			toggleSceneSelection({ sceneId });
			return;
		}

		try {
			await editor.scenes.switchToScene({ sceneId });
		} catch (error) {
			console.error("Failed to switch scene:", error);
		}
	};

	const toggleSceneSelection = ({ sceneId }: { sceneId: string }) => {
		setSelectedScenes((prev) => {
			const newSet = new Set(prev);
			if (newSet.has(sceneId)) {
				newSet.delete(sceneId);
			} else {
				newSet.add(sceneId);
			}
			return newSet;
		});
	};

	const handleSelectMode = () => {
		setIsSelectMode(!isSelectMode);
		setSelectedScenes(new Set());
	};

	const handleDeleteSelected = async () => {
		try {
			await editor.scenes.deleteScenes({ sceneIds: [...selectedScenes] });
			setSelectedScenes(new Set());
			setIsSelectMode(false);
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: t("scenes.toast_delete_failed"),
			);
		}
	};

	const handleDragEnd = async (result: DropResult) => {
		if (!result.destination) return;
		if (result.source.index === result.destination.index) return;

		try {
			await editor.scenes.reorderScenes({
				fromIndex: result.source.index,
				toIndex: result.destination.index,
			});
		} catch (error) {
			console.error("Failed to reorder scenes:", error);
		}
	};

	const handleCreateScene = useCallback(async () => {
		const name = newSceneName.trim() || t("scenes.default_scene_name");
		try {
			await editor.scenes.createScene({
				name,
				isMain: false,
				activate: true,
			});
			toast.success(t("scenes.toast_scene_created", { name }));
		} catch (error) {
			console.error("Failed to create scene:", error);
			toast.error(t("scenes.toast_scene_created_failed"));
		}
		setNewSceneName("");
		setNewSceneDialogOpen(false);
	}, [editor, newSceneName, t]);

	const handleAddToMainTrack = useCallback(
		async (scene: TScene) => {
			const scenes = editor.scenes.getScenes();
			const mainScene = scenes.find((s) => s.isMain);
			if (!mainScene) {
				toast.error(t("scenes.toast_no_main_scene"));
				return;
			}

			const sceneDuration = calculateTotalDuration({
				tracks: scene.tracks,
			});
			if (sceneDuration <= ZERO_MEDIA_TIME) {
				toast.error(t("scenes.toast_scene_empty"));
				return;
			}

			const mainTrack = mainScene.tracks.main;
			// Append to the end of the main track — never at the playhead.
			// Inserting at the current seek position silently overlapped
			// existing clips; end-of-track placement matches "Insert as Clip"
			// semantics and the scene-sequencing mental model.
			const lastElement = mainTrack.elements[mainTrack.elements.length - 1];
			const insertTime = lastElement
				? addMediaTime({
						a: lastElement.startTime,
						b: lastElement.duration,
					})
				: ZERO_MEDIA_TIME;

			const allTracks = [
				scene.tracks.main,
				...scene.tracks.overlay,
			] as import("@/lib/timeline").TimelineTrack[];
			const editableTexts: import("@/lib/timeline").TemplateClipElement["templateMeta"]["editableTexts"] =
				[];
			const replaceableMedia: import("@/lib/timeline").TemplateClipElement["templateMeta"]["replaceableMedia"] =
				[];

			for (const track of allTracks) {
				for (const el of track.elements) {
					if (el.type === "text") {
						editableTexts.push({
							elementId: el.id,
							name: el.name,
							currentText: String(
								(el.params as Record<string, unknown>).content ?? "",
							),
						});
					}
					if ((el.type === "video" || el.type === "image") && "mediaId" in el) {
						replaceableMedia.push({
							elementId: el.id,
							name: el.name,
							type: el.type as "video" | "image",
							currentAsset: (el as { mediaId: string }).mediaId,
						});
					}
				}
			}

			const templateClip: import("@/lib/timeline").CreateTemplateClipElement = {
				type: "template-clip",
				name: scene.name,
				templateId: scene.id,
				templateScene: structuredClone(scene),
				templateMeta: {
					name: scene.name,
					thumbnail: "",
					editableTexts,
					replaceableMedia,
				},
				textOverrides: {},
				mediaOverrides: {},
				startTime: insertTime,
				duration: sceneDuration,
				trimStart: 0 as MediaTime,
				trimEnd: 0 as MediaTime,
				params: {},
			};

			try {
				await editor.timeline.insertElement({
					element: templateClip,
					placement: { mode: "explicit", trackId: mainTrack.id },
				});
				toast.success(t("scenes.toast_added_to_main", { name: scene.name }));
			} catch (error) {
				console.error("Failed to add scene to main track:", error);
				toast.error(t("scenes.toast_add_failed"));
			}
		},
		[editor, t],
	);

	const isMainSceneSelected = (() => {
		const scenes = editor.scenes.getScenes();
		const mainScene = getMainScene({ scenes });
		return Boolean(mainScene?.id && selectedScenes.has(mainScene.id));
	})();

	return (
		<Sheet>
			<SheetTrigger asChild>{children}</SheetTrigger>
			<SheetContent>
				<SheetHeader>
					<SheetTitle>
						{isSelectMode
							? t("scenes.sheet_title_select_mode", {
									count: selectedScenes.size,
								})
							: t("scenes.sheet_title")}
					</SheetTitle>
					<SheetDescription>
						{isSelectMode
							? t("scenes.sheet_description_select_mode")
							: t("scenes.sheet_description")}
					</SheetDescription>
				</SheetHeader>
				<div className="flex flex-col gap-4 py-4">
					<div className="flex items-center gap-2">
						<Dialog
							open={newSceneDialogOpen}
							onOpenChange={(open) => {
								setNewSceneDialogOpen(open);
								if (!open) setNewSceneName("");
							}}
						>
							<DialogTrigger asChild>
								<Button
									data-testid="new-scene-button"
									className="rounded-md"
									variant="outline"
									size="sm"
								>
									<Plus className="size-4" />
									{t("scenes.new_scene")}
								</Button>
							</DialogTrigger>
							<DialogContent>
								<DialogHeader>
									<DialogTitle>
										{t("scenes.new_scene_dialog_title")}
									</DialogTitle>
									<DialogDescription>
										{t("scenes.new_scene_dialog_description")}
									</DialogDescription>
								</DialogHeader>
								<Input
									placeholder={t("scenes.new_scene_placeholder")}
									data-testid="new-scene-name-input"
									value={newSceneName}
									onChange={(e) => setNewSceneName(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter") handleCreateScene();
									}}
									autoFocus
								/>
								<DialogFooter>
									<Button
										variant="outline"
										onClick={() => setNewSceneDialogOpen(false)}
									>
										{tc("actions.cancel")}
									</Button>
									<Button
										data-testid="create-scene-button"
										onClick={handleCreateScene}
									>
										{t("scenes.create")}
									</Button>
								</DialogFooter>
							</DialogContent>
						</Dialog>
						<Button
							className="rounded-md"
							variant={isSelectMode ? "default" : "outline"}
							size="sm"
							onClick={handleSelectMode}
						>
							<ListCheck />
							{isSelectMode ? t("scenes.cancel_select") : t("scenes.select")}
						</Button>
						{isSelectMode && (
							<DeleteDialog
								count={selectedScenes.size}
								onDelete={handleDeleteSelected}
								disabled={isMainSceneSelected}
								trigger={
									<Button
										className="rounded-md"
										variant="destructive"
										disabled={isMainSceneSelected}
										size="sm"
									>
										<Trash2 />
										{t("scenes.delete_selected", {
											count: selectedScenes.size,
										})}
									</Button>
								}
							/>
						)}
					</div>
					{orderedScenes.length === 0 ? (
						<div className="text-muted-foreground text-sm">
							{t("scenes.empty")}
						</div>
					) : (
						<DragDropContext onDragEnd={handleDragEnd}>
							<Droppable droppableId="scenes-list">
								{(provided) => (
									<div
										ref={provided.innerRef}
										{...provided.droppableProps}
										className="space-y-2"
									>
										{orderedScenes.map((scene, index) => (
											<Draggable
												key={scene.id}
												draggableId={scene.id}
												index={index}
												isDragDisabled={isSelectMode}
											>
												{(provided, snapshot) => (
													<div
														ref={provided.innerRef}
														{...provided.draggableProps}
														className={cn(
															"flex items-center gap-2 rounded-md border px-3 py-2 transition-colors",
															"bg-background",
															currentScene?.id === scene.id &&
																!isSelectMode &&
																"border-primary",
															isSelectMode &&
																selectedScenes.has(scene.id) &&
																"bg-accent border-foreground/30",
															snapshot.isDragging &&
																"shadow-lg ring-2 ring-primary/30",
														)}
													>
														{!isSelectMode && (
															<div
																{...provided.dragHandleProps}
																className="text-muted-foreground hover:text-foreground cursor-grab active:cursor-grabbing"
															>
																<GripVertical className="size-4" />
															</div>
														)}
														<span
															className={cn(
																"flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-medium",
																currentScene?.id === scene.id && !isSelectMode
																	? "bg-primary text-primary-foreground"
																	: "bg-muted text-muted-foreground",
															)}
														>
															{index + 1}
														</span>
														<button
															type="button"
															data-testid={
																scene.isMain
																	? "scene-item-main"
																	: "scene-item-aux"
															}
															className={cn(
																"flex-1 text-left text-sm",
																currentScene?.id === scene.id &&
																	!isSelectMode &&
																	"text-primary font-medium",
															)}
															onClick={() => handleSceneSwitch(scene.id)}
														>
															{scene.name}
														</button>
														<div className="flex items-center gap-1">
															{!isSelectMode && !scene.isMain && (
																<ExportButton sceneId={scene.id} />
															)}
															{scene.isMain && (
																<span className="text-muted-foreground text-xs">
																	{t("scenes.main_badge")}
																</span>
															)}
															{!isSelectMode &&
																!scene.isMain &&
																currentScene?.isMain && (
																	<>
																		<button
																			type="button"
																			data-testid="scene-add-to-main"
																			title={t("scenes.add_to_main_track")}
																			className="text-muted-foreground hover:text-foreground rounded p-0.5 transition-colors"
																			onClick={(e) => {
																				e.stopPropagation();
																				handleAddToMainTrack(scene);
																			}}
																		>
																			<ListPlus className="size-3.5" />
																		</button>
																		<button
																			type="button"
																			title={t("scenes.save_as_template")}
																			className="text-muted-foreground hover:text-foreground rounded p-0.5 transition-colors"
																			onClick={(e) => {
																				e.stopPropagation();
																				setSaveTemplateScene(scene);
																			}}
																		>
																			<Save className="size-3.5" />
																		</button>
																	</>
																)}
															{((isSelectMode &&
																selectedScenes.has(scene.id)) ||
																(!isSelectMode &&
																	currentScene?.id === scene.id)) && (
																<Check className="size-4" />
															)}
														</div>
													</div>
												)}
											</Draggable>
										))}
										{provided.placeholder}
									</div>
								)}
							</Droppable>
						</DragDropContext>
					)}
				</div>
			</SheetContent>

			{saveTemplateScene && (
				<SaveAsTemplateDialog
					isOpen={!!saveTemplateScene}
					onOpenChange={(open) => {
						if (!open) setSaveTemplateScene(null);
					}}
					scene={saveTemplateScene}
				/>
			)}
		</Sheet>
	);
}

function DeleteDialog({
	count,
	onDelete,
	disabled,
	trigger,
}: {
	count: number;
	onDelete: () => void;
	disabled?: boolean;
	trigger: React.ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const t = useT("editor");
	const tc = useT("common");

	const handleDelete = () => {
		onDelete();
		setOpen(false);
	};

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger asChild>{trigger}</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("scenes.delete_dialog_title")}</DialogTitle>
					<DialogDescription>
						{count === 1
							? t("scenes.delete_dialog_body_singular")
							: t("scenes.delete_dialog_body_plural", { count })}
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<Button variant="outline" onClick={() => setOpen(false)}>
						{tc("actions.cancel")}
					</Button>
					<Button
						variant="destructive"
						onClick={handleDelete}
						disabled={disabled}
					>
						{t("scenes.delete_confirm")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
