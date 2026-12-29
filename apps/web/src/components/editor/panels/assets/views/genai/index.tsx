"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
	AiMagicIcon,
	Delete02Icon,
	ImageAdd02Icon,
	PlayIcon,
	PlusSignIcon,
	Settings01Icon,
	VideoReplayIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { mediaFormatRegistry } from "@/lib/plugins/format-registry";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useT } from "@/lib/i18n";

import { useEditor } from "@/hooks/use-editor";
import { cn } from "@/utils/ui";
import { getDefaultVideoResolution } from "@/lib/genai/video/provider-registry";
import { runVideoGeneration } from "@/lib/genai/video/run-video-generation";
import {
	generateOpenAIImages,
	OpenAIImageApiKeyMissingError,
	pickOpenAIImageSize,
} from "@/lib/genai/openai-image-client";
import { insertGenaiVideoIntoTimeline } from "@/lib/genai/insert-video";
import { materializeGenaiImage } from "@/lib/genai/insert-image";
import {
	writeImagePrompt,
	writeSeedancePrompt,
} from "@/lib/genai/prompt-enhance";
import { useGenaiSettingsStore } from "@/stores/genai-settings-store";
import { type GenaiTask, useGenaiTasksStore } from "@/stores/genai-tasks-store";
import { useAssetsPanelStore } from "@/stores/assets-panel-store";
import type { EditorCore } from "@/core";
import {
	useGenaiReferencesStore,
	EMPTY_GENAI_REFERENCES,
	type GenaiReferenceSlot,
} from "@/stores/genai-references-store";

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

const DURATION_OPTIONS = [4, 5, 8, 10, 12, 15] as const;
const RATIO_OPTIONS = ["16:9", "9:16", "1:1", "2.35:1"] as const;
const MAX_INFLIGHT_VIDEO_TASKS = 3;

