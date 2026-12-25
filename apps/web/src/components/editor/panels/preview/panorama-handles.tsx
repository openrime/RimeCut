"use client";

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { toast } from "sonner";
import {
	resolvePanoramaViewAdapter,
	readPanoramaFromParams,
} from "@rimecut/plugin-panorama/runtime";
import { usePreviewViewport } from "@/components/editor/panels/preview/preview-viewport";
import {
	interpolatePanoramaHandoff,
	panoramaCanvasPointToUv,
	getPanoramaMovementOwnedAxes,
} from "./panorama-drag";
import type {
	PanoramaPreviewAxis,
	PanoramaPropertyValueIntent,
} from "./panorama-drag";
import { useEditor } from "@/hooks/use-editor";
import { useElementSelection } from "@/hooks/timeline/element/use-element-selection";
import {
	getElementLocalTime,
	getKeyframeAtTime,
	hasKeyframesForPath,
	resolveTransformAtTime,
} from "@/lib/animation";
import type { ElementAnimations } from "@/lib/animation/types";
import { resolveMovementParam } from "@/lib/movement";
import type { ParamValues } from "@/lib/params";
import { buildTransformFromParams } from "@/lib/rendering";
import type { Transform } from "@/lib/rendering";
import { mediaTime, alignPanoramaPose, dragPanoramaPose } from "@/lib/wasm";
import type {
	PanoramaPose,
	PanoramaCameraParams,
	PanoramaAdapterParams,
	MediaTime,
} from "@/lib/wasm";
import { clamp } from "@/utils/math";
import { generateUUID } from "@/utils/id";
import { resolvePanoramaCameraView } from "@/services/renderer/panorama-camera-view";

const FOV_WHEEL_DIVISOR = 2400;

const MOVEMENT_HANDOFF_DELAY_MS = 1000;
const MOVEMENT_HANDOFF_DURATION_MS = 1000;
/** Playhead drift (in media ticks) tolerated between capture and commit. */
const PANORAMA_COMMIT_TIME_TOLERANCE = 2;
const FOV_AXES = ["fov", "distortion"] as const;

type CameraSurface = "preview" | "sphere";
type PreviewSurfaceViewport = Pick<
	ReturnType<typeof usePreviewViewport>,
	| "screenToCanvas"
	| "handlePanPointerDown"
	| "handlePanPointerMove"
	| "handlePanPointerUp"
>;

interface DragAnchor {
	uv: [number, number];
	pose: PanoramaPose;
	camera: PanoramaCameraParams;
	canvasSize: { width: number; height: number };
	transform: Transform;
}

interface DragState {
	pointerId: number;
	target: HTMLElement;
	trackId: string;
	elementId: string;
	localTime: MediaTime;
	anchor: DragAnchor | null;
	pose: PanoramaPose;
	adapter: PanoramaAdapterParams;
	revision: number;
	changed: boolean;
	playbackPreview: boolean;
}

interface FovPreviewState {
	distortion?: number;
	distortionKeyframeId?: string;
	value: number;
	trackId: string;
	elementId: string;
	capturedTime: number;
	keyframeId: string;
	playbackPreview: boolean;
}

function readParamNumber({
	params,
	key,
	fallback,
}: {
	params: ParamValues;
	key: string;
	fallback: number;
}): number {
	const value = params[key];
	return typeof value === "number" ? value : fallback;
}

