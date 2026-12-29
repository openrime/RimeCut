import type { AgentTool } from "rimeagent";
import type { ToolContext } from "./tool-context";
import {
	domainTool,
	stringArg as str,
	objectArg as obj,
	enumArg,
	booleanArg as bool,
} from "./domain-tool";
import {
	READ_ANNOTATIONS,
	APPROVAL_ANNOTATIONS,
	PLAYBACK_ANNOTATIONS,
} from "./annotations";
import { featureRegistry } from "@/lib/plugins/registry";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { usePreferencesStore } from "@/stores/preferences-store";
import { resolveProjectDecodeSelection } from "@/lib/codecs/project-codec-policy";
import {
	startHostTask,
	getHostTask,
	listHostTasks,
	cancelHostTask,
} from "../host-tasks";
import { transcribeTimelineCaptions } from "@/lib/transcription/timeline-captions";
import { TRANSCRIPTION_LANGUAGES } from "@/lib/transcription/supported-languages";
import type { TranscriptionLanguage } from "@/lib/transcription/types";
import type { SubtitleCue } from "@/lib/subtitles/types";
import { insertCaptionChunksAsTextTrack } from "@/lib/subtitles/insert";
import { parseSubtitleFile } from "@/lib/subtitles/parse";
import { downloadStreamingExport } from "@/lib/export/streaming-output";
import type { ExportOptions } from "@/lib/export";
import { DEFAULT_EXPORT_OPTIONS } from "@/lib/export/defaults";
import { usePreviewStore } from "@/stores/preview-store";
import { isGuideId } from "@/lib/guides";

