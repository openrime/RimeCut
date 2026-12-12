import { useEffect } from "react";
import { useEditor } from "@/hooks/use-editor";
import {
	processMediaAssets,
	type ProcessedMediaAsset,
} from "@/lib/media/processing";
import { showMediaUploadToast } from "@/lib/media/upload-toast";
import { discardMediaAssetBackgroundTask } from "@/lib/media/background-processing";
import { buildElementFromMedia } from "@/lib/timeline/element-utils";
import { buildInsertIntent } from "@/core/managers/insert-intent";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/lib/timeline/creation";
import { mediaTimeFromSeconds } from "@/lib/wasm";
import { isTypableDOMElement } from "@/utils/browser";
import type { EditorSelectionSnapshot } from "@/lib/selection/editor-selection";
import type { MediaType } from "@/lib/media/types";
import type {
	ProjectTransactionOperation,
	TimelineBatchOperation,
} from "@rimecut/api/headless";

const MEDIA_MIME_PREFIXES: MediaType[] = ["image", "video", "audio"];

function isMediaMimeType({ type }: { type: string }): boolean {
	return MEDIA_MIME_PREFIXES.some((prefix) => type.startsWith(`${prefix}/`));
}

function extractMediaFilesFromClipboard({
	clipboardData,
}: {
	clipboardData: DataTransfer | null;
}): File[] {
	if (!clipboardData?.items) return [];

	const files: File[] = [];
	for (const item of clipboardData.items) {
		if (item.kind !== "file") continue;
		if (!isMediaMimeType({ type: item.type })) continue;

		const file = item.getAsFile();
		if (file) files.push(file);
	}
	return files;
}

function resolveInsertedSelection({
	result,
	sceneId,
	elementId,
	previousSelection,
}: {
	result: {
		document: {
			scenes: readonly { sceneId: string; payload: unknown }[];
		};
	};
	sceneId: string;
	elementId: string;
	previousSelection: EditorSelectionSnapshot;
}): EditorSelectionSnapshot {
	const payload = result.document.scenes.find(
		(entry) => entry.sceneId === sceneId,
	)?.payload;
	const wrapper =
		payload && typeof payload === "object" && "scenePayload" in payload
			? payload.scenePayload
			: payload;
	const tracks =
		wrapper && typeof wrapper === "object" && "tracks" in wrapper
			? (wrapper.tracks as {
					main?: {
						id: string;
						elements: readonly { id: string; mediaId?: string }[];
					};
					overlay?: readonly {
						id: string;
						elements: readonly { id: string; mediaId?: string }[];
					}[];
					audio?: readonly {
						id: string;
						elements: readonly { id: string; mediaId?: string }[];
					}[];
				})
			: undefined;
	const candidates = tracks
		? [tracks.main, ...(tracks.overlay ?? []), ...(tracks.audio ?? [])].filter(
				(track): track is NonNullable<typeof track> => Boolean(track),
			)
		: [];
	const match = candidates
		.flatMap((track) =>
			track.elements
				.filter((element) => element.id === elementId)
				.map((element) => ({ trackId: track.id, elementId: element.id })),
		)
		.at(-1);
	if (!match)
		throw new Error("Applied media element is missing from its scene");
	return {
		...previousSelection,
		selectedElements: [match],
		selectedKeyframes: [],
		keyframeSelectionAnchor: null,
		selectedMaskPoints: null,
		selectedTransition: null,
	};
}