function useCameraControls(enabled: boolean) {
	const editor = useEditor();
	const { selectedElements } = useElementSelection();
	const isPlaying = useEditor((e) => e.playback.getIsPlaying());

	const activeSceneId = useEditor(
		(e) => e.scenes.getActiveSceneOrNull()?.id ?? null,
	);

	const selectedRef =
		enabled && selectedElements.length === 1 ? selectedElements[0] : null;
	const activeTrack = selectedRef
		? editor.timeline.getTrackById({ trackId: selectedRef.trackId })
		: null;
	const activeElement =
		activeTrack?.elements.find(
			(element) => element.id === selectedRef?.elementId,
		) ?? null;

	const [isDragging, setIsDragging] = useState(false);
	const [handoffRevision, setHandoffRevision] = useState(0);
	const dragRef = useRef<DragState | null>(null);
	const fovPreviewRef = useRef<FovPreviewState | null>(null);
	const fovRafRef = useRef<number | null>(null);
	const fovCommitTimeoutRef = useRef<number | null>(null);
	const handoffTimeoutRef = useRef<number | null>(null);
	const handoffRafRef = useRef<number | null>(null);
	const ownerRef = useRef<{ surface: CameraSurface; elementId: string } | null>(
		null,
	);

	const committingRef = useRef(false);
	const gestureRevisionRef = useRef(0);
	const handoffRequestedRef = useRef(false);
	// Refs for the wheel interceptor closure — the interceptor is registered
	// once and must always read the latest playback/element state.
	const isPlayingRef = useRef(isPlaying);
	isPlayingRef.current = isPlaying;
	// The interceptor is registered once; refs keep its selected element and time current.
	const selectedRefRef = useRef(selectedRef);
	selectedRefRef.current = selectedRef;
	const activeElementRef = useRef(activeElement);
	activeElementRef.current = activeElement;
	const activeTrackRef = useRef(activeTrack);
	activeTrackRef.current = activeTrack;
	const playheadTimeRef = useRef(editor.playback.getCurrentTime());

	const requestHandoff = useCallback(() => {
		handoffRequestedRef.current = true;
		setHandoffRevision((revision) => revision + 1);
	}, []);

	const stopHandoff = useCallback(() => {
		handoffRequestedRef.current = false;
		if (handoffTimeoutRef.current !== null)
			window.clearTimeout(handoffTimeoutRef.current);
		if (handoffRafRef.current !== null)
			cancelAnimationFrame(handoffRafRef.current);
		handoffTimeoutRef.current = null;
		handoffRafRef.current = null;
	}, []);

	const cancelGesture = useCallback(
		(releaseCapture = true) => {
			const drag = dragRef.current;
			dragRef.current = null;
			gestureRevisionRef.current += 1;
			stopHandoff();
			if (drag) {
				editor.timeline.clearPanoramaPosePreview({ elementId: drag.elementId });
				if (releaseCapture && drag.target.hasPointerCapture(drag.pointerId))
					drag.target.releasePointerCapture(drag.pointerId);
			}
			setIsDragging(false);
		},
		[editor, stopHandoff],
	);

	const discardFovPreview = useCallback(() => {
		if (fovCommitTimeoutRef.current !== null) {
			window.clearTimeout(fovCommitTimeoutRef.current);
			fovCommitTimeoutRef.current = null;
		}
		if (fovRafRef.current !== null) {
			cancelAnimationFrame(fovRafRef.current);
			fovRafRef.current = null;
		}
		fovPreviewRef.current = null;
	}, []);

	const cancelSurface = useCallback(
		(surface: CameraSurface) => {
			const owner = ownerRef.current;
			if (owner?.surface !== surface) return;
			ownerRef.current = null;
			cancelGesture();
			discardFovPreview();
			editor.timeline.clearPanoramaPreviewOverride({
				elementId: owner.elementId,
			});
		},
		[editor, cancelGesture, discardFovPreview],
	);

	const claimSurface = useCallback(
		(surface: CameraSurface, elementId: string) => {
			const owner = ownerRef.current;
			if (owner && owner.surface !== surface) cancelSurface(owner.surface);
			ownerRef.current = { surface, elementId };
			stopHandoff();
		},
		[cancelSurface, stopHandoff],
	);

	useEffect(() => {
		const syncPlayhead = (time: MediaTime) => {
			playheadTimeRef.current = time;
		};
		const unsubscribeUpdate = editor.playback.onUpdate(syncPlayhead);
		const unsubscribeSeek = editor.playback.onSeek(syncPlayhead);
		const unsubscribePlayback = editor.playback.subscribe(() => {
			isPlayingRef.current = editor.playback.getIsPlaying();
			if (dragRef.current && isPlayingRef.current)
				dragRef.current.playbackPreview = true;
			if (fovPreviewRef.current && isPlayingRef.current)
				fovPreviewRef.current.playbackPreview = true;
		});
		return () => {
			unsubscribeUpdate();
			unsubscribeSeek();
			unsubscribePlayback();
		};
	}, [editor]);

	// Re-run when selection/scene/handoff changes; the effect reads their latest values through refs.
	// biome-ignore lint/correctness/useExhaustiveDependencies: ref-backed state still controls restart timing
	useEffect(() => {
		if (
			isDragging ||
			fovPreviewRef.current ||
			committingRef.current ||
			(!isPlaying && !handoffRequestedRef.current)
		)
			return;
		const selected = selectedRefRef.current;
		const element = activeElementRef.current;
		if (!selected || !element) return;
		const override = editor.timeline.getPanoramaPreviewOverride({
			elementId: selected.elementId,
		});
		if (!override) {
			ownerRef.current = null;
			handoffRequestedRef.current = false;
			return;
		}

		const movements = "movements" in element ? element.movements : undefined;
		const animations = element.animations as ElementAnimations | undefined;
		const params = (element.params ?? {}) as ParamValues;
		const axes = (Object.keys(override) as PanoramaPreviewAxis[]).filter(
			(axis) => typeof override[axis] === "number",
		);
		if (axes.length === 0) return;

		const from = { ...override };
		const asset =
			element.type === "video"
				? editor.media.getAssets().find((item) => item.id === element.mediaId)
				: undefined;
		const adapter = resolvePanoramaViewAdapter(asset);
		let previousTarget: PanoramaPose = {
			pan: from.pan ?? 0,
			tilt: from.tilt ?? 0,
			roll: from.roll ?? 0,
		};
		const startedAt = performance.now();
		const step = (now: number) => {
			const liveLocalTime = getElementLocalTime({
				timelineTime: playheadTimeRef.current,
				elementStartTime: element.startTime,
				elementDuration: element.duration,
			});
			const progress = Math.min(
				1,
				Math.max(
					0,
					(now - startedAt - MOVEMENT_HANDOFF_DELAY_MS) /
						MOVEMENT_HANDOFF_DURATION_MS,
				),
			);
			const updates: Partial<Record<PanoramaPreviewAxis, number>> = {};
			const livePose: PanoramaPose = { pan: 0, tilt: 0, roll: 0 };
			for (const axis of ["pan", "tilt", "roll"] as const) {
				livePose[axis] = resolveMovementParam({
					movements,
					animations,
					propertyPath: `panorama.${axis}`,
					localTime: mediaTime({ ticks: liveLocalTime }),
					fallbackValue: readParamNumber({
						params,
						key: `panorama.${axis}`,
						fallback: 0,
					}),
				});
			}
			// Align through the view matrix so the branch stays continuous even
			// when the live value crosses the ±180° seam.
			const targetPose = adapter
				? alignPanoramaPose({
						adapter,
						target: livePose,
						reference: previousTarget,
					})
				: livePose;
			previousTarget = targetPose;
			const cameraDefaults = readPanoramaFromParams({
				params,
				isPanoramic: true,
				allowOutOfDomainSphere: true,
			});
			for (const axis of axes) {
				const initial = from[axis];
				if (typeof initial !== "number") continue;
				const target =
					axis !== "fov" && axis !== "distortion"
						? targetPose[axis]
						: resolveMovementParam({
								movements,
								animations,
								propertyPath: `panorama.${axis}`,
								localTime: mediaTime({ ticks: liveLocalTime }),
								fallbackValue: readParamNumber({
									params,
									key: `panorama.${axis}`,
									fallback: cameraDefaults?.[axis] ?? 0,
								}),
							});
				updates[axis] = interpolatePanoramaHandoff({
					initial,
					liveTarget: target,
					progress,
				});
			}
			editor.timeline.setPanoramaPreviewOverride({
				elementId: selected.elementId,
				updates,
			});
			if (progress < 1) {
				handoffRafRef.current = requestAnimationFrame(step);
				return;
			}
			handoffRafRef.current = null;
			handoffRequestedRef.current = false;
			ownerRef.current = null;
			editor.timeline.clearPanoramaPreviewOverride({
				elementId: selected.elementId,
			});
		};
		handoffTimeoutRef.current = window.setTimeout(() => {
			handoffTimeoutRef.current = null;
			handoffRafRef.current = requestAnimationFrame(step);
		}, MOVEMENT_HANDOFF_DELAY_MS);
		return () => {
			if (handoffTimeoutRef.current !== null) {
				window.clearTimeout(handoffTimeoutRef.current);
				handoffTimeoutRef.current = null;
			}
			if (handoffRafRef.current !== null) {
				cancelAnimationFrame(handoffRafRef.current);
				handoffRafRef.current = null;
			}
		};
	}, [
		activeSceneId,
		editor,
		handoffRevision,
		isDragging,
		isPlaying,
		selectedRef?.elementId,
	]);

	useEffect(() => {
		const cancel = () => {
			const owner = ownerRef.current;
			if (owner) cancelSurface(owner.surface);
		};
		const visibility = () => {
			if (document.hidden) cancel();
		};
		const unsubscribe = editor.playback.onSeek(cancel);
		window.addEventListener("blur", cancel);
		document.addEventListener("visibilitychange", visibility);
		return () => {
			unsubscribe();
			window.removeEventListener("blur", cancel);
			document.removeEventListener("visibilitychange", visibility);
		};
	}, [editor, cancelSurface]);

	// Selection and scene changes must discard an override owned by the previous element.
	// biome-ignore lint/correctness/useExhaustiveDependencies: these dependencies intentionally trigger cleanup
	useEffect(() => {
		return () => {
			const owner = ownerRef.current;
			if (owner) cancelSurface(owner.surface);
		};
	}, [
		cancelSurface,
		selectedRef?.elementId,
		selectedRef?.trackId,
		activeSceneId,
	]);

	const flushFovPreview = useCallback(() => {
		fovRafRef.current = null;
		const preview = fovPreviewRef.current;
		if (!preview) return;
		editor.timeline.setPanoramaPreviewOverride({
			elementId: preview.elementId,
			updates: {
				fov: preview.value,
				...(preview.distortion === undefined
					? {}
					: { distortion: preview.distortion }),
			},
		});
	}, [editor]);

	const commitFov = useCallback(
		async (preview: FovPreviewState): Promise<void> => {
			const selected = editor.selection.getSelectedElements();
			const selectedRefNow = selected.length === 1 ? selected[0] : undefined;
			const element = selectedRefNow
				? editor.timeline
						.getTrackById({ trackId: selectedRefNow.trackId })
						?.elements.find(
							(candidate) => candidate.id === selectedRefNow.elementId,
						)
				: undefined;
			const playheadMoved =
				Math.abs(Number(playheadTimeRef.current) - preview.capturedTime) >
				PANORAMA_COMMIT_TIME_TOLERANCE;
			if (
				!selectedRefNow ||
				!element ||
				selectedRefNow.trackId !== preview.trackId ||
				selectedRefNow.elementId !== preview.elementId ||
				playheadMoved ||
				isPlayingRef.current
			) {
				editor.timeline.clearPanoramaPreviewOverride({
					elementId: preview.elementId,
					axes: FOV_AXES,
				});
				return;
			}
			const movements = "movements" in element ? element.movements : undefined;
			if (
				preview.capturedTime < Number(element.startTime) ||
				preview.capturedTime >
					Number(element.startTime) + Number(element.duration)
			) {
				editor.timeline.clearPanoramaPreviewOverride({
					elementId: preview.elementId,
					axes: FOV_AXES,
				});
				return;
			}
			if (
				getPanoramaMovementOwnedAxes({
					movements,
					axes:
						preview.distortion !== undefined ? ["fov", "distortion"] : ["fov"],
				}).length > 0
			) {
				requestHandoff();
				return;
			}
			const intent: PanoramaPropertyValueIntent = {
				kind: "animation",
				action: "property-value",
				trackId: preview.trackId,
				elementId: preview.elementId,
				propertyPath: "panorama.fov",
				capturedTime: preview.capturedTime,
				value: preview.value,
				keyframeId: preview.keyframeId,
				...(hasKeyframesForPath({
					animations: element.animations,
					propertyPath: "panorama.fov",
				})
					? {}
					: { precision: "continuous" as const }),
			};
			await editor.timeline.editAnimationIntents({
				edits: [
					intent,
					...(preview.distortion === undefined
						? []
						: [
								{
									...intent,
									propertyPath: "panorama.distortion" as const,
									value: preview.distortion,
									keyframeId: preview.distortionKeyframeId ?? generateUUID(),
									precision: "continuous" as const,
								},
							]),
				],
			});
			editor.timeline.clearPanoramaPreviewOverride({
				elementId: preview.elementId,
				axes: FOV_AXES,
			});
		},
		[editor, requestHandoff],
	);

	const getViewContext = useCallback(() => {
		const element = activeElementRef.current;
		const track = activeTrackRef.current;
		const canvasSize = editor.project.getActiveOrNull()?.settings.canvasSize;
		const playhead = playheadTimeRef.current;
		if (
			!element ||
			element.type !== "video" ||
			!canvasSize ||
			element.hidden ||
			(track && "hidden" in track && track.hidden) ||
			editor.project.getExportState().isExporting ||
			playhead < element.startTime ||
			playhead >= element.startTime + element.duration
		)
			return null;
		const asset = editor.media
			.getAssets()
			.find((item) => item.id === element.mediaId);
		if (!asset) return null;
		const adapter = resolvePanoramaViewAdapter(asset);
		if (!adapter) return null;
		const localTime = mediaTime({
			ticks: getElementLocalTime({
				timelineTime: playhead,
				elementStartTime: element.startTime,
				elementDuration: element.duration,
			}),
		});
		const view = resolvePanoramaCameraView(
			element,
			localTime,
			canvasSize.width / canvasSize.height,
			editor.timeline.getPanoramaPreviewOverride({ elementId: element.id }),
		);
		const transform = resolveTransformAtTime({
			baseTransform: buildTransformFromParams({ params: element.params }),
			animations: element.animations,
			localTime,
		});
		return { ...view, element, adapter, localTime, canvasSize, transform };
	}, [editor]);

	const finishZoom = useCallback(
		(surface?: CameraSurface) => {
			if (surface && ownerRef.current?.surface !== surface) return;
			if (fovCommitTimeoutRef.current !== null) {
				window.clearTimeout(fovCommitTimeoutRef.current);
				fovCommitTimeoutRef.current = null;
			}
			if (fovRafRef.current !== null) {
				cancelAnimationFrame(fovRafRef.current);
				flushFovPreview();
			}
			const pending = fovPreviewRef.current;
			fovPreviewRef.current = null;
			if (!pending) return;
			if (pending.playbackPreview || isPlayingRef.current) {
				requestHandoff();
				return;
			}
			committingRef.current = true;
			void commitFov(pending)
				.catch((error) => {
					editor.timeline.clearPanoramaPreviewOverride({
						elementId: pending.elementId,
						axes: FOV_AXES,
					});
					console.error("Timeline mutation failed:", error);
				})
				.finally(() => {
					committingRef.current = false;
					if (!handoffRequestedRef.current) ownerRef.current = null;
				});
		},
		[commitFov, editor, flushFovPreview, requestHandoff],
	);

	const zoom = useCallback(
		(surface: CameraSurface, delta: number, pinch = false) => {
			const selected = selectedRefRef.current;
			if (
				!selected ||
				!delta ||
				!Number.isFinite(delta) ||
				dragRef.current ||
				committingRef.current
			)
				return false;
			const view = getViewContext();
			if (!view || view.camera.erp) return false;
			const { element, camera, localTime } = view;
			claimSurface(surface, element.id);

			const capturedTime = Number(playheadTimeRef.current);
			const pending = fovPreviewRef.current;
			const sameGesture =
				pending?.elementId === element.id &&
				pending.trackId === selected.trackId;
			const currentFov = sameGesture ? pending.value : camera.fov;
			const currentDistortion =
				(sameGesture ? pending.distortion : undefined) ?? camera.distortion;
			const nextLens = camera.avm
				? undefined
				: editor.timeline.zoomPanoramaCamera({
						elementId: element.id,
						fov: currentFov,
						distortion: currentDistortion,
						delta: delta / FOV_WHEEL_DIVISOR,
						capturedTime,
					});
			const nextFov =
				nextLens?.fov ??
				clamp({
					value: currentFov * Math.exp(delta / 400),
					min: 1,
					max: 180,
				});
			const nextDistortion = nextLens?.distortion;
			fovPreviewRef.current = {
				value: nextFov,
				distortion: nextDistortion,
				trackId: selected.trackId,
				elementId: element.id,
				capturedTime,
				playbackPreview:
					isPlayingRef.current || (sameGesture && pending.playbackPreview),
				keyframeId: sameGesture
					? pending.keyframeId
					: (getKeyframeAtTime({
							animations: element.animations,
							propertyPath: "panorama.fov",
							time: localTime,
						})?.id ?? generateUUID()),
				distortionKeyframeId: sameGesture
					? pending.distortionKeyframeId
					: (getKeyframeAtTime({
							animations: element.animations,
							propertyPath: "panorama.distortion",
							time: localTime,
						})?.id ?? generateUUID()),
			};
			if (fovRafRef.current === null)
				fovRafRef.current = requestAnimationFrame(flushFovPreview);
			if (fovCommitTimeoutRef.current !== null)
				window.clearTimeout(fovCommitTimeoutRef.current);
			fovCommitTimeoutRef.current = pinch
				? null
				: window.setTimeout(() => finishZoom(surface), 250);
			return true;
		},
		[editor, getViewContext, claimSurface, flushFovPreview, finishZoom],
	);

	const getUv = (
		event: ReactPointerEvent<HTMLElement>,
		surface: CameraSurface,
		context: {
			canvasSize: { width: number; height: number };
			transform: Transform;
		},
		previewViewport?: PreviewSurfaceViewport,
	) => {
		if (surface === "sphere") {
			const { left, top, width, height } =
				event.currentTarget.getBoundingClientRect();
			return width > 0 && height > 0
				? ([(event.clientX - left) / width, (event.clientY - top) / height] as [
						number,
						number,
					])
				: null;
		}
		if (!previewViewport) return null;
		const point = previewViewport.screenToCanvas({
			clientX: event.clientX,
			clientY: event.clientY,
		});
		return point
			? panoramaCanvasPointToUv({
					point,
					canvasSize: context.canvasSize,
					transform: context.transform,
				})
			: null;
	};
	const onPointerDown = (
		event: ReactPointerEvent<HTMLElement>,
		surface: CameraSurface,
		previewViewport?: PreviewSurfaceViewport,
	) => {
		// A second touch cancels even when the browser marks it non-primary.
		if (dragRef.current && dragRef.current.pointerId !== event.pointerId) {
			cancelGesture();
			return;
		}
		if (
			surface === "preview" &&
			previewViewport?.handlePanPointerDown({ event })
		)
			return;
		if (
			event.button !== 0 ||
			event.isPrimary === false ||
			dragRef.current ||
			committingRef.current
		)
			return;
		try {
			const selected = selectedRefRef.current;
			const context = getViewContext();
			if (!selected || !context) return;
			const uv = getUv(event, surface, context, previewViewport);
			if (!uv) return;
			if (fovPreviewRef.current) {
				finishZoom();
				if (committingRef.current) return;
			}
			claimSurface(surface, context.element.id);
			const target = event.currentTarget;
			target.setPointerCapture(event.pointerId);
			event.preventDefault();
			dragRef.current = {
				pointerId: event.pointerId,
				target,
				trackId: selected.trackId,
				elementId: context.element.id,
				localTime: context.localTime,
				anchor: {
					uv,
					pose: context.pose,
					camera: dragCamera(context.camera, surface),
					canvasSize: context.canvasSize,
					transform: context.transform,
				},
				pose: context.pose,
				adapter: context.adapter,
				revision: gestureRevisionRef.current,
				changed: false,
				playbackPreview: isPlayingRef.current,
			};
			setIsDragging(true);
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Unable to start panorama drag",
			);
		}
	};
	const onPointerMove = (
		event: ReactPointerEvent<HTMLElement>,
		surface: CameraSurface,
		previewViewport?: PreviewSurfaceViewport,
	) => {
		if (
			surface === "preview" &&
			previewViewport?.handlePanPointerMove({ event })
		)
			return;
		const drag = dragRef.current;
		if (
			!drag ||
			drag.pointerId !== event.pointerId ||
			drag.target !== event.currentTarget
		)
			return;
		drag.playbackPreview ||= isPlayingRef.current;
		try {
			const context = getViewContext();
			if (!context || drag.revision !== gestureRevisionRef.current) {
				cancelGesture();
				return;
			}
			const uv = getUv(event, surface, drag.anchor ?? context, previewViewport);
			// Only an explicit interruption starts a new segment. Ordinary
			// moves always resolve against the captured pose and pointer UV.
			if (!uv) {
				drag.anchor = null;
				return;
			}
			if (!drag.anchor) {
				drag.anchor = {
					uv,
					pose: drag.pose,
					camera: dragCamera(context.camera, surface),
					canvasSize: context.canvasSize,
					transform: context.transform,
				};
				return;
			}
			const result = dragPanoramaPose({
				camera: drag.anchor.camera,
				pose: drag.anchor.pose,
				adapter: drag.adapter,
				delta: { from: drag.anchor.uv, to: uv },
			});
			if (result.status === "reset") {
				drag.anchor = null;
				return;
			}
			if (!result.pose || (result.status === "nochange" && !drag.changed))
				return;
			drag.pose = result.pose;
			drag.changed = true;
			editor.timeline.setPanoramaPreviewOverride({
				elementId: drag.elementId,
				updates: drag.pose,
			});
		} catch (error) {
			cancelGesture();
			toast.error(
				error instanceof Error
					? error.message
					: "Unable to rotate panorama view",
			);
		}
	};

	/**
	 * Commits the whole captured pose in one Session batch. The manager
	 * revalidates the target, selection, playback and playhead against the
	 * live document at dispatch, so a stale gesture is rejected as a unit
	 * instead of being written at a stale position.
	 */
	const commitDrag = async (
		drag: Pick<
			DragState,
			"trackId" | "elementId" | "localTime" | "pose" | "revision"
		>,
	): Promise<void> => {
		committingRef.current = true;
		try {
			const result = await editor.timeline.commitPanoramaView({
				trackId: drag.trackId,
				elementId: drag.elementId,
				localTime: drag.localTime,
				values: drag.pose,
			});
			if (gestureRevisionRef.current !== drag.revision) return;
			if (
				result.status === "blocked" &&
				(result.reason === "movement" ||
					(result.reason === "invalid-time" && isPlayingRef.current))
			) {
				// A movement owns a changed axis; hand the pose back instead of
				// keeping a preview that would be frozen by the movement.
				requestHandoff();
				return;
			}
			editor.timeline.clearPanoramaPosePreview({
				elementId: drag.elementId,
			});
			if (result.status === "blocked" && result.message)
				toast.error(result.message);
		} catch (error) {
			editor.timeline.clearPanoramaPosePreview({
				elementId: drag.elementId,
			});
			toast.error(
				error instanceof Error ? error.message : "Unable to save panorama view",
			);
		} finally {
			committingRef.current = false;
			if (!handoffRequestedRef.current) ownerRef.current = null;
		}
	};

	const onPointerUp = (
		event: ReactPointerEvent<HTMLElement>,
		surface: CameraSurface,
		previewViewport?: PreviewSurfaceViewport,
	) => {
		if (surface === "preview" && previewViewport?.handlePanPointerUp({ event }))
			return;
		const drag = dragRef.current;
		if (
			!drag ||
			drag.pointerId !== event.pointerId ||
			drag.target !== event.currentTarget
		)
			return;
		// Apply the final coordinate even if no move event preceded pointerup.
		onPointerMove(event, surface, previewViewport);
		if (dragRef.current !== drag) return;
		dragRef.current = null;
		if (drag.target.hasPointerCapture(drag.pointerId))
			drag.target.releasePointerCapture(drag.pointerId);
		if (drag.playbackPreview || isPlayingRef.current || !drag.changed) {
			requestHandoff();
		} else {
			void commitDrag(drag);
		}
		setIsDragging(false);
	};
	const onPointerCancel = (
		event: ReactPointerEvent<HTMLElement>,
		surface: CameraSurface,
		previewViewport?: PreviewSurfaceViewport,
	) => {
		if (surface === "preview" && previewViewport?.handlePanPointerUp({ event }))
			return;
		if (dragRef.current?.pointerId === event.pointerId) cancelSurface(surface);
	};
	const onLostPointerCapture = (
		event: ReactPointerEvent<HTMLElement>,
		surface: CameraSurface,
	) => {
		// Capture loss means the gesture is no longer owned by this surface;
		// committing here would double-apply the pointerup path.
		if (dragRef.current?.pointerId === event.pointerId) cancelSurface(surface);
	};

	const resetPose = () => {
		const selected = selectedRefRef.current;
		const view = getViewContext();
		if (!selected || !view || committingRef.current) return;
		if (ownerRef.current) cancelSurface(ownerRef.current.surface);
		claimSurface("sphere", view.element.id);
		const pose = { pan: 0, tilt: 0, roll: 0 };
		editor.timeline.setPanoramaPreviewOverride({
			elementId: view.element.id,
			updates: pose,
		});
		if (isPlayingRef.current) requestHandoff();
		else
			void commitDrag({
				trackId: selected.trackId,
				elementId: view.element.id,
				pose,
				localTime: view.localTime,
				revision: gestureRevisionRef.current,
			});
	};

	return {
		hasTarget: Boolean(selectedRef && activeElement?.type === "video"),
		isDragging,
		zoom,
		finishZoom,
		cancelSurface,
		cancelDragForPinch: () => {
			if (ownerRef.current?.surface === "sphere" && dragRef.current)
				cancelGesture(false);
		},
		resetPose,
		onPointerDown,
		onPointerMove,
		onPointerUp,
		onPointerCancel,
		onLostPointerCapture,
	};
}

