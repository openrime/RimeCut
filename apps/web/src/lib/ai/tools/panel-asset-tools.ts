import type { AgentTool } from "rimeagent";
import type { MediaSource } from "@rimecut/api";
import type { ToolContext } from "./tool-context";
import {
	domainTool,
	requireElement,
	stringArg as str,
	objectArg as obj,
	enumArg,
	secondsArg,
} from "./domain-tool";
import { READ_ANNOTATIONS, APPROVAL_ANNOTATIONS } from "./annotations";
import { processMediaAssets } from "@/lib/media/processing";
import { fileUploadSource } from "@/lib/media/file-upload-source";
import { resolveMediaAsset } from "./media/resolve-media";
import {
	readMediaOrganization,
	createMediaFolder,
	updateMediaFolder,
	removeMediaFolder,
	MEDIA_ORGANIZATION_EXTENSION,
	MEDIA_ROOT_FOLDER_ID,
} from "@/lib/media/folders";
import { searchStickers, resolveStickerIntrinsicSize } from "@/lib/stickers";
import {
	buildStickerElement,
	buildGaugeElement,
} from "@/lib/timeline/element-utils";
import { GAUGE_CATALOG } from "@/lib/gauge/gauge-catalog";
import { loadGaugeChannelsForAsset } from "@/lib/gauge/data-service";
import { useCustomLutsStore } from "@/stores/custom-luts-store";
import {
	isNetworkSourceSupported,
	listNetworkSourceConfigs,
	listNetworkSourceDirectory,
	removeNetworkSourceConfig,
	saveNetworkSourceConfig,
	testNetworkSourceConnection,
	downloadNetworkSourceFile,
} from "@/lib/media/network-source";
import type { SaveNetworkSourceInput } from "@/lib/media/network-source";

/** File selection stays in the host; media bytes and credentials never enter tool results. */
export function pickHostFiles(
	accept: string,
	multiple = false,
): Promise<MediaSource[]> {
	if (typeof document === "undefined")
		return Promise.reject(
			new Error("File selection requires the editor surface."),
		);
	return new Promise((resolve, reject) => {
		const input = document.createElement("input");
		input.type = "file";
		input.hidden = true;
		document.body.append(input);
		let settled = false;
		const finish = (sources: MediaSource[]) => {
			if (!settled) {
				settled = true;
				input.remove();
				resolve(sources);
			}
		};
		input.oncancel = () => finish([]);
		input.onchange = () => {
			void Promise.resolve(
				fileUploadSource.normalize(Array.from(input.files ?? [])),
			).then(finish, reject);
		};
		Promise.resolve(
			fileUploadSource.pick({
				accept,
				multiple,
				input,
				onSourcesSelected: finish,
				onFilesSelected: (files) => {
					void Promise.resolve(fileUploadSource.normalize(files)).then(
						finish,
						reject,
					);
				},
			}),
		).catch(reject);
	});
}