function makeId(): string {
	// crypto.randomUUID is available in every modern browser + Node + Bun.
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

type ReferenceSlot = GenaiReferenceSlot;

// -----------------------------------------------------------------------------
// Top-level view
// -----------------------------------------------------------------------------

export function GenAIView() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const settings = useGenaiSettingsStore();
	const tasks = useGenaiTasksStore((s) => s.tasks);
	const selectedProvider = settings.selectedVideoModel.provider;
	const selectedCredentials = settings.videoProviders[selectedProvider];

	const [prompt, setPrompt] = useState("");
	const [aspectRatio, setAspectRatio] =
		useState<(typeof RATIO_OPTIONS)[number]>("16:9");
	const [durationSeconds, setDurationSeconds] =
		useState<(typeof DURATION_OPTIONS)[number]>(5);
	const resolution = getDefaultVideoResolution(selectedProvider);
	const projectId = useEditor(
		(current) => current.project.getActiveOrNull()?.metadata.id,
	);
	const refs = useGenaiReferencesStore((state) =>
		projectId
			? (state.byProject[projectId] ?? EMPTY_GENAI_REFERENCES)
			: EMPTY_GENAI_REFERENCES,
	);
	const setRefs = useCallback(
		(update: React.SetStateAction<ReferenceSlot[]>) => {
			if (!projectId)
				throw new Error("An active project is required for references.");
			useGenaiReferencesStore.getState().setReferences(projectId, update);
		},
		[projectId],
	);
	const [isEnhancing, setIsEnhancing] = useState(false);

	const inflightVideoTasks = useMemo(
		() =>
			tasks.filter(
				(t) =>
					t.kind === "video" &&
					(t.status === "queued" || t.status === "running"),
			).length,
		[tasks],
	);
	const hasVideoKey = selectedCredentials.apiKey.trim().length > 0;
	const canGenerate =
		hasVideoKey &&
		prompt.trim().length > 0 &&
		inflightVideoTasks < MAX_INFLIGHT_VIDEO_TASKS;

	const handleGenerateVideo = useCallback(async () => {
		if (!canGenerate) return;
		try {
			const result = await runVideoGeneration({
				editor,
				provider: selectedProvider,
				model: selectedCredentials.model,
				prompt: prompt.trim(),
				aspectRatio,
				resolution,
				durationSeconds,
				references: refs,
			});
			if (result.mediaId && result.startTimeSeconds !== undefined) {
				toast.success(
					t("assets.genai.toast.video_added", {
						name: result.mediaId,
						seconds: result.startTimeSeconds.toFixed(2),
					}),
				);
			}
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: t("assets.genai.toast.seedance_failed"),
			);
		}
	}, [
		aspectRatio,
		canGenerate,
		durationSeconds,
		editor,
		prompt,
		refs,
		resolution,
		selectedCredentials.model,
		selectedProvider,
		t,
	]);

	const handleEnhancePrompt = useCallback(async () => {
		setIsEnhancing(true);
		try {
			const next = await writeSeedancePrompt({
				intent: prompt || undefined,
				existingPrompt: prompt || undefined,
				durationSeconds,
				aspectRatio,
			});
			if (next) setPrompt(next);
		} catch (err) {
			toast.error(
				err instanceof Error
					? err.message
					: t("assets.genai.toast.enhance_failed"),
			);
		} finally {
			setIsEnhancing(false);
		}
	}, [prompt, durationSeconds, aspectRatio, t]);

	return (
		<div className="flex h-full flex-col">
			<div className="flex items-center justify-between px-4 pt-4 pb-3">
				<div>
					<h2 className="text-sm font-medium">
						{t("assets.genai.header_title")}
					</h2>
					<p className="text-muted-foreground text-xs">
						{t("assets.genai.header_subtitle")}
					</p>
				</div>
				<div className="flex items-center gap-2">
					<Select
						value={selectedProvider}
						onValueChange={(value) =>
							settings.setSelectedVideoProvider(
								value as "seedance" | "minimax-h3",
							)
						}
					>
						<SelectTrigger className="h-7 w-32 text-xs">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="seedance">Seedance</SelectItem>
							<SelectItem value="minimax-h3">MiniMax H3</SelectItem>
						</SelectContent>
					</Select>
					<GenaiSettingsPopover />
				</div>
			</div>
			<Separator />
			<ScrollArea className="flex-1">
				<div className="flex flex-col gap-6 p-4">
					{!hasVideoKey && <EmptyKeyBanner />}

					<ReferencesSection
						editor={editor}
						refs={refs}
						setRefs={setRefs}
						aspectRatio={aspectRatio}
					/>

					<PromptSection
						prompt={prompt}
						setPrompt={setPrompt}
						aspectRatio={aspectRatio}
						setAspectRatio={setAspectRatio}
						durationSeconds={durationSeconds}
						setDurationSeconds={setDurationSeconds}
						onEnhance={handleEnhancePrompt}
						isEnhancing={isEnhancing}
					/>

					<Button
						size="lg"
						className="w-full"
						disabled={!canGenerate}
						onClick={handleGenerateVideo}
					>
						<HugeiconsIcon icon={PlayIcon} className="mr-2 size-4" />
						{t("assets.genai.cta.generate", {
							duration: durationSeconds,
							ratio: aspectRatio,
						})}
					</Button>
					{!hasVideoKey && (
						<p className="text-muted-foreground text-center text-xs">
							{t("assets.genai.cta.no_key_hint")}
						</p>
					)}
					{hasVideoKey && inflightVideoTasks >= MAX_INFLIGHT_VIDEO_TASKS && (
						<p className="text-muted-foreground text-center text-xs">
							{t("assets.genai.cta.busy_hint", {
								max: MAX_INFLIGHT_VIDEO_TASKS,
							})}
						</p>
					)}

					<TaskList editor={editor} tasks={tasks} />
				</div>
			</ScrollArea>
		</div>
	);
}

function EmptyKeyBanner() {
	const t = useT("editor.panels");
	return (
		<div className="border-border/60 bg-accent/40 flex flex-col gap-1 rounded-md border p-3 text-xs">
			<p className="text-foreground font-medium">
				{t("assets.genai.empty.title")}
			</p>
			<p className="text-muted-foreground">{t("assets.genai.empty.byok")}</p>
			<ul className="text-muted-foreground list-disc pl-5">
				<li>
					<span className="text-foreground">
						{t("assets.genai.empty.ark_line")}
					</span>
					<a
						href="https://console.volcengine.com/ark/"
						target="_blank"
						rel="noreferrer"
						className="text-primary underline"
					>
						console.volcengine.com/ark/
					</a>
				</li>
				<li>
					<span className="text-foreground">
						{t("assets.genai.empty.openai_line")}
					</span>
					<a
						href="https://platform.openai.com/api-keys"
						target="_blank"
						rel="noreferrer"
						className="text-primary underline"
					>
						platform.openai.com/api-keys
					</a>
				</li>
			</ul>
		</div>
	);
}