export function usePasteMedia() {
	const editor = useEditor();

	useEffect(() => {
		const handlePaste = async (event: ClipboardEvent) => {
			const activeElement = document.activeElement as HTMLElement;

			if (activeElement && isTypableDOMElement({ element: activeElement })) {
				return;
			}

			const files = extractMediaFilesFromClipboard({
				clipboardData: event.clipboardData,
			});
			if (files.length === 0) {
				event.preventDefault();
				editor.clipboard.paste();
				return;
			}

			event.preventDefault();

			const activeProject = editor.project.getActiveOrNull?.();
			const activeScene = editor.scenes.getActiveSceneOrNull();
			const session = editor.getHeadlessSession();
			if (!activeProject || !activeScene || !session) return;
			const projectId = activeProject.metadata.id;
			const sceneId = activeScene.id;
			const initialPlayhead = editor.playback.getCurrentTime();
			const previousSelection = editor.selection.getSnapshot();
			const initialRevision = session.describe().revision.counter;
			const initialAssets = [...editor.media.getAssets()];
			const isScopeCurrent = (): boolean => {
				try {
					return (
						editor.getHeadlessSession() === session &&
						editor.project.getActiveOrNull?.()?.metadata.id === projectId &&
						editor.scenes.getActiveSceneOrNull()?.id === sceneId
					);
				} catch {
					return false;
				}
			};
			const isCurrent = (): boolean =>
				isScopeCurrent() &&
				session.describe().revision.counter === initialRevision;

			try {
				await showMediaUploadToast({
					filesCount: files.length,
					promise: async () => {
						let processedAssets: ProcessedMediaAsset[] = [];
						let committed = false;
						try {
							processedAssets = await processMediaAssets({
								sources: files.map((file) => ({ kind: "file", file })),
							});
							if (processedAssets.length === 0) {
								return { uploadedCount: 0, assetNames: [] };
							}
							if (!isCurrent()) throw new Error("Media paste became stale");

							const intents = processedAssets.map((asset) => {
								const duration =
									asset.duration != null
										? mediaTimeFromSeconds({ seconds: asset.duration })
										: DEFAULT_NEW_ELEMENT_DURATION;
								const trackType = asset.type === "audio" ? "audio" : "video";
								const element = buildElementFromMedia({
									mediaId: asset.id,
									mediaType: asset.type,
									name: asset.name,
									duration,
									startTime: initialPlayhead,
								});
								return buildInsertIntent(
									{
										element,
										placement: { mode: "auto", trackType },
									},
									[...initialAssets, ...processedAssets],
									sceneId,
									initialRevision,
								);
							});
							const timelineOperations = intents.map(
								(intent): TimelineBatchOperation => ({
									kind: "timeline.insert",
									payload: { ...intent.payload },
								}),
							);
							const last = intents[intents.length - 1];
							if (!last)
								throw new Error("Media paste produced no insert intent");
							const operations: readonly ProjectTransactionOperation[] = [
								{
									op: "scene.edit-timeline",
									sceneId,
									operations: timelineOperations,
								},
							];
							const imported = await editor.media.importMediaWithOperations({
								projectId,
								assets: processedAssets,
								operations,
								isCurrent,
								selection: {
									previousSelection,
									selectionOverride: (result) =>
										resolveInsertedSelection({
											result,
											sceneId,
											elementId: last.payload.element.id,
											previousSelection,
										}),
									previousSceneId: sceneId,
									sceneId,
								},
							});
							committed = true;
							if (isScopeCurrent()) {
								let visibleSelection = previousSelection;
								try {
									visibleSelection = resolveInsertedSelection({
										result: imported.result,
										sceneId,
										elementId: last.payload.element.id,
										previousSelection,
									});
								} catch (error) {
									console.error("Failed to resolve pasted selection", error);
								}
								editor.selection.restoreSnapshot({
									snapshot: visibleSelection,
								});
								for (const [
									index,
									importedAsset,
								] of imported.assets.entries()) {
									editor.media.startMediaAssetBackgroundTask({
										projectId,
										sourceAsset: processedAssets[index] ?? importedAsset,
										targetAssetId: importedAsset.id,
									});
								}
							} else {
								for (const asset of processedAssets)
									discardMediaAssetBackgroundTask({ asset });
							}
							return {
								uploadedCount: imported.assets.length,
								assetNames: imported.assets.map((asset) => asset.name),
							};
						} catch (error) {
							if (!committed) {
								for (const asset of processedAssets) {
									discardMediaAssetBackgroundTask({ asset });
								}
							}
							throw error;
						}
					},
				});
			} catch (error) {
				console.error("Failed to paste media:", error);
			}
		};

		window.addEventListener("paste", handlePaste);
		return () => window.removeEventListener("paste", handlePaste);
	}, [editor]);
}