function dragCamera(
	camera: PanoramaCameraParams,
	surface: CameraSurface,
): PanoramaCameraParams {
	// The globe is an angular control. Its full turn follows the ERP ruler,
	// independent of the selected lens and its FOV.
	return surface === "sphere" ? { ...camera, erp: true, avm: false } : camera;
}

const CameraControls = createContext<ReturnType<
	typeof useCameraControls
> | null>(null);

export function PanoramaCameraControlsProvider({
	enabled,
	children,
}: {
	enabled: boolean;
	children: ReactNode;
}) {
	const controls = useCameraControls(enabled);
	return (
		<CameraControls.Provider value={controls}>
			{children}
		</CameraControls.Provider>
	);
}

export function usePanoramaCameraControls() {
	const controls = useContext(CameraControls);
	if (!controls)
		throw new Error("Panorama camera controls require the preview provider");
	return controls;
}

export function PanoramaHandles() {
	const viewport = usePreviewViewport();
	const controls = usePanoramaCameraControls();
	const { zoom, cancelSurface } = controls;
	useEffect(() => () => cancelSurface("preview"), [cancelSurface]);
	useEffect(
		() =>
			viewport.registerWheelInterceptor((event) => {
				if (event.ctrlKey || event.metaKey) return false;
				const unit =
					event.deltaMode === WheelEvent.DOM_DELTA_LINE
						? 16
						: event.deltaMode === WheelEvent.DOM_DELTA_PAGE
							? window.innerHeight
							: 1;
				if (!zoom("preview", event.deltaY * unit)) return false;
				event.preventDefault();
				event.stopPropagation();
				return true;
			}),
		[viewport, zoom],
	);
	if (!controls.hasTarget) return null;
	const cursor = viewport.isPanning
		? "grabbing"
		: controls.isDragging
			? "grabbing"
			: "grab";

	return (
		<div
			role="application"
			aria-label="Panorama view controls"
			className="pointer-events-auto absolute inset-0"
			style={{ cursor, touchAction: "none" }}
			onPointerDown={(event) =>
				controls.onPointerDown(event, "preview", viewport)
			}
			onPointerMove={(event) =>
				controls.onPointerMove(event, "preview", viewport)
			}
			onPointerUp={(event) => controls.onPointerUp(event, "preview", viewport)}
			onPointerCancel={(event) =>
				controls.onPointerCancel(event, "preview", viewport)
			}
			onLostPointerCapture={(event) =>
				controls.onLostPointerCapture(event, "preview")
			}
			onDragStart={(event) => event.preventDefault()}
		/>
	);
}