// -----------------------------------------------------------------------------
// References
// -----------------------------------------------------------------------------

function ReferencesSection({
	editor,
	refs,
	setRefs,
	aspectRatio,
}: {
	editor: EditorCore;
	refs: ReferenceSlot[];
	setRefs: React.Dispatch<React.SetStateAction<ReferenceSlot[]>>;
	aspectRatio: string;
}) {
	const t = useT("editor.panels");
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [showImageGen, setShowImageGen] = useState(false);

	const handleUploadClick = () => fileInputRef.current?.click();

	const handleFilesChosen = async (files: FileList | null) => {
		if (!files || files.length === 0) return;
		const project = editor.project.getActive();
		const projectId = project.metadata.id;

		for (const file of Array.from(files)) {
			const isImage = file.type.startsWith("image/");
			const isVideo = file.type.startsWith("video/");
			if (!isImage && !isVideo) {
				toast.error(
					t("assets.genai.toast.image_only_or_video", { name: file.name }),
				);
				continue;
			}
			try {
				const saved = await editor.media.addMediaAsset({
					projectId,
					asset: {
						id: `genai-upload-${makeId()}`,
						name: file.name,
						type: isImage ? "image" : "video",
						source: { kind: "file", file },
						size: file.size,
						lastModified: file.lastModified,
						ephemeral: true,
					},
				});
				if (saved) {
					setRefs((prev) => [
						...prev,
						{
							id: makeId(),
							mediaAssetId: saved.id,
							role: "first_frame",
							name: saved.name,
						},
					]);
				}
			} catch (err) {
				toast.error(
					err instanceof Error
						? err.message
						: t("assets.genai.toast.add_failed", { name: file.name }),
				);
			}
		}
		if (fileInputRef.current) fileInputRef.current.value = "";
	};

	const handleImageGenerated = (mediaId: string, name: string) => {
		setRefs((prev) => [
			...prev,
			{ id: makeId(), mediaAssetId: mediaId, role: "first_frame", name },
		]);
	};

	const handleRemove = (slotId: string) => {
		setRefs((prev) => prev.filter((r) => r.id !== slotId));
	};

	const handleRoleChange = (slotId: string, role: ReferenceSlot["role"]) => {
		setRefs((prev) => prev.map((r) => (r.id === slotId ? { ...r, role } : r)));
	};

	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center justify-between">
				<Label className="text-xs font-medium">
					{t("assets.genai.refs.label")}
				</Label>
				<span className="text-muted-foreground text-xs">
					{t("assets.genai.refs.count", { count: refs.length, max: 12 })}
				</span>
			</div>
			<div className="flex flex-wrap gap-2">
				{refs.map((slot, idx) => (
					<div
						key={slot.id}
						className="border-border bg-accent/40 relative flex w-32 flex-col gap-1 rounded-md border p-2"
					>
						<div className="text-foreground truncate text-xs" title={slot.name}>
							@{idx + 1} · {slot.name}
						</div>
						<Select
							value={slot.role}
							onValueChange={(v) =>
								handleRoleChange(slot.id, v as ReferenceSlot["role"])
							}
						>
							<SelectTrigger className="h-7 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="first_frame">
									{t("assets.genai.refs.role_first_frame")}
								</SelectItem>
								<SelectItem value="last_frame">
									{t("assets.genai.refs.role_last_frame")}
								</SelectItem>
							</SelectContent>
						</Select>
						<Button
							variant="text"
							size="icon"
							className="text-muted-foreground hover:text-destructive absolute top-1 right-1 size-5"
							onClick={() => handleRemove(slot.id)}
							title={t("assets.genai.refs.remove_tooltip")}
						>
							<HugeiconsIcon icon={Delete02Icon} className="size-3.5" />
						</Button>
					</div>
				))}
				<Button
					variant="text"
					size="sm"
					onClick={handleUploadClick}
					className="border-border h-auto min-h-16 border border-dashed"
				>
					<HugeiconsIcon icon={PlusSignIcon} className="mr-1 size-4" />
					{t("assets.genai.refs.upload")}
				</Button>
				<Popover open={showImageGen} onOpenChange={setShowImageGen}>
					<PopoverTrigger asChild>
						<Button
							variant="text"
							size="sm"
							className="border-border h-auto min-h-16 border border-dashed"
						>
							<HugeiconsIcon icon={ImageAdd02Icon} className="mr-1 size-4" />
							{t("assets.genai.refs.generate_image_button")}
						</Button>
					</PopoverTrigger>
					<PopoverContent align="start" className="w-96 space-y-3">
						<ImageGenerator
							editor={editor}
							defaultAspectRatio={aspectRatio}
							onGenerated={handleImageGenerated}
							onClose={() => setShowImageGen(false)}
						/>
					</PopoverContent>
				</Popover>
			</div>
			<input
				ref={fileInputRef}
				type="file"
				className="hidden"
				accept={`image/*,video/*,${mediaFormatRegistry.getAcceptString()}`}
				multiple
				onChange={(e) => handleFilesChosen(e.target.files)}
			/>
		</div>
	);
}

