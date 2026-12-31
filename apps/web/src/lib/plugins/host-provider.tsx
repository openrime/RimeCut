"use client";

import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { PluginHostContext, type PluginHost } from "@rimecut/api";
import { featureRegistry } from "./registry";
import { createOnlineCalibrationService } from "@/lib/panorama/online-calibration-service";
import { useEditor } from "@/hooks/use-editor";
import { generateUUID } from "@/utils/id";
import { NumberField } from "@/components/ui/number-field";
import { Slider } from "@/components/ui/slider";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	Section,
	SectionContent,
	SectionField,
	SectionFields,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import { KeyframeToggle } from "@/components/editor/panels/properties/components/keyframe-toggle";
import { AngleWheel } from "@/components/ui/angle-wheel";
import {
	getElementLocalTime,
	getKeyframeAtTime,
	hasKeyframesForPath,
} from "@/lib/animation";
import type { ElementAnimations } from "@/lib/animation/types";
import { resolveElement } from "@/lib/ai/context/id-resolver";
import {
	bakeTrackingFromHostContext,
	clearTrackingFromHostContext,
} from "@/lib/tracking/bake-tracking";
import { resolvePanoramaSourceModel } from "@/lib/tracking/panorama-source-model";
import type { PanoramaTrackingSourceModel } from "@/lib/tracking/panorama-tracking-projection";
import type { MediaAsset } from "@/lib/media/types";
import type { VideoElement } from "@/lib/timeline";
import {
	resolvePanoramicMetadata,
	getPanoramaOutputDirection,
	readPanoramaFromParams,
} from "@rimecut/plugin-panorama/runtime";
import {
	resolveMovementParam,
	resolveMovementDiscreteParam,
} from "@/lib/movement";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { useLocale } from "@/lib/i18n";
import { useT } from "@/lib/i18n";

const UI_COMPONENTS = {
	Section,
	SectionHeader,
	SectionTitle,
	SectionContent,
	SectionFields,
	SectionField,
	NumberField,
	Slider,
	Switch,
	Select,
	SelectTrigger,
	SelectValue,
	SelectContent,
	SelectItem,
	KeyframeToggle,
	AngleWheel,
} as PluginHost["ui"];

function resolveTrackingContext(
	elementId: string,
	mediaAssets: readonly MediaAsset[] = [],
): {
	markerIds: string[];
	animations: ElementAnimations | undefined;
	panoramaSourceModel?: PanoramaTrackingSourceModel;
	panoramaElement?: Pick<VideoElement, "params" | "animations" | "movements">;
} {
	const resolved = resolveElement(elementId);
	const element = resolved?.element;
	const params = (element?.params ?? {}) as Record<string, unknown>;
	const parseList = <T,>(key: string): T[] => {
		const v = params[key];
		if (typeof v !== "string") return [];
		try {
			return JSON.parse(v) as T[];
		} catch {
			return [];
		}
	};
	const markerIds = [
		...parseList<{ id: string }>("tracking.markersList").map(
			(marker) => marker.id,
		),
		...parseList<{ id: string }>("tracking.regionsList").map(
			(region) => region.id,
		),
	];
	const animations = (element as { animations?: ElementAnimations } | undefined)
		?.animations;
	const mediaId =
		element && "mediaId" in element && typeof element.mediaId === "string"
			? element.mediaId
			: undefined;
	const mediaAsset = mediaAssets.find((asset) => asset.id === mediaId) ?? null;
	const panoramaSourceModel =
		mediaAsset && resolvePanoramicMetadata(mediaAsset)
			? resolvePanoramaSourceModel(mediaAsset)
			: undefined;
	return {
		markerIds,
		animations,
		panoramaSourceModel,
		panoramaElement: element?.type === "video" ? element : undefined,
	};
}

