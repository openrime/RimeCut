"use client";

import { useEffect, useRef } from "react";
import { generateUUID } from "@/utils/id";
import { useEditor } from "@/hooks/use-editor";
import type { HeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import {
	buildGraphicParamPath,
	getKeyframeAtTime,
	hasKeyframesForPath,
	upsertPathKeyframe,
} from "@/lib/animation";
import {
	coerceParamValue,
	getParamChannelLayout,
	getParamDefaultInterpolation,
} from "@/lib/params";
import type { ElementAnimations } from "@/lib/animation/types";
import type { ParamDefinition, ParamValue } from "@/lib/params";
import type { TimelineElement } from "@/lib/timeline";
import type { MediaTime } from "@/lib/wasm";
import { registerCanceller } from "@/lib/cancel-interaction";

export interface KeyframedParamPropertyResult {
	hasAnimatedKeyframes: boolean;
	isKeyframedAtTime: boolean;
	keyframeIdAtTime: string | null;
	onPreview: (value: number | string | boolean) => void;
	onCommit: () => void;
	toggleKeyframe: () => void;
}

export function useKeyframedParamProperty({
	param,
	trackId,
	elementId,
	animations,
	propertyPath: propertyPathOverride,
	localTime,
	isPlayheadWithinElementRange,
	resolvedValue,
	buildBaseUpdates,
}: {
	param: ParamDefinition;
	trackId: string;
	elementId: string;
	animations: ElementAnimations | undefined;
	propertyPath?: string;
	localTime: MediaTime;
	isPlayheadWithinElementRange: boolean;
	resolvedValue: number | string | boolean;
	buildBaseUpdates: ({
		value,
	}: {
		value: number | string | boolean;
	}) => Partial<TimelineElement>;
}): KeyframedParamPropertyResult {
	const editor = useEditor();
	const propertyPath =
		propertyPathOverride ?? buildGraphicParamPath({ paramKey: param.key });
	const hasAnimatedKeyframes = hasKeyframesForPath({
		animations,
		propertyPath,
	});
	const keyframeAtTime = isPlayheadWithinElementRange
		? getKeyframeAtTime({
				animations,
				propertyPath,
				time: localTime,
			})
		: null;
	const keyframeIdAtTime = keyframeAtTime?.id ?? null;
	const isKeyframedAtTime = keyframeAtTime !== null;
	const shouldUseAnimatedChannel =
		hasAnimatedKeyframes && isPlayheadWithinElementRange;

	const channelLayout = getParamChannelLayout({ param });
	const defaultInterpolation = getParamDefaultInterpolation({ param });
	const sceneId = editor.scenes.getActiveSceneOrNull()?.id;
	const gestureOrigin = `${sceneId ?? ""}\u0000${trackId}\u0000${elementId}\u0000${propertyPath}`;
	const semanticGesture = useRef<{
		origin: string;
		adapter: HeadlessProjectAdapter | null;
		sceneId: string | undefined;
		capturedTime: MediaTime;
		localTime: MediaTime;
		keyframeId: string;
		gestureToken: string;
	} | null>(null);
	useEffect(() => {
		const cancel = () => {
			if (semanticGesture.current?.origin !== gestureOrigin) return;
			if (
				semanticGesture.current.adapter ===
					editor.scenes.getHeadlessAdapter() &&
				semanticGesture.current.sceneId ===
					editor.scenes.getActiveSceneOrNull()?.id
			)
				editor.timeline.discardPreview();
			semanticGesture.current = null;
		};
		const unregister = registerCanceller({ fn: cancel });
		return () => {
			unregister();
			cancel();
		};
	}, [editor, gestureOrigin]);

	const previewValue: KeyframedParamPropertyResult["onPreview"] = (value) => {
		semanticGesture.current ??= {
			origin: gestureOrigin,
			adapter: editor.scenes.getHeadlessAdapter(),
			sceneId: editor.scenes.getActiveSceneOrNull()?.id,
			capturedTime: editor.playback.getCurrentTime(),
			localTime,
			keyframeId: keyframeIdAtTime ?? generateUUID(),
			gestureToken: generateUUID(),
		};
		const gesture = semanticGesture.current;
		// Non-keyframable params (keyframable: false — e.g. text
		// background.enabled, blendMode) have no animation descriptor; queueing
		// a property-value intent for them makes commitPreview reject the
		// whole batch with "No registered animation descriptor for
		// text:background.enabled" — the param change itself is lost too.
		// Only params that can animate carry the intent; plain base updates
		// carry the value alone.
		const canAnimate = param.keyframable !== false;
		const intent = canAnimate
			? {
					kind: "animation" as const,
					action: "property-value" as const,
					trackId,
					elementId,
					propertyPath,
					capturedTime: gesture.capturedTime,
					value,
					keyframeId: gesture.keyframeId,
					gestureToken: gesture.gestureToken,
				}
			: null;
		if (shouldUseAnimatedChannel && intent !== null) {
			editor.timeline.previewAnimationIntents({
				updates: [
					{
						trackId,
						elementId,
						updates: {
							animations: upsertPathKeyframe({
								animations,
								propertyPath,
								time: gesture.localTime,
								value,
								interpolation: defaultInterpolation,
								channelLayout,
								coerceValue: ({ value: nextValue }: { value: ParamValue }) =>
									coerceParamValue({ param, value: nextValue }),
							}),
						},
					},
				],
				intents: [intent],
			});
			return;
		}
		if (intent !== null) {
			editor.timeline.previewAnimationIntents({
				updates: [{ trackId, elementId, updates: buildBaseUpdates({ value }) }],
				intents: [intent],
			});
			return;
		}
		// Non-animatable params are plain element edits, not animation
		// previews: previewAnimationIntents requires a paired semantic intent
		// for every update, so route through previewElements + commitPreview.
		// buildBaseUpdates returns a whole element (writeElementParamValue
		// spreads it); the preview overlay only accepts supported fields, so
		// project down to the changed params.
		const base = buildBaseUpdates({ value });
		editor.timeline.previewElements({
			updates: [{ trackId, elementId, updates: { params: base.params } }],
		});
	};

	const toggleKeyframe = () => {
		if (!isPlayheadWithinElementRange) return;
		semanticGesture.current = null;
		if (keyframeIdAtTime) {
			void editor.timeline
				.removeKeyframes({
					keyframes: [
						{ trackId, elementId, propertyPath, keyframeId: keyframeIdAtTime },
					],
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
			return;
		}
		void editor.timeline
			.upsertKeyframes({
				keyframes: [
					{
						trackId,
						elementId,
						propertyPath,
						time: localTime,
						value: resolvedValue,
					},
				],
			})
			.catch((error) => console.error("Timeline mutation failed:", error));
	};

	return {
		hasAnimatedKeyframes,
		isKeyframedAtTime,
		keyframeIdAtTime,
		onPreview: previewValue,
		onCommit: () => {
			semanticGesture.current = null;
			void editor.timeline
				.commitPreview()
				.catch((error) => console.error("Timeline mutation failed:", error));
		},
		toggleKeyframe,
	};
}