export function createPanelAssetTools(ctx: ToolContext): AgentTool[] {
	return [
		domainTool(
			"import_media",
			"Import explicitly supplied native paths, or open the same host file chooser as the media panel. No media is uploaded to the model.",
			{ paths: { type: "array", items: str } },
			[],
			async (args) => {
				const editor = ctx.editor(),
					projectId = editor.project.getActive().metadata.id;
				const sources: MediaSource[] = args.paths
					? (args.paths as string[]).map((path) => ({
							kind: "native-path",
							path,
						}))
					: await pickHostFiles(
							"video/*,audio/*,image/*,.rimv,.lrp,.insv,.360",
							true,
						);
				if (!sources.length) return { cancelled: true };
				const processed = await processMediaAssets({ sources });
				const imported = [];
				for (const asset of processed) {
					if (editor.project.getActive().metadata.id !== projectId)
						throw new Error("Project changed during import.");
					const saved = await editor.media.addMediaAsset({ projectId, asset });
					if (saved)
						imported.push({
							mediaId: saved.id,
							name: saved.name,
							type: saved.type,
						});
				}
				if (!imported.length)
					throw new Error(
						"No media passed admission; inspect media diagnostics.",
					);
				return { imported, rejectedCount: sources.length - imported.length };
			},
			APPROVAL_ANNOTATIONS,
		),
		domainTool(
			"remove_media",
			"Remove a discovered asset from the current project through canonical media membership/history.",
			{ mediaId: str },
			["mediaId"],
			async (args) => {
				const editor = ctx.editor(),
					asset = resolveMediaAsset(
						editor.media.getAssets(),
						args.mediaId as string,
					);
				if (!asset) throw new Error("Media not found or ambiguous.");
				await editor.media.removeMediaAsset({
					projectId: editor.project.getActive().metadata.id,
					id: asset.id,
				});
			},
			APPROVAL_ANNOTATIONS,
		),
		domainTool(
			"relink_media",
			"Choose a local replacement for an offline project asset, preserving its canonical media ID. The file picker may require user interaction.",
			{ mediaId: str },
			["mediaId"],
			async (args) => {
				const editor = ctx.editor();
				const asset = resolveMediaAsset(
					[...editor.media.getAssets(), ...editor.media.getOfflineAssets()],
					args.mediaId as string,
				);
				if (!asset) throw new Error("Media not found or ambiguous.");
				const sources = await pickHostFiles("*");
				if (!sources.length) return { cancelled: true };
				if (sources[0].kind !== "file")
					throw new Error(
						"Relinking requires a file; use the project relink dialog for native locators.",
					);
				await editor.media.relinkProjectMedia(asset.id, sources[0].file);
			},
		),
		domainTool(
			"replace_clip_media",
			"Replace an ordinary video/image clip with an existing compatible project asset. Preserve the clip identity and trim contract.",
			{ elementId: str, mediaId: str },
			["elementId", "mediaId"],
			async (args) => {
				const { element, track } = requireElement(ctx, args.elementId),
					editor = ctx.editor();
				if (element.type !== "video" && element.type !== "image")
					throw new Error("Target must be video/image.");
				const asset = resolveMediaAsset(
					editor.media.getAssets(),
					args.mediaId as string,
				);
				if (!asset || asset.type !== element.type)
					throw new Error(
						"Replacement media is missing, ambiguous or incompatible.",
					);
				await editor.timeline.editElement({
					trackId: track.id,
					elementId: element.id,
					intent: {
						action: "replace-media",
						mediaId: asset.id,
						mediaType: asset.type,
						trimStart: element.trimStart,
						trimEnd: element.trimEnd,
						name: element.name,
					},
				});
			},
		),
		domainTool(
			"manage_media_folders",
			"List/create/rename/move/remove media folders, or assign a media asset to a folder. Removal moves children to the parent.",
			{
				action: enumArg("list", "create", "update", "remove", "assign"),
				folderId: str,
				parentId: str,
				name: str,
				mediaId: str,
			},
			["action"],
			async (args) => {
				const editor = ctx.editor(),
					organization = readMediaOrganization(
						editor.project.getActive().settings,
					);
				if (args.action === "list") return organization;
				const folderId = (args.folderId as string) ?? MEDIA_ROOT_FOLDER_ID;
				if (!organization.folders.some((folder) => folder.id === folderId))
					throw new Error("Folder not found.");
				if (
					args.parentId &&
					!organization.folders.some((folder) => folder.id === args.parentId)
				)
					throw new Error("Parent folder not found.");
				let next = organization;
				if (args.action === "create") {
					if (!args.name) throw new Error("name is required.");
					next = createMediaFolder(
						organization,
						args.name as string,
						(args.parentId as string) ?? folderId,
					);
				}
				if (args.action === "update") {
					let parent = args.parentId as string | undefined;
					while (parent && parent !== MEDIA_ROOT_FOLDER_ID) {
						if (parent === folderId)
							throw new Error("Folder move would create a cycle.");
						parent = organization.folders.find(
							(folder) => folder.id === parent,
						)?.parentId;
					}
					next = updateMediaFolder(organization, folderId, {
						...(args.name ? { name: args.name as string } : {}),
						...(args.parentId ? { parentId: args.parentId as string } : {}),
					});
				}
				if (args.action === "remove")
					next = removeMediaFolder(organization, folderId);
				if (args.action === "assign") {
					const asset = resolveMediaAsset(
						editor.media.getAssets(),
						args.mediaId as string,
					);
					if (!asset) throw new Error("Media not found.");
					next = {
						...organization,
						assetFolderIds: {
							...organization.assetFolderIds,
							[asset.id]: folderId,
						},
					};
				}
				await editor.project.updateSettingsExtension({
					key: MEDIA_ORGANIZATION_EXTENSION,
					value: next,
				});
				return next;
			},
		),
		domainTool(
			"search_stickers",
			"Search installed sticker providers without uploading project media. Returns stable sticker IDs for add_sticker.",
			{ query: { type: "string" } },
			["query"],
			(args) =>
				searchStickers({
					query: args.query as string,
					category: "all",
					limit: 30,
				}),
			READ_ANNOTATIONS,
		),
		domainTool(
			"add_sticker",
			"Insert a discovered sticker with provider intrinsic dimensions on a graphic track.",
			{ stickerId: str, startTime: secondsArg, duration: secondsArg },
			["stickerId"],
			async (args) => {
				const editor = ctx.editor(),
					stickerId = args.stickerId as string;
				const size = await resolveStickerIntrinsicSize({ stickerId });
				const element = buildStickerElement({
					stickerId,
					startTime:
						args.startTime === undefined
							? editor.playback.getCurrentTime()
							: ctx.convert.toTicks(args.startTime as number),
					intrinsicWidth: size.width,
					intrinsicHeight: size.height,
				});
				if (args.duration !== undefined)
					element.duration = ctx.convert.toTicks(args.duration as number);
				return {
					elementId: await editor.timeline.insertElement({
						element,
						placement: { mode: "auto", trackType: "graphic" },
					}),
				};
			},
		),
		domainTool(
			"list_gauges",
			"Discover gauge IDs, input slots, prop schemas and defaults; optionally list available telemetry channels on an asset.",
			{ mediaId: str },
			[],
			async (args) => ({
				gauges: Object.values(GAUGE_CATALOG).map(
					({ id, labelKey, inputs, props, defaultBindings }) => ({
						id,
						labelKey,
						inputs,
						props,
						defaultBindings,
					}),
				),
				...(args.mediaId
					? {
							channels: await loadGaugeChannelsForAsset({
								assetId: args.mediaId as string,
							}),
						}
					: {}),
			}),
			READ_ANNOTATIONS,
		),
		domainTool(
			"add_gauge",
			"Create a real gauge element using the shared catalog and an optional video telemetry anchor.",
			{ gaugeId: str, sourceElementId: str, startTime: secondsArg },
			["gaugeId"],
			async (args) => {
				const definition = GAUGE_CATALOG[args.gaugeId as string];
				if (!definition) throw new Error("Gauge not found; use list_gauges.");
				const source = args.sourceElementId
					? requireElement(ctx, args.sourceElementId).element
					: null;
				if (source && source.type !== "video")
					throw new Error("Gauge anchor must be a video.");
				const editor = ctx.editor(),
					element = buildGaugeElement({
						gaugeId: definition.id,
						name: definition.labelKey,
						startTime:
							args.startTime === undefined
								? editor.playback.getCurrentTime()
								: ctx.convert.toTicks(args.startTime as number),
						...(source?.type === "video"
							? { sourceElementId: source.id, mediaId: source.mediaId }
							: {}),
					});
				return {
					elementId: await editor.timeline.insertElement({
						element,
						placement: { mode: "auto", trackType: "graphic" },
					}),
				};
			},
		),
		domainTool(
			"set_gauge_binding",
			"Bind one gauge input slot to a telemetry channel or set its display unit system through typed timeline intents.",
			{
				elementId: str,
				slot: str,
				channel: str,
				unitSystem: enumArg("metric", "imperial"),
			},
			["elementId"],
			async (args) => {
				const { element, track } = requireElement(ctx, args.elementId);
				if (element.type !== "gauge")
					throw new Error("Target must be a gauge.");
				const target = { trackId: track.id, elementId: element.id };
				if (args.unitSystem)
					return ctx.editor().timeline.editElement({
						...target,
						intent: {
							action: "set-gauge-unit-system",
							unitSystem: args.unitSystem as "metric" | "imperial",
						},
					});
				if (
					!GAUGE_CATALOG[element.gaugeId]?.inputs.some(
						(slot) => slot.id === args.slot,
					) ||
					typeof args.channel !== "string"
				)
					throw new Error("Discover the gauge input slot and channel first.");
				await ctx.editor().timeline.editElement({
					...target,
					intent: {
						action: "set-gauge-binding",
						slot: args.slot as string,
						value: args.channel,
					},
				});
			},
		),
		domainTool(
			"manage_custom_luts",
			"List/import/remove custom LUTs through the shared LUT asset store. Import opens a local PNG/.cube file chooser.",
			{ action: enumArg("list", "import", "remove"), lutId: str },
			["action"],
			async (args) => {
				const editor = ctx.editor(),
					project = editor.project.getActive(),
					store = useCustomLutsStore.getState();
				if (args.action === "import") {
					const sources = await pickHostFiles(".cube,.png");
					if (!sources.length) return { cancelled: true };
					if (sources[0].kind !== "file")
						throw new Error("LUT import requires a local file.");
					await store.addCustomLut(sources[0].file, project.metadata.id);
				}
				if (args.action === "remove") {
					if (typeof args.lutId !== "string")
						throw new Error("lutId is required.");
					await store.removeCustomLut(args.lutId, project.metadata.id, project);
				}
				await store.loadCustomLuts(project.metadata.id);
				return useCustomLutsStore
					.getState()
					.customLuts.map(({ id, name, format }) => ({ id, name, format }));
			},
			APPROVAL_ANNOTATIONS,
		),
		domainTool(
			"manage_network_source",
			"Manage desktop network sources without returning credentials. Configure credentials in the network-source UI; saved passwords remain host-owned. Actions are explicitly approved.",
			{
				action: enumArg("list", "browse", "test", "save", "remove", "import"),
				sourceId: str,
				remotePath: { type: "string" },
				config: obj,
			},
			["action"],
			async (args) => {
				if (!isNetworkSourceSupported())
					throw new Error("Network sources require the desktop host.");
				if (args.action === "list") return listNetworkSourceConfigs();
				if (args.action === "save" || args.action === "test") {
					const config = args.config as SaveNetworkSourceInput;
					if (
						!config ||
						typeof config.name !== "string" ||
						typeof config.host !== "string" ||
						!["ftp", "http", "webdav"].includes(config.protocol) ||
						typeof config.useTls !== "boolean" ||
						typeof config.basePath !== "string" ||
						typeof config.username !== "string" ||
						Object.hasOwn(config, "password")
					)
						throw new Error(
							"Valid config without password required; use the host UI to set credentials.",
						);
					return args.action === "save"
						? saveNetworkSourceConfig(config)
						: testNetworkSourceConnection(config);
				}
				if (typeof args.sourceId !== "string")
					throw new Error("sourceId is required.");
				if (args.action === "remove")
					return removeNetworkSourceConfig(args.sourceId);
				if (args.action === "browse")
					return listNetworkSourceDirectory({
						sourceId: args.sourceId,
						remotePath: args.remotePath as string | undefined,
					});
				if (typeof args.remotePath !== "string")
					throw new Error("remotePath is required.");
				const editor = ctx.editor(),
					projectId = editor.project.getActive().metadata.id;
				const path = await downloadNetworkSourceFile({
					sourceId: args.sourceId,
					remotePath: args.remotePath,
				});
				const assets = await processMediaAssets({
					sources: [{ kind: "native-path", path }],
				});
				const imported = [];
				for (const asset of assets) {
					const saved = await editor.media.addMediaAsset({ projectId, asset });
					if (saved) imported.push({ mediaId: saved.id, name: saved.name });
				}
				if (!imported.length)
					throw new Error("Downloaded source failed media admission.");
				return imported;
			},
			APPROVAL_ANNOTATIONS,
		),
	];
}