export function createPanelProjectTools(ctx: ToolContext): AgentTool[] {
	const scope = () => ({
		projectId: ctx.editor().project.getActive().metadata.id,
		sceneId: ctx.editor().scenes.getActiveScene().id,
	});
	return [
		domainTool(
			"get_project_state",
			"Read project settings, offline media IDs, scenes, available providers and codec state. Does not expose credentials or media bytes.",
			{},
			[],
			() => {
				const editor = ctx.editor(),
					project = editor.project.getActive();
				return {
					projectId: project.metadata.id,
					name: project.metadata.name,
					settings: project.settings,
					scenes: editor.scenes
						.getScenes()
						.map(({ id, name, isMain }) => ({ id, name, isMain })),
					offlineMedia: editor.media
						.getOfflineAssets()
						.map(({ id, name }) => ({ id, name })),
					codec: featureRegistry.getCodecBackendRouter().getSnapshot(),
				};
			},
			READ_ANNOTATIONS,
		),
		domainTool(
			"set_project_settings",
			"Change canvas/FPS/background through the canonical settings transaction. Rational FPS numerator/denominator must both be positive integers.",
			{
				width: { type: "number", minimum: 1 },
				height: { type: "number", minimum: 1 },
				fpsNumerator: { type: "number", minimum: 1 },
				fpsDenominator: { type: "number", minimum: 1 },
				background: obj,
			},
			[],
			async (args) => {
				const editor = ctx.editor();
				if (
					(args.width === undefined) !== (args.height === undefined) ||
					(args.fpsNumerator === undefined) !==
						(args.fpsDenominator === undefined)
				)
					throw new Error(
						"Supply both dimensions or both rational FPS components.",
					);
				for (const key of ["width", "height", "fpsNumerator", "fpsDenominator"])
					if (args[key] !== undefined && !Number.isSafeInteger(args[key]))
						throw new Error(`${key} must be an integer.`);
				const settings: Partial<ExportSettings> = {};
				if (args.width !== undefined)
					settings.canvasSize = {
						width: args.width as number,
						height: args.height as number,
					};
				if (args.fpsNumerator !== undefined)
					settings.fps = {
						numerator: args.fpsNumerator as number,
						denominator: args.fpsDenominator as number,
					};
				if (args.background !== undefined) {
					const background = args.background as ExportSettings["background"];
					if (
						background.type === "color"
							? typeof background.color !== "string"
							: background.type !== "blur" ||
								!Number.isFinite(background.blurIntensity) ||
								background.blurIntensity < 0
					)
						throw new Error("Invalid background.");
					settings.background = background;
				}
				if (!Object.keys(settings).length)
					throw new Error("No settings supplied.");
				await editor.project.updateSettings({ settings });
				return editor.project.getActive().settings;
			},
			undefined,
			true,
		),
		domainTool(
			"select_codec_backend",
			"Select decode/encode preference through the existing provider router, preserving project ProRes overrides and atomic provider selection.",
			{
				operation: enumArg("decode", "encode"),
				preference: enumArg("auto", "web", "native"),
			},
			["operation", "preference"],
			async (args) => {
				const operation = args.operation as "decode" | "encode",
					requested = args.preference as "auto" | "web" | "native";
				const resolution =
					operation === "decode"
						? resolveProjectDecodeSelection({
								platform: getCurrentPlatform(),
								media: ctx.editor().media.getAssets(),
								requested,
							})
						: null;
				const preference = resolution?.preference ?? requested;
				if (!resolution?.hasProres)
					usePreferencesStore.getState().setCodecBackend(operation, preference);
				if (!(await featureRegistry.selectCodecBackend(operation, preference)))
					throw new Error("Requested codec backend could not be activated.");
				return {
					requested,
					preference,
					overrideReason: resolution?.overrideReason ?? null,
					state: featureRegistry.getCodecBackendRouter().getSnapshot(),
				};
			},
		),
		domainTool(
			"save_project",
			"Flush the current project through the existing save manager.",
			{},
			[],
			async () => {
				await ctx.editor().project.saveCurrentProject();
			},
		),
		domainTool(
			"manage_project_file",
			"Export a portable project file or import/open an explicit project JSON document. Import preserves host admission and migration checks.",
			{
				action: enumArg("export", "import", "open"),
				json: str,
				projectId: str,
				includeLocators: bool,
			},
			["action"],
			async (args) => {
				const manager = ctx.editor().project;
				if (args.action === "export")
					return manager.exportProjectFile(args.includeLocators !== false);
				if (args.action === "import") {
					if (typeof args.json !== "string")
						throw new Error("json is required.");
					return { projectId: await manager.importProjectFile(args.json) };
				}
				if (typeof args.projectId !== "string")
					throw new Error("projectId is required.");
				await manager.loadProject({ id: args.projectId });
			},
			APPROVAL_ANNOTATIONS,
		),
		domainTool(
			"start_export",
			"Start the shared video export pipeline and return a host task ID. Poll get_host_task for progress; cancel_host_task requests cancellation. Delivers the output through the same host download path as the export dialog.",
			{
				format: enumArg("mp4", "mp4-hevc"),
				quality: enumArg("efficient", "balanced", "high"),
				resolutionHeight: {
					type: "number",
					enum: [720, 1080, 1440, 2160, 4320],
				},
				includeAudio: bool,
				sceneId: str,
			},
			[],
			(args) => {
				const editor = ctx.editor();
				if (editor.project.getExportState().isExporting)
					throw new Error("An export is already running.");
				const options = { ...DEFAULT_EXPORT_OPTIONS, ...args } as ExportOptions;
				return startHostTask(
					{ ...scope(), kind: "export" },
					async (signal, progress) => {
						signal.throwIfAborted();
						const off = editor.project.subscribe(() =>
							progress(editor.project.getExportState().progress * 100),
						);
						try {
							const result = await editor.project.export({ options });
							if (!result.success || !result.output)
								throw new Error(
									result.error ??
										(result.cancelled
											? "Export cancelled."
											: "Export produced no output."),
								);
							if (signal.aborted) {
								await result.output.discard();
								signal.throwIfAborted();
							}
							await downloadStreamingExport(result.output);
							return {
								filename: result.output.filename,
								byteLength: result.output.byteLength(),
							};
						} finally {
							off();
						}
					},
					() => editor.project.cancelExport(),
				);
			},
			APPROVAL_ANNOTATIONS,
		),
		domainTool(
			"start_transcription",
			"Run the shared local timeline transcription pipeline. Returns a task ID; completed captions are applied only by apply_transcription, keeping edits attributable. No implicit remote media upload.",
			{ language: str },
			[],
			(args) => {
				const language = (args.language ?? "auto") as TranscriptionLanguage;
				if (
					language !== "auto" &&
					!TRANSCRIPTION_LANGUAGES.some((entry) => entry.code === language)
				)
					throw new Error("Unsupported transcription language.");
				const editor = ctx.editor();
				return startHostTask(
					{ ...scope(), kind: "transcription" },
					(signal, progress) =>
						transcribeTimelineCaptions({
							editor,
							language,
							signal,
							onProgress: (value) => progress(value.progress),
						}),
				);
			},
		),
		domainTool(
			"get_host_task",
			"Read this project's export/transcription task state, error and result. Omitting taskId lists tasks.",
			{ taskId: str },
			[],
			(args) =>
				args.taskId
					? getHostTask(args.taskId as string, scope().projectId)
					: listHostTasks(scope().projectId),
			READ_ANNOTATIONS,
		),
		domainTool(
			"cancel_host_task",
			"Request cancellation of an active export/transcription task. Cancellation becomes terminal only after the task drains.",
			{ taskId: str },
			["taskId"],
			(args) => cancelHostTask(args.taskId as string, scope().projectId),
			PLAYBACK_ANNOTATIONS,
		),
		domainTool(
			"apply_transcription",
			"Insert completed transcription cues as a single undoable text track in the originating scene.",
			{ taskId: str },
			["taskId"],
			async (args) => {
				const current = scope(),
					task = getHostTask(args.taskId as string, current.projectId);
				if (
					task.kind !== "transcription" ||
					task.status !== "succeeded" ||
					task.sceneId !== current.sceneId
				)
					throw new Error(
						"Completed transcription for this scene is required.",
					);
				const trackId = await insertCaptionChunksAsTextTrack({
					editor: ctx.editor(),
					captions: task.result as SubtitleCue[],
				});
				if (!trackId) throw new Error("No captions inserted.");
				return { trackId };
			},
			undefined,
			true,
		),
		domainTool(
			"import_subtitles",
			"Parse SRT/ASS text with the same parser as the Captions panel and insert cues in one text track. Returns parser warnings.",
			{ fileName: str, text: { type: "string" } },
			["fileName", "text"],
			async (args) => {
				const parsed = parseSubtitleFile({
					fileName: args.fileName as string,
					input: args.text as string,
				});
				if (!parsed.captions.length) throw new Error("No valid subtitle cues.");
				return {
					trackId: await insertCaptionChunksAsTextTrack({
						editor: ctx.editor(),
						captions: parsed.captions,
					}),
					warnings: parsed.warnings,
					skippedCueCount: parsed.skippedCueCount,
				};
			},
			undefined,
			true,
		),
		domainTool(
			"save_snapshot",
			"Save a local preview snapshot through the renderer. This does not send image bytes to a model.",
			{ destination: enumArg("file", "clipboard") },
			[],
			async (args) => {
				const result =
					args.destination === "clipboard"
						? await ctx.editor().renderer.copySnapshot()
						: await ctx.editor().renderer.saveSnapshot();
				if (!result.success)
					throw new Error(result.error ?? "Snapshot failed.");
			},
			APPROVAL_ANNOTATIONS,
		),
		domainTool(
			"set_preview_overlays",
			"Configure preview guides, bookmark/telemetry overlays and scope visibility in the existing view store; project content stays independent.",
			{
				guide: { type: "string" },
				scopeVisible: bool,
				bookmarks: bool,
				telemetry: bool,
			},
			[],
			(args) => {
				const store = usePreviewStore.getState();
				if (args.guide !== undefined) {
					if (args.guide !== "" && !isGuideId(args.guide as string))
						throw new Error("Unknown guide.");
					if (args.guide === "") {
						if (store.activeGuide) store.toggleGuide(store.activeGuide);
					} else if (store.activeGuide !== args.guide)
						store.toggleGuide(
							args.guide as string as NonNullable<typeof store.activeGuide>,
						);
				}
				if (args.scopeVisible !== undefined)
					store.setScopePanelVisible(args.scopeVisible as boolean);
				if (args.bookmarks !== undefined)
					store.setOverlayVisibility({
						overlay: "bookmarks",
						isVisible: args.bookmarks as boolean,
					});
				if (args.telemetry !== undefined)
					store.setOverlayVisibility({
						overlay: "temporalEmaTelemetry",
						isVisible: args.telemetry as boolean,
					});
				const next = usePreviewStore.getState();
				return {
					guide: next.activeGuide,
					overlays: next.overlays,
					scopeVisible: next.scopePanelVisible,
				};
			},
			PLAYBACK_ANNOTATIONS,
		),
	];
}

type ExportSettings = ReturnType<ToolContext["editor"]>["project"] extends {
	getActive(): infer P;
}
	? P extends { settings: infer S }
		? S
		: never
	: never;
