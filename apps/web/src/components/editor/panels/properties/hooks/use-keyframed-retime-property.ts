import type { SelectedKeyframeRef } from "@/lib/animation/types";
import { useCallback, useEffect, useRef } from "react";
import { useEditor } from "@/hooks/use-editor";
import type { HeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { getKeyframeAtTime } from "@/lib/animation";
import {
	getRetimeRateAt,
	getRetimeSourceTime,
	upsertRetimeKeyframe,
	RETIME_SPEED_PATH,
} from "@/lib/animation/retime-channel";
import { getClipTimeAtSourceTime, buildConstantRetime } from "@/lib/retime";
import type { VideoElement, AudioElement } from "@/lib/timeline";
import { roundMediaTime, type MediaTime } from "@/lib/wasm";
import { generateUUID } from "@/utils/id";
import { registerCanceller } from "@/lib/cancel-interaction";
import { useElementPlayhead } from "./use-element-playhead";

export function useKeyframedRetimeProperty({
	element,
	trackId,
}: {
	element: VideoElement | AudioElement;
	trackId: string;
}) {
	const editor = useEditor();
	const { localTime, isPlayheadWithinElementRange } =
		useElementPlayhead(element);
	const rate = getRetimeRateAt({ element, time: localTime });
	const keyframe = isPlayheadWithinElementRange
		? getKeyframeAtTime({
				element,
				propertyPath: RETIME_SPEED_PATH,
				time: localTime,
			})
		: null;
	const gestureOrigin = `${editor.scenes.getActiveSceneOrNull()?.id ?? ""}\u0000${trackId}\u0000${element.id}`;
	const gesture = useRef<{
		origin: string;
		adapter: HeadlessProjectAdapter | null;
		sceneId: string | undefined;
		element: VideoElement | AudioElement;
		sourceTime: MediaTime;
		localTime: MediaTime;
		keyframeId: string;
		playhead: MediaTime;
		selection: SelectedKeyframeRef[];
		gestureToken: string;
	} | null>(null);
	const hasPreview = useRef(false);
	const cancel = useCallback(() => {
		if (
			hasPreview.current &&
			gesture.current?.adapter === editor.scenes.getHeadlessAdapter() &&
			gesture.current.sceneId === editor.scenes.getActiveSceneOrNull()?.id
		) {
			editor.timeline.discardPreview();
			if (gesture.current) {
				editor.playback.seek({ time: gesture.current.playhead });
				editor.selection.setSelectedKeyframes({
					keyframes: gesture.current.selection,
				});
			}
		}
		gesture.current = null;
		hasPreview.current = false;
	}, [editor]);
	useEffect(() => {
		const boundOrigin = gestureOrigin;
		const unregister = registerCanceller({ fn: cancel });
		return () => {
			unregister();
			if (gesture.current?.origin === boundOrigin) cancel();
		};
	}, [cancel, gestureOrigin]);

	const onPreview = (value: number) => {
		if (
			element.retime?.mode === "curve" &&
			!isPlayheadWithinElementRange &&
			!gesture.current
		)
			return;
		gesture.current ??= {
			origin: gestureOrigin,
			adapter: editor.scenes.getHeadlessAdapter(),
			sceneId: editor.scenes.getActiveSceneOrNull()?.id,
			element,
			sourceTime:
				(element.retime?.mode === "curve"
					? element.retime.points.find((point) => point.id === keyframe?.id)
							?.sourceTime
					: undefined) ?? getRetimeSourceTime({ element, time: localTime }),
			localTime,
			keyframeId: keyframe?.id ?? generateUUID(),
			playhead: editor.playback.getCurrentTime(),
			selection: editor.selection.getSelectedKeyframes(),
			gestureToken: generateUUID(),
		};
		const frozen = gesture.current;
		const isCurve = frozen.element.retime?.mode === "curve";
		const retime = isCurve
			? upsertRetimeKeyframe({
					element: frozen.element,
					time: frozen.localTime,
					sourceTime: frozen.sourceTime,
					value,
					keyframeId: frozen.keyframeId,
				})
			: buildConstantRetime({
					rate: value,
					maintainPitch: frozen.element.retime?.maintainPitch ?? false,
				});
		const intent = isCurve
			? {
					kind: "retime" as const,
					action: "upsert-point" as const,
					trackId,
					elementId: element.id,
					time: frozen.localTime,
					sourceTime: frozen.sourceTime,
					value,
					keyframeId: frozen.keyframeId,
					gestureToken: frozen.gestureToken,
				}
			: {
					kind: "retime" as const,
					action: "set-constant" as const,
					trackId,
					elementId: element.id,
					rate: value,
					maintainPitch: frozen.element.retime?.maintainPitch ?? false,
					gestureToken: frozen.gestureToken,
				};
		try {
			editor.timeline.previewAnimationIntents({
				updates: [{ trackId, elementId: element.id, updates: { retime } }],
				intents: [intent],
			});
			hasPreview.current = true;
			if (isCurve) {
				editor.selection.setSelectedKeyframes({
					keyframes: [
						{
							trackId,
							elementId: element.id,
							propertyPath: RETIME_SPEED_PATH,
							keyframeId: frozen.keyframeId,
						},
					],
				});
				editor.playback.seek({
					time: roundMediaTime({
						time:
							element.startTime +
							getClipTimeAtSourceTime({
								sourceTime: frozen.sourceTime - frozen.element.trimStart,
								sourceStart: frozen.element.trimStart,
								retime,
							}),
					}),
				});
			}
		} catch (error) {
			cancel();
			throw error;
		}
	};
	const onCommit = () => {
		if (!hasPreview.current) return;
		const committedGesture = gesture.current;
		const adapter = editor.scenes.getHeadlessAdapter();
		const sceneId = editor.scenes.getActiveSceneOrNull()?.id;
		const completionPlayhead = editor.playback.getCurrentTime();
		const completionSelection = JSON.stringify(
			editor.selection.getSelectedKeyframes(),
		);
		const stillOwnsInteraction = () =>
			!gesture.current &&
			editor.scenes.getHeadlessAdapter() === adapter &&
			editor.scenes.getActiveSceneOrNull()?.id === sceneId &&
			editor.playback.getCurrentTime() === completionPlayhead &&
			JSON.stringify(editor.selection.getSelectedKeyframes()) ===
				completionSelection;
		hasPreview.current = false;
		gesture.current = null;
		void editor.timeline
			.commitPreview()
			.then(() => {
				if (
					!committedGesture ||
					committedGesture.element.retime?.mode !== "curve" ||
					!stillOwnsInteraction()
				)
					return;
				const canonical = editor.timeline
					.getTrackById({ trackId })
					?.elements.find(
						(candidate) => candidate.id === committedGesture.element.id,
					);
				if (
					!canonical ||
					(canonical.type !== "video" && canonical.type !== "audio")
				)
					return;
				editor.playback.seek({
					time: roundMediaTime({
						time:
							canonical.startTime +
							getClipTimeAtSourceTime({
								sourceTime: committedGesture.sourceTime - canonical.trimStart,
								sourceStart: canonical.trimStart,
								retime: canonical.retime,
							}),
					}),
				});
			})
			.catch((error) => {
				if (stillOwnsInteraction() && committedGesture) {
					editor.playback.seek({ time: committedGesture.playhead });
					editor.selection.setSelectedKeyframes({
						keyframes: committedGesture.selection,
					});
				}
				console.error("Timeline mutation failed:", error);
			});
	};
	const toggleKeyframe = () => {
		if (!isPlayheadWithinElementRange) return;
		gesture.current = null;
		if (keyframe) {
			void editor.timeline
				.editAnimationIntents({
					edits: [
						{
							kind: "retime",
							action: "remove-points",
							trackId,
							elementId: element.id,
							keyframeIds: [keyframe.id],
							sampleTime: localTime,
						},
					],
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		} else {
			const keyframeId = generateUUID();
			void editor.timeline
				.editAnimationIntents({
					edits: [
						{
							kind: "retime",
							action: "upsert-point",
							trackId,
							elementId: element.id,
							time: localTime,
							sourceTime: getRetimeSourceTime({ element, time: localTime }),
							value: rate,
							keyframeId,
						},
					],
					selectKeyframes: [
						{
							trackId,
							elementId: element.id,
							propertyPath: RETIME_SPEED_PATH,
							keyframeId,
						},
					],
				})
				.catch((error) => console.error("Timeline mutation failed:", error));
		}
	};
	return {
		rate,
		isKeyframedAtTime: keyframe !== null,
		isPlayheadWithinElementRange,
		onPreview,
		onCommit,
		toggleKeyframe,
	};
}