export function PluginHostProvider({ children }: { children: ReactNode }) {
	const editor = useEditor();
	const locale = useLocale();
	// Plugins pass fully-qualified keys (`plugin.<id>.*`); the calling
	// namespace is irrelevant here so use `common` — `useT`'s absolute-key
	// detection passes plugin keys through unchanged.
	const t = useT("common");
	// Pose preparation is keyed per element so a map tab cannot re-integrate
	// the same gyro stream every animation frame.
	const orientationPreparations = useRef(
		new Map<string, { service: unknown; key: string }>(),
	);
	const onlineCalibration = useMemo(
		() => createOnlineCalibrationService(editor),
		[editor],
	);

	const host: PluginHost = useMemo(
		() => ({
			capabilities: featureRegistry.getCapabilityLookup(),
			editor: {
				onlineCalibration,
				subscribeCameraView: (listener) => {
					const unsubscribeState = editor.renderer.subscribe(listener);
					const unsubscribeFrames =
						editor.renderer.subscribePresentedSourceFrames(listener);
					return () => {
						unsubscribeState();
						unsubscribeFrames();
					};
				},
				getCameraViewDirection: (
					context,
					timelineTicks,
					referenceSourceTimeUs,
				) => {
					const tracks =
						editor.timeline.getPreviewTracks() ??
						editor.scenes.getActiveSceneOrNull()?.tracks;
					const element = tracks
						? [tracks.main, ...tracks.overlay]
								.map((track) =>
									track.elements.find((item) => item.id === context.element.id),
								)
								.find((item) => item !== undefined)
						: undefined;
					if (!element || element.type !== "video") return null;
					const asset = editor.media
						.getAssets()
						.find((item) => item.id === element.mediaId);
					if (!asset || !resolvePanoramicMetadata(asset)) return null;
					const desc = readPanoramaFromParams({
						params: element.params,
						isPanoramic: true,
						allowOutOfDomainSphere: true,
					});
					if (!desc) return null;
					const presented = editor.renderer.getPresentedSourceFrame(element.id);
					const localTime =
						presented?.elementLocalTime ??
						getElementLocalTime({
							timelineTime: timelineTicks,
							elementStartTime: element.startTime,
							elementDuration: element.duration,
						});
					const override = editor.timeline.getPanoramaPreviewOverride({
						elementId: element.id,
					});
					const params = { ...element.params };
					for (const axis of [
						"pan",
						"tilt",
						"roll",
						"fov",
						"distortion",
						"avmDistance",
					] as const) {
						params[`panorama.${axis}`] =
							(axis !== "avmDistance" ? override?.[axis] : undefined) ??
							resolveMovementParam({
								movements: element.movements,
								animations: element.animations,
								propertyPath: `panorama.${axis}`,
								localTime,
								fallbackValue: desc[axis],
							});
					}
					params["panorama.mode"] = resolveMovementDiscreteParam({
						movements: element.movements,
						propertyPath: "panorama.mode",
						localTime,
						fallbackValue: desc.mode,
					});
					const stabilizer = featureRegistry.getStabilizerService();
					const gyroKey = JSON.stringify(
						Object.entries(params).filter(([key]) => key.startsWith("gyro.")),
					);
					const previous = orientationPreparations.current.get(element.id);
					if (
						!previous ||
						previous.service !== stabilizer ||
						previous.key !== gyroKey
					) {
						orientationPreparations.current.set(element.id, {
							service: stabilizer,
							key: gyroKey,
						});
						void stabilizer
							.prepare(asset.id, asset, params)
							.then(() =>
								window.dispatchEvent(
									new Event("rimecut-stabilization-updated"),
								),
							)
							.catch((error) =>
								console.warn("Map view pose preparation failed", error),
							);
					}
					return getPanoramaOutputDirection({
						aspect:
							editor.project.getActive().settings.canvasSize.width /
							editor.project.getActive().settings.canvasSize.height,
						params,
						mediaAsset: asset,
						sourceTimeUs:
							presented?.sourcePtsUs ??
							Math.round(
								(context.sourceTimeAtTimeline(timelineTicks) /
									TICKS_PER_SECOND) *
									1_000_000,
							),
						stabilizer,
						referenceSourceTimeUs,
					});
				},
				project: {
					getOutputAspect: () => {
						const { width, height } =
							editor.project.getActive().settings.canvasSize;
						return width / height;
					},
					subscribe: (listener) => editor.project.subscribe(listener),
					getProviderSelection: (capability) =>
						editor.project.getActive().providers?.[capability]?.providerId,
				},
				timeline: {
					captureSelectedElementEdit: (ref) =>
						editor.timeline.captureSelectedElementEdit(ref),
					zoomPanoramaCamera: (args) =>
						editor.timeline.zoomPanoramaCamera(args),
					resetPanoramaZoomCurve: (args) =>
						editor.timeline.resetPanoramaZoomCurve(args),
					holdPanoramaInspection: ({ elementId, mode }) => {
						const { playback, timeline } = editor;
						if (playback.getIsPlaying()) return () => {};
						const end = timeline.holdPanoramaInspection(elementId, mode);
						const release = () => {
							offSeek();
							offPlayback();
							end();
						};
						const offSeek = playback.onSeek(release);
						const offPlayback = playback.subscribe(() => {
							if (playback.getIsPlaying()) release();
						});
						return release;
					},
					subscribe: (listener) => editor.timeline.subscribe(listener),
					getPanoramaPreviewOverride: (args) =>
						editor.timeline.getPanoramaPreviewOverride(args),
					clearPanoramaPreviewOverride: (
						args: Parameters<
							PluginHost["editor"]["timeline"]["clearPanoramaPreviewOverride"]
						>[0],
					) => editor.timeline.clearPanoramaPreviewOverride(args),
					updateElements: (args) =>
						editor.timeline.updateElements(
							args as Parameters<typeof editor.timeline.updateElements>[0],
						),
					setTimelinePropertyValues: ({ values }) =>
						editor.timeline.editAnimationIntents({
							edits: values.map((value) => ({
								kind: "animation",
								action: "property-value",
								...value,
								keyframeId: value.keyframeId ?? generateUUID(),
							})),
						}),
					previewElements: (args) =>
						editor.timeline.previewElements(
							args as Parameters<typeof editor.timeline.previewElements>[0],
						),
					previewAnimationIntents: (args) =>
						editor.timeline.previewAnimationIntents(
							args as Parameters<
								typeof editor.timeline.previewAnimationIntents
							>[0],
						),
					commitPreview: () => editor.timeline.commitPreview(),
					discardPreviewForElement: (args) =>
						editor.timeline.discardPreviewForElement(args),
					upsertKeyframes: (args) =>
						editor.timeline.upsertKeyframes(
							args as Parameters<typeof editor.timeline.upsertKeyframes>[0],
						),
					removeKeyframes: (args) =>
						editor.timeline.removeKeyframes(
							args as Parameters<typeof editor.timeline.removeKeyframes>[0],
						),
				},
				playback: {
					getCurrentTime: () =>
						editor.playback.getCurrentTime() as unknown as number,
					getIsPlaying: () => editor.playback.getIsPlaying(),
					onUpdate: (listener) =>
						editor.playback.onUpdate((t) => listener(t as unknown as number)),
					onSeek: (listener) =>
						editor.playback.onSeek((t) => listener(t as unknown as number)),
					subscribe: (listener) => editor.playback.subscribe(listener),
					pauseIfPlaying: () => {
						if (!editor.playback.getIsPlaying()) return false;
						editor.playback.pause();
						return true;
					},
					resume: () => editor.playback.play(),
				},
				animation: {
					getElementLocalTime: (args) =>
						getElementLocalTime({
							timelineTime: args.timelineTime,
							elementStartTime: args.elementStartTime,
							elementDuration: args.elementDuration,
						}),
					resolveValueAtTime: (args) =>
						resolveMovementParam({
							movements: args.movements,
							animations: args.animations as ElementAnimations | undefined,
							propertyPath: args.propertyPath,
							localTime: args.localTime,
							fallbackValue: args.fallbackValue,
						}),
					resolveDiscreteValueAtTime: (args) =>
						resolveMovementDiscreteParam(args),
					hasKeyframesForPath: (args) =>
						hasKeyframesForPath({
							animations: args.animations as ElementAnimations | undefined,
							propertyPath: args.propertyPath,
						}),
					getKeyframeAtTime: (args) =>
						getKeyframeAtTime({
							animations: args.animations as ElementAnimations | undefined,
							propertyPath: args.propertyPath,
							time: args.time,
						}),
				},
				tracking: {
					bakeToKeyframes: (args) => {
						const { markerIds, panoramaSourceModel, panoramaElement } =
							resolveTrackingContext(args.elementId, editor.media.getAssets());
						return bakeTrackingFromHostContext({
							editor: {
								timeline: {
									upsertKeyframes: (a) =>
										editor.timeline.upsertKeyframes(
											a as Parameters<
												typeof editor.timeline.upsertKeyframes
											>[0],
										),
								},
							},
							trackId: args.trackId,
							elementId: args.elementId,
							applyMode: args.applyMode,
							markerIds,
							panoramaSourceModel,
							panoramaElement,
						});
					},
					clearTrackingData: (args) => {
						const { markerIds, animations } = resolveTrackingContext(
							args.elementId,
						);
						return clearTrackingFromHostContext({
							editor: {
								timeline: {
									removeKeyframes: (a) =>
										editor.timeline.removeKeyframes(
											a as Parameters<
												typeof editor.timeline.removeKeyframes
											>[0],
										),
								},
							},
							trackId: args.trackId,
							elementId: args.elementId,
							animations,
							markerIds,
						});
					},
				},
			},
			ui: UI_COMPONENTS,
			t,
			locale,
		}),
		[editor, onlineCalibration, t, locale],
	);

	useEffect(() => {
		featureRegistry.setHost(host);
	}, [host]);

	return (
		<PluginHostContext.Provider value={host}>
			{children}
		</PluginHostContext.Provider>
	);
}