// -----------------------------------------------------------------------------
// Image generator sub-panel (inside the popover)
// -----------------------------------------------------------------------------

function ImageGenerator({
	editor,
	defaultAspectRatio,
	onGenerated,
	onClose,
}: {
	editor: EditorCore;
	defaultAspectRatio: string;
	onGenerated: (mediaId: string, name: string) => void;
	onClose: () => void;
}) {
	const t = useT("editor.panels");
	const settings = useGenaiSettingsStore();
	const [prompt, setPrompt] = useState("");
	const [aspectRatio, setAspectRatio] = useState(defaultAspectRatio);
	const [n, setN] = useState<1 | 2 | 3 | 4>(1);
	const [isGenerating, setIsGenerating] = useState(false);
	const [isEnhancing, setIsEnhancing] = useState(false);

	const hasKey = settings.openaiImage.apiKey.trim().length > 0;

	const handleEnhance = async () => {
		if (!prompt.trim()) return;
		setIsEnhancing(true);
		try {
			const next = await writeImagePrompt({ intent: prompt });
			if (next) setPrompt(next);
		} catch (err) {
			toast.error(
				err instanceof Error
					? err.message
					: t("assets.genai.toast.enhance_failed"),
			);
		} finally {
			setIsEnhancing(false);
		}
	};

	const handleGenerate = async () => {
		if (!hasKey) {
			toast.error(t("assets.genai.toast.openai_key_missing"));
			return;
		}
		if (!prompt.trim()) return;

		const taskId = makeId();
		const tasksStore = useGenaiTasksStore.getState();
		const now = Date.now();
		tasksStore.add({
			id: taskId,
			kind: "image",
			status: "running",
			prompt: prompt.trim(),
			model: settings.openaiImage.model,
			aspectRatio,
			createdAt: now,
			updatedAt: now,
			progressPercent: 40,
		});

		setIsGenerating(true);
		try {
			const results = await generateOpenAIImages({
				apiKey: settings.openaiImage.apiKey,
				baseUrl: settings.openaiImage.baseUrl,
				model: settings.openaiImage.model,
				prompt: prompt.trim(),
				n,
				size: pickOpenAIImageSize(aspectRatio),
			});

			const mediaIds: string[] = [];
			for (let i = 0; i < results.length; i++) {
				const r = results[i];
				try {
					const materialized = await materializeGenaiImage({
						editor,
						batchId: taskId,
						variantIndex: i,
						b64: r.b64,
						mimeType: r.mimeType,
						prompt: prompt.trim(),
						model: settings.openaiImage.model,
						aspectRatio,
					});
					mediaIds.push(materialized.mediaId);
					onGenerated(materialized.mediaId, materialized.name);
				} catch (err) {
					console.error("Failed to materialize image variant", err);
				}
			}

			tasksStore.patch(taskId, {
				status: "succeeded",
				progressPercent: 100,
				mediaAssetIds: mediaIds,
			});
			toast.success(
				t("assets.genai.toast.images_generated", { count: mediaIds.length }),
			);
			onClose();
		} catch (err) {
			const msg =
				err instanceof OpenAIImageApiKeyMissingError
					? err.message
					: err instanceof Error
						? err.message
						: t("assets.genai.toast.image_gen_failed");
			tasksStore.patch(taskId, { status: "failed", errorMessage: msg });
			toast.error(msg);
		} finally {
			setIsGenerating(false);
		}
	};

	return (
		<div className="space-y-3">
			<p className="text-sm font-medium">{t("assets.genai.image_gen.title")}</p>
			<Textarea
				value={prompt}
				onChange={(e) => setPrompt(e.target.value)}
				placeholder={t("assets.genai.image_gen.placeholder")}
				rows={3}
				className="text-xs"
			/>
			<div className="flex items-center gap-2">
				<Button
					variant="text"
					size="sm"
					onClick={handleEnhance}
					disabled={isEnhancing || !prompt.trim()}
				>
					{isEnhancing ? (
						<Spinner className="mr-1 size-3" />
					) : (
						<HugeiconsIcon icon={AiMagicIcon} className="mr-1 size-3.5" />
					)}
					{t("assets.genai.image_gen.enhance")}
				</Button>
				<Select value={aspectRatio} onValueChange={(v) => setAspectRatio(v)}>
					<SelectTrigger className="h-7 flex-1 text-xs">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{RATIO_OPTIONS.map((r) => (
							<SelectItem key={r} value={r}>
								{r}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Select
					value={String(n)}
					onValueChange={(v) => setN(Number(v) as 1 | 2 | 3 | 4)}
				>
					<SelectTrigger className="h-7 w-16 text-xs">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="1">1</SelectItem>
						<SelectItem value="2">2</SelectItem>
						<SelectItem value="3">3</SelectItem>
						<SelectItem value="4">4</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<div className="flex justify-end gap-2">
				<Button variant="text" size="sm" onClick={onClose}>
					{t("assets.genai.image_gen.cancel")}
				</Button>
				<Button
					size="sm"
					onClick={handleGenerate}
					disabled={!hasKey || !prompt.trim() || isGenerating}
				>
					{isGenerating && <Spinner className="mr-1 size-3" />}
					{t("assets.genai.image_gen.generate")}
				</Button>
			</div>
			{!hasKey && (
				<p className="text-muted-foreground text-xs">
					{t("assets.genai.image_gen.no_key_hint")}
				</p>
			)}
		</div>
	);
}

// -----------------------------------------------------------------------------
// Prompt section
// -----------------------------------------------------------------------------

function PromptSection({
	prompt,
	setPrompt,
	aspectRatio,
	setAspectRatio,
	durationSeconds,
	setDurationSeconds,
	onEnhance,
	isEnhancing,
}: {
	prompt: string;
	setPrompt: (v: string) => void;
	aspectRatio: (typeof RATIO_OPTIONS)[number];
	setAspectRatio: (v: (typeof RATIO_OPTIONS)[number]) => void;
	durationSeconds: (typeof DURATION_OPTIONS)[number];
	setDurationSeconds: (v: (typeof DURATION_OPTIONS)[number]) => void;
	onEnhance: () => void;
	isEnhancing: boolean;
}) {
	const t = useT("editor.panels");
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center justify-between">
				<Label className="text-xs font-medium">
					{t("assets.genai.prompt.label")}
				</Label>
				<span className="text-muted-foreground text-xs">
					{t("assets.genai.prompt.char_count", { count: prompt.length })}
				</span>
			</div>
			<Textarea
				value={prompt}
				onChange={(e) => setPrompt(e.target.value)}
				placeholder={t("assets.genai.prompt.placeholder")}
				rows={18}
				className="text-xs"
			/>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="text"
					size="sm"
					onClick={onEnhance}
					disabled={isEnhancing}
				>
					{isEnhancing ? (
						<Spinner className="mr-1 size-3" />
					) : (
						<HugeiconsIcon icon={AiMagicIcon} className="mr-1 size-3.5" />
					)}
					{t("assets.genai.prompt.enhance")}
				</Button>
				<Select
					value={aspectRatio}
					onValueChange={(v) =>
						setAspectRatio(v as (typeof RATIO_OPTIONS)[number])
					}
				>
					<SelectTrigger className="h-7 w-24 text-xs">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{RATIO_OPTIONS.map((r) => (
							<SelectItem key={r} value={r}>
								{r}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Select
					value={String(durationSeconds)}
					onValueChange={(v) =>
						setDurationSeconds(Number(v) as (typeof DURATION_OPTIONS)[number])
					}
				>
					<SelectTrigger className="h-7 w-20 text-xs">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{DURATION_OPTIONS.map((d) => (
							<SelectItem key={d} value={String(d)}>
								{t("assets.genai.duration_seconds", { seconds: d })}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
		</div>
	);
}

// -----------------------------------------------------------------------------
// Task list
// -----------------------------------------------------------------------------

function TaskList({
	editor,
	tasks,
}: {
	editor: EditorCore;
	tasks: GenaiTask[];
}) {
	const t = useT("editor.panels");
	const remove = useGenaiTasksStore((s) => s.remove);
	const requestRevealMedia = useAssetsPanelStore((s) => s.requestRevealMedia);

	if (tasks.length === 0) return null;

	return (
		<div className="flex flex-col gap-2">
			<Label className="text-xs font-medium">
				{t("assets.genai.tasks.label")}
			</Label>
			<div className="flex flex-col gap-2">
				{tasks.map((task) => (
					<div
						key={task.id}
						className="border-border/60 bg-accent/30 flex items-center gap-2 rounded-md border p-2"
					>
						<div
							className={cn(
								"size-2 shrink-0 rounded-full",
								task.status === "queued" && "bg-yellow-500",
								task.status === "running" && "bg-blue-500 animate-pulse",
								task.status === "succeeded" && "bg-green-500",
								task.status === "failed" && "bg-red-500",
								task.status === "cancelled" && "bg-muted-foreground",
							)}
						/>
						<div className="min-w-0 flex-1">
							<div className="truncate text-xs" title={task.prompt}>
								{task.kind === "video" ? "🎬" : "🖼"}{" "}
								{task.prompt.split("\n")[0]}
							</div>
							<div className="text-muted-foreground text-[10px]">
								{t(`assets.genai.status.${task.status}`)}
								{task.status === "failed" && task.errorMessage
									? ` · ${task.errorMessage.slice(0, 80)}`
									: ""}
							</div>
						</div>
						<div className="flex shrink-0 items-center gap-1">
							{task.status === "succeeded" &&
								task.kind === "video" &&
								task.mediaAssetId && (
									<Button
										variant="text"
										size="icon"
										className="text-muted-foreground hover:text-foreground size-6"
										title={t("assets.genai.tasks.reinsert_tooltip")}
										onClick={async () => {
											const asset = editor.media
												.getAssets()
												.find((a) => a.id === task.mediaAssetId);
											const provenance = asset?.genaiVideo;
											if (!provenance) return;
											try {
												await insertGenaiVideoIntoTimeline({
													editor,
													provider: provenance.provider,
													taskId: provenance.providerTaskId,
													videoUrl: provenance.sourceUrl ?? "",
													prompt: provenance.prompt,
													model: provenance.model,
													aspectRatio: provenance.aspectRatio,
													resolution: provenance.resolution ?? "",
													durationSeconds: provenance.durationSeconds,
												});
											} catch (err) {
												toast.error(
													err instanceof Error
														? err.message
														: t("assets.genai.toast.reinsert_failed"),
												);
											}
										}}
									>
										<HugeiconsIcon icon={VideoReplayIcon} className="size-4" />
									</Button>
								)}
							{task.status === "succeeded" &&
								((task.kind === "video" && task.mediaAssetId) ||
									(task.kind === "image" && task.mediaAssetIds?.[0])) && (
									<Button
										variant="text"
										size="icon"
										className="text-muted-foreground hover:text-foreground size-6"
										title={t("assets.genai.tasks.open_tooltip")}
										onClick={() => {
											const first =
												task.kind === "video"
													? task.mediaAssetId
													: task.mediaAssetIds?.[0];
											if (first) requestRevealMedia(first);
										}}
									>
										<HugeiconsIcon icon={PlayIcon} className="size-4" />
									</Button>
								)}
							<Button
								variant="text"
								size="icon"
								className="text-muted-foreground hover:text-destructive size-6"
								title={t("assets.genai.tasks.remove_tooltip")}
								onClick={() => remove(task.id)}
							>
								<HugeiconsIcon icon={Delete02Icon} className="size-4" />
							</Button>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

// -----------------------------------------------------------------------------
// Settings popover
// -----------------------------------------------------------------------------

function GenaiSettingsPopover() {
	const t = useT("editor.panels");
	const settings = useGenaiSettingsStore();
	const [open, setOpen] = useState(false);
	const seedance = settings.videoProviders.seedance;
	const minimax = settings.videoProviders["minimax-h3"];
	const openai = settings.openaiImage;
	const hasVideoKey = Boolean(seedance.apiKey.trim() || minimax.apiKey.trim());

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="text"
					size="icon"
					className={cn(
						hasVideoKey || openai.apiKey.trim()
							? "text-primary"
							: "text-muted-foreground",
					)}
					title={t("assets.genai.settings.tooltip")}
				>
					<HugeiconsIcon icon={Settings01Icon} />
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-96 space-y-4">
				<div className="space-y-1">
					<p className="text-sm font-medium">
						{t("assets.genai.settings.title")}
					</p>
					<p className="text-muted-foreground text-xs">
						{t("assets.genai.settings.subtitle")}
					</p>
				</div>

				<div className="space-y-2">
					<Label className="text-xs font-semibold">
						{t("assets.genai.settings.ark_label")}
					</Label>
					<Input
						size="sm"
						type="password"
						placeholder={t("assets.genai.settings.ark_key_placeholder")}
						value={seedance.apiKey}
						onChange={(e) =>
							settings.setVideoProvider("seedance", { apiKey: e.target.value })
						}
					/>
					<Input
						size="sm"
						placeholder={t("assets.genai.settings.ark_base_placeholder")}
						value={seedance.baseUrl}
						onChange={(e) =>
							settings.setVideoProvider("seedance", { baseUrl: e.target.value })
						}
					/>
					<Input
						size="sm"
						placeholder={t("assets.genai.settings.ark_model_placeholder")}
						value={seedance.model}
						onChange={(e) =>
							settings.setVideoProvider("seedance", { model: e.target.value })
						}
					/>
				</div>

				<Separator />

				<div className="space-y-2">
					<Label className="text-xs font-semibold">
						{t("assets.genai.settings.minimax_label")}
					</Label>
					<Input
						size="sm"
						type="password"
						placeholder={t("assets.genai.settings.minimax_key_placeholder")}
						value={minimax.apiKey}
						onChange={(e) =>
							settings.setVideoProvider("minimax-h3", {
								apiKey: e.target.value,
							})
						}
					/>
					<Input
						size="sm"
						placeholder={t("assets.genai.settings.minimax_base_placeholder")}
						value={minimax.baseUrl}
						onChange={(e) =>
							settings.setVideoProvider("minimax-h3", {
								baseUrl: e.target.value,
							})
						}
					/>
					<Input
						size="sm"
						placeholder={t("assets.genai.settings.minimax_model_placeholder")}
						value={minimax.model}
						onChange={(e) =>
							settings.setVideoProvider("minimax-h3", { model: e.target.value })
						}
					/>
				</div>

				<Separator />

				<div className="space-y-2">
					<Label className="text-xs font-semibold">
						{t("assets.genai.settings.openai_image_label")}
					</Label>
					<Input
						size="sm"
						type="password"
						placeholder={t("assets.genai.settings.openai_key_placeholder")}
						value={openai.apiKey}
						onChange={(e) =>
							settings.setOpenAIImage({ apiKey: e.target.value })
						}
					/>
					<Input
						size="sm"
						placeholder={t("assets.genai.settings.openai_base_placeholder")}
						value={openai.baseUrl}
						onChange={(e) =>
							settings.setOpenAIImage({ baseUrl: e.target.value })
						}
					/>
					<Input
						size="sm"
						placeholder={t("assets.genai.settings.openai_model_placeholder")}
						value={openai.model}
						onChange={(e) => settings.setOpenAIImage({ model: e.target.value })}
					/>
				</div>

				<div className="flex justify-end gap-2">
					<Button variant="text" size="sm" onClick={() => setOpen(false)}>
						{t("assets.genai.settings.close")}
					</Button>
				</div>
			</PopoverContent>
		</Popover>
	);
}
